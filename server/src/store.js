'use strict';
// 출결 데이터 읽기·쓰기
// 화면(js/main.js)이 쓰던 DB 모양 { students, attendance, holidays, settings, weekly, lucky } 그대로 주고받는다.
// 통계(stats)는 저장하지 않는다. 화면이 출결 원본에서 다시 계산한다.

const { tx } = require('./db');

const DEF_SETTINGS = { academyName: '삼성영어 셀레나', phone: '' };
const BLOB_KEYS = ['settings', 'weekly', 'lucky'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^\d{2}:\d{2}$/;

class Store {
  constructor(db) {
    this.db = db;
    this.q = {
      version: db.prepare("SELECT value FROM meta WHERE key = 'data_version'"),
      bump: db.prepare("UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'data_version'"),
      students: db.prepare('SELECT * FROM students ORDER BY no'),
      studentByNo: db.prepare('SELECT * FROM students WHERE no = ?'),
      studentById: db.prepare('SELECT * FROM students WHERE id = ?'),
      attendanceAll: db.prepare('SELECT * FROM attendance'),
      attendanceOne: db.prepare('SELECT * FROM attendance WHERE date = ? AND student_id = ?'),
      attendanceInsert: db.prepare('INSERT INTO attendance(date, student_id, in_time, out_time) VALUES (?, ?, ?, ?)'),
      attendanceSetOut: db.prepare('UPDATE attendance SET out_time = ? WHERE date = ? AND student_id = ?'),
      attendanceDelete: db.prepare('DELETE FROM attendance WHERE date = ? AND student_id = ?'),
      holidays: db.prepare('SELECT date FROM holidays ORDER BY date'),
      kvGet: db.prepare('SELECT value FROM kv WHERE key = ?'),
      kvSet: db.prepare('INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
    };
  }

  version() {
    return Number(this.q.version.get().value);
  }

  bump() {
    this.q.bump.run();
  }

  // ----- 읽기 -----

  students({ withContacts = false } = {}) {
    return this.q.students.all().map((r) => {
      const s = { id: r.id, no: r.no, name: r.name, level: r.level };
      if (withContacts) {
        Object.assign(s, { momPhone: r.mom_phone, momSms: !!r.mom_sms, dadPhone: r.dad_phone, dadSms: !!r.dad_sms });
      }
      return s;
    });
  }

  attendance() {
    const out = {};
    for (const r of this.q.attendanceAll.all()) {
      (out[r.date] ||= {})[r.student_id] = { inTime: r.in_time, outTime: r.out_time };
    }
    return out;
  }

  holidays() {
    return this.q.holidays.all().map((r) => r.date);
  }

  blob(key) {
    const row = this.q.kvGet.get(key);
    if (row) return JSON.parse(row.value);
    if (key === 'settings') return { ...DEF_SETTINGS };
    return {};
  }

  state({ withContacts = false } = {}) {
    return {
      version: this.version(),
      students: this.students({ withContacts }),
      attendance: this.attendance(),
      holidays: this.holidays(),
      settings: this.blob('settings'),
      weekly: this.blob('weekly'),
      lucky: this.blob('lucky'),
    };
  }

  // ----- 등·하원 -----

  // 번호로 등원 또는 하원을 기록한다. 시각은 NAS 시계 기준.
  attend(no, date, time) {
    const padded = String(no).replace(/\D/g, '').slice(-2).padStart(2, '0');
    return tx(this.db, () => {
      const s = this.q.studentByNo.get(padded);
      if (!s) return { kind: 'unknown', no: padded };
      const student = { id: s.id, no: s.no, name: s.name, level: s.level };
      const rec = this.q.attendanceOne.get(date, s.id);
      if (!rec) {
        this.q.attendanceInsert.run(date, s.id, time, null);
        this.bump();
        return { kind: 'in', student, date, record: { inTime: time, outTime: null }, prev: null };
      }
      if (rec.in_time && !rec.out_time) {
        this.q.attendanceSetOut.run(time, date, s.id);
        this.bump();
        return {
          kind: 'out', student, date,
          record: { inTime: rec.in_time, outTime: time },
          prev: { inTime: rec.in_time, outTime: null },
        };
      }
      return { kind: 'done', student, date, record: { inTime: rec.in_time, outTime: rec.out_time } };
    });
  }

  // 출결 한 건을 이전 상태로 되돌린다 (prev가 null이면 기록 자체를 지운다)
  restoreAttendance(date, sid, prev) {
    tx(this.db, () => {
      if (!prev) this.q.attendanceDelete.run(date, sid);
      else this.q.attendanceSetOut.run(prev.outTime, date, sid);
      this.bump();
    });
  }

  // 선생님이 오늘 출결 현황에서 지우기(✕): 등원부터 통째로(all) 또는 하원만(outTime)
  deleteAttendance(date, sid, field) {
    return tx(this.db, () => {
      const rec = this.q.attendanceOne.get(date, sid);
      if (!rec) return false;
      if (field === 'outTime') this.q.attendanceSetOut.run(null, date, sid);
      else this.q.attendanceDelete.run(date, sid);
      this.bump();
      return true;
    });
  }

  // ----- 묶음 저장 (원장님 화면에서 고친 내용) -----

  // 원생 목록을 통째로 받아 맞춘다. 연락처는 이 경로로 받지 않으므로 기존 값을 지킨다.
  // 목록에서 빠진 학생은 출결 기록도 함께 지운다 (지금 프로그램의 삭제와 같은 동작).
  setStudents(list) {
    const clean = validateStudents(list);
    tx(this.db, () => {
      const keep = new Set(clean.map((s) => s.id));
      for (const old of this.q.students.all()) {
        if (!keep.has(old.id)) {
          this.db.prepare('DELETE FROM attendance WHERE student_id = ?').run(old.id);
          this.db.prepare('DELETE FROM point_records WHERE student_id = ?').run(old.id);   // 설계서 9-2: 포인트 기록도 함께
          if (this.sms) this.sms.deleteForStudents([old.id]);                             // 학부모 번호가 남지 않게
          this.db.prepare('DELETE FROM students WHERE id = ?').run(old.id);
        }
      }
      // 번호를 서로 바꾸는 수정도 되도록 먼저 임시 번호로 비켜 둔다
      for (const s of clean) this.db.prepare("UPDATE students SET no = '~' || id WHERE id = ?").run(s.id);
      const upsert = this.db.prepare(
        'INSERT INTO students(id, no, name, level) VALUES (?, ?, ?, ?) '
        + 'ON CONFLICT(id) DO UPDATE SET no = excluded.no, name = excluded.name, level = excluded.level',
      );
      for (const s of clean) {
        upsert.run(s.id, s.no, s.name, s.level);
        for (const col of ['momPhone', 'momSms', 'dadPhone', 'dadSms']) {
          if (s[col] === undefined) continue;
          const dbCol = col.replace(/[A-Z]/, (c) => `_${c.toLowerCase()}`);
          this.db.prepare(`UPDATE students SET ${dbCol} = ? WHERE id = ?`).run(s[col], s.id);
        }
      }
      this.bump();
    });
  }

  setHolidays(list) {
    if (!Array.isArray(list) || list.some((d) => typeof d !== 'string' || !DATE_RE.test(d))) {
      throw new UserError('휴원일 형식이 올바르지 않습니다.');
    }
    tx(this.db, () => {
      this.db.exec('DELETE FROM holidays');
      const ins = this.db.prepare('INSERT OR IGNORE INTO holidays(date) VALUES (?)');
      for (const d of list) ins.run(d);
      this.bump();
    });
  }

  setBlob(key, value) {
    if (!BLOB_KEYS.includes(key)) throw new UserError('알 수 없는 항목입니다.');
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new UserError('형식이 올바르지 않습니다.');
    tx(this.db, () => {
      this.q.kvSet.run(key, JSON.stringify(value));
      this.bump();
    });
  }

  // ----- 백업 파일 불러오기 / 내보내기 -----

  // 지금 프로그램의 JSON 백업 파일을 통째로 넣는다. 기존 데이터는 모두 바뀐다.
  importBackup(obj) {
    const problem = validateBackup(obj);
    if (problem) throw new UserError(problem);
    const students = validateStudents(obj.students);
    const ids = new Set(students.map((s) => s.id));
    const rows = [];
    for (const [date, day] of Object.entries(obj.attendance)) {
      if (!DATE_RE.test(date) || !day || typeof day !== 'object') continue;
      for (const [sid, rec] of Object.entries(day)) {
        const id = Number(sid);
        if (!ids.has(id) || !rec || !TIME_RE.test(rec.inTime || '')) continue;
        rows.push([date, id, rec.inTime, TIME_RE.test(rec.outTime || '') ? rec.outTime : null]);
      }
    }
    const holidays = Array.isArray(obj.holidays) ? obj.holidays.filter((d) => typeof d === 'string' && DATE_RE.test(d)) : [];
    tx(this.db, () => {
      this.db.exec('DELETE FROM attendance; DELETE FROM students; DELETE FROM holidays;');
      const insS = this.db.prepare(
        'INSERT INTO students(id, no, name, level, mom_phone, mom_sms, dad_phone, dad_sms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      );
      // NAS 백업에는 학부모 연락처가 들어 있고, 학원 PC 백업에는 없다
      for (const s of students) insS.run(s.id, s.no, s.name, s.level, s.momPhone || '', s.momSms ? 1 : 0, s.dadPhone || '', s.dadSms ? 1 : 0);
      for (const r of rows) this.q.attendanceInsert.run(...r);
      const insH = this.db.prepare('INSERT OR IGNORE INTO holidays(date) VALUES (?)');
      for (const d of holidays) insH.run(d);
      this.q.kvSet.run('settings', JSON.stringify({ ...DEF_SETTINGS, ...(isObj(obj.settings) ? obj.settings : {}) }));
      this.q.kvSet.run('weekly', JSON.stringify(isObj(obj.weekly) ? obj.weekly : {}));
      this.q.kvSet.run('lucky', JSON.stringify(isObj(obj.lucky) ? obj.lucky : {}));
      if (this.points) this.points.importAll(obj.points, ids);
      if (this.sms) this.db.exec('DELETE FROM sms_queue');   // 다른 학생 명단의 문자 대기열은 버린다
      this.bump();
    });
    return { students: students.length, attendanceDays: new Set(rows.map((r) => r[0])).size };
  }

  // 지금 프로그램과 같은 모양의 백업 파일 (NAS → 학원 PC로 되돌릴 때도 쓸 수 있게)
  exportBackup(appVersion, backupAt) {
    const st = this.state({ withContacts: true });   // 원장님만 받는 파일이라 학부모 연락처도 넣는다
    return {
      students: st.students, attendance: st.attendance, stats: {}, holidays: st.holidays,
      settings: st.settings, weekly: st.weekly, lucky: st.lucky, backupAt, appVersion,
      points: this.points ? this.points.exportAll() : undefined,
    };
  }
}

class UserError extends Error {}

function isObj(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

// 지금 프로그램(js/main.js validateBackup)과 같은 검사
function validateBackup(obj) {
  if (!isObj(obj)) return '백업 파일의 내용이 비어 있거나 형식이 다릅니다.';
  if (!Array.isArray(obj.students)) return '학생 명단(students)이 없습니다. 이 프로그램에서 만든 백업 파일이 맞는지 확인해 주세요.';
  if (!isObj(obj.attendance)) return '출결 기록(attendance)이 없습니다. 이 프로그램에서 만든 백업 파일이 맞는지 확인해 주세요.';
  for (let i = 0; i < obj.students.length; i++) {
    const s = obj.students[i];
    if (!s || s.id == null || !s.no || !s.name) return `${i + 1}번째 학생 정보가 손상되었습니다 (번호·이름 누락).`;
  }
  return null;
}

function validateStudents(list) {
  if (!Array.isArray(list)) throw new UserError('원생 목록 형식이 올바르지 않습니다.');
  const seenNo = new Set();
  const seenId = new Set();
  return list.map((s, i) => {
    const id = Number(s && s.id);
    const no = String((s && s.no) || '').trim().padStart(2, '0');
    const name = String((s && s.name) || '').trim();
    if (!Number.isSafeInteger(id) || id <= 0 || !/^\d{2}$/.test(no) || !name) {
      throw new UserError(`${i + 1}번째 학생 정보가 올바르지 않습니다 (번호·이름 확인).`);
    }
    if (seenNo.has(no)) throw new UserError(`등록번호 ${no}가 두 번 있습니다.`);
    if (seenId.has(id)) throw new UserError('같은 학생이 두 번 들어 있습니다.');
    seenNo.add(no);
    seenId.add(id);
    const out = { id, no, name: name.slice(0, 40), level: String((s && s.level) || '').trim().slice(0, 20) };
    // 학부모 연락처는 원장님 화면에서만 함께 온다. 오지 않은 칸은 기존 값을 지킨다.
    for (const who of ['mom', 'dad']) {
      if (s && s[`${who}Phone`] !== undefined) {
        const phone = String(s[`${who}Phone`] || '').replace(/[^\d]/g, '');
        if (phone && !/^0\d{8,10}$/.test(phone)) throw new UserError(`${name} 학생의 ${who === 'mom' ? '엄마' : '아빠'} 연락처가 올바르지 않습니다.`);
        out[`${who}Phone`] = phone;
      }
      if (s && s[`${who}Sms`] !== undefined) out[`${who}Sms`] = s[`${who}Sms`] ? 1 : 0;
    }
    return out;
  });
}

module.exports = { Store, UserError, DEF_SETTINGS };
