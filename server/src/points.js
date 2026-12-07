'use strict';
// 포인트 (설계서 9절, docs/포인트정책.md)
// - 잔액·누적 상점은 저장하지 않고 기록에서 계산한다.
// - 점수·가격·한도는 모두 원장님이 바꾸는 설정값이다.
// - 자동 상점: 등원 +10(하루 1회), 매주 출석 향상·유지 보너스. AI가 아니라 이 코드가 계산한다.

const { tx } = require('./db');
const { UserError } = require('./store');

const DEFAULT_SETTINGS = {
  attendOn: true, attendPoints: 10,
  improveOn: true, improveMax: 100,
  keepOn: true, keepPoints: 20,
  limitMode: 'student', limitValue: 300,   // student: 학생 1명이 하루에 받는 상점 / teacher: 선생님 1명이 하루에 주는 상점 / none
};

const DEFAULT_PRESETS = [
  ['plus', '수업 태도 우수', 20, 0], ['plus', '과제 완료', 30, 0], ['plus', '단어시험 통과', 30, 0],
  ['plus', '단어시험 만점', 50, 0], ['plus', '개근 인정', 20, 0],
  ['plus', '시험 성적 향상', 300, 1], ['plus', '내신 목표 달성', 1000, 1],
  ['minus', '지각', 10, 0], ['minus', '숙제 미제출', 30, 0], ['minus', '수업 방해', 50, 0],
  ['minus', '수업 중 휴대폰 사용', 50, 0], ['minus', '무단 결석', 100, 0],
];
const DEFAULT_ITEMS = [
  ['과자 1봉지', 100], ['음료수·아이스크림', 200], ['컵라면', 300], ['볼펜·형광펜', 300], ['노트', 500],
  ['편의점 상품권 5천원', 5000], ['문화상품권 1만원', 10000], ['치킨 한 마리', 20000],
];
const DEFAULT_TEACHERS = ['원장샘', '매니저샘', '내신영어샘', '삼성영어샘'];

const AUTO = '자동';
const SOURCE_LABEL = { attend: '출석', improve: '출석 향상 보너스', keep: '출석 유지 보너스' };

function p2(n) { return String(n).padStart(2, '0'); }
function fmt(d) { return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`; }
function addDays(dateStr, n) {
  const d = new Date(`${dateStr}T00:00:00`);
  d.setDate(d.getDate() + n);
  return fmt(d);
}
function mondayOf(dateStr) {
  const d = new Date(`${dateStr}T00:00:00`);
  const dow = (d.getDay() + 6) % 7;   // 월=0 … 일=6
  return addDays(dateStr, -dow);
}
function int(v, min, max) {
  const n = Number(v);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}
function text(v, max) {
  const s = String(v == null ? '' : v).trim();
  return s && s.length <= max ? s : null;
}

class Points {
  constructor(db, store) {
    this.db = db;
    this.store = store;
    this.seed();
  }

  // 처음 한 번 설계서 9-3절의 값을 넣어 둔다
  seed() {
    const done = this.db.prepare("SELECT value FROM meta WHERE key = 'points_seeded'").get();
    if (done) return;
    tx(this.db, () => {
      const p = this.db.prepare('INSERT INTO point_presets(kind, name, amount, exempt, sort) VALUES (?, ?, ?, ?, ?)');
      DEFAULT_PRESETS.forEach((r, i) => p.run(r[0], r[1], r[2], r[3], i));
      const it = this.db.prepare('INSERT INTO point_items(name, price, sort) VALUES (?, ?, ?)');
      DEFAULT_ITEMS.forEach((r, i) => it.run(r[0], r[1], i));
      const t = this.db.prepare('INSERT INTO point_teachers(name, sort) VALUES (?, ?)');
      DEFAULT_TEACHERS.forEach((n, i) => t.run(n, i));
      this.db.prepare("INSERT OR IGNORE INTO kv(key, value) VALUES ('points', ?)").run(JSON.stringify(DEFAULT_SETTINGS));
      this.db.prepare("INSERT INTO meta(key, value) VALUES ('points_seeded', '1')").run();
    });
  }

  settings() {
    const row = this.db.prepare("SELECT value FROM kv WHERE key = 'points'").get();
    return { ...DEFAULT_SETTINGS, ...(row ? JSON.parse(row.value) : {}) };
  }

  config() {
    return {
      settings: this.settings(),
      items: this.db.prepare('SELECT id, name, price FROM point_items WHERE hidden = 0 ORDER BY sort, id').all(),
      presets: this.db.prepare('SELECT id, kind, name, amount, exempt FROM point_presets WHERE hidden = 0 ORDER BY sort, id').all()
        .map((r) => ({ ...r, exempt: !!r.exempt })),
      teachers: this.db.prepare('SELECT name FROM point_teachers WHERE hidden = 0 ORDER BY sort, id').all().map((r) => r.name),
    };
  }

  // 원장님 설정 저장: 목록은 통째로 바꾼다 (지난 기록에는 이름이 글자로 남아 있으므로 영향 없음)
  setConfig(cfg) {
    if (!cfg || typeof cfg !== 'object') throw new UserError('형식이 올바르지 않습니다.');
    const s = cfg.settings || {};
    const settings = {
      attendOn: !!s.attendOn, attendPoints: int(s.attendPoints, 0, 100000),
      improveOn: !!s.improveOn, improveMax: int(s.improveMax, 0, 100000),
      keepOn: !!s.keepOn, keepPoints: int(s.keepPoints, 0, 100000),
      limitMode: ['student', 'teacher', 'none'].includes(s.limitMode) ? s.limitMode : null,
      limitValue: int(s.limitValue, 1, 10000000),
    };
    for (const [k, v] of Object.entries(settings)) if (v === null) throw new UserError(`설정값(${k})이 올바르지 않습니다.`);
    const items = (cfg.items || []).map((it, i) => {
      const name = text(it.name, 40); const price = int(it.price, 1, 10000000);
      if (!name || price === null) throw new UserError(`매점 물건 ${i + 1}번째의 이름·가격을 확인해 주세요.`);
      return { id: int(it.id, 1, Number.MAX_SAFE_INTEGER), name, price };
    });
    const presets = (cfg.presets || []).map((p, i) => {
      const name = text(p.name, 40); const amount = int(p.amount, 1, 10000000);
      if (!name || amount === null || !['plus', 'minus'].includes(p.kind)) throw new UserError(`이유 버튼 ${i + 1}번째의 이름·점수를 확인해 주세요.`);
      return { id: int(p.id, 1, Number.MAX_SAFE_INTEGER), kind: p.kind, name, amount, exempt: p.exempt ? 1 : 0 };
    });
    const teachers = (cfg.teachers || []).map((n, i) => {
      const name = text(n, 20);
      if (!name) throw new UserError(`선생님 이름 ${i + 1}번째를 확인해 주세요.`);
      return name;
    });
    if (!teachers.length) throw new UserError('선생님 이름이 하나는 있어야 합니다.');
    if (new Set(teachers).size !== teachers.length) throw new UserError('같은 선생님 이름이 두 번 있습니다.');
    if (teachers.includes(AUTO)) throw new UserError(`"${AUTO}"는 선생님 이름으로 쓸 수 없습니다.`);
    // 번호(id)가 있는 항목은 번호를 그대로 둔다. 선생님 폰에 열려 있는 버튼이 저장 뒤에도 그대로 동작하게.
    const sync = (table, rows, cols) => {
      const old = new Set(this.db.prepare(`SELECT id FROM ${table}`).all().map((r) => r.id));
      const keep = new Set();
      const upd = this.db.prepare(`UPDATE ${table} SET ${cols.map((c) => `${c} = ?`).join(', ')}, sort = ?, hidden = 0 WHERE id = ?`);
      const ins = this.db.prepare(`INSERT INTO ${table}(${cols.join(', ')}, sort) VALUES (${cols.map(() => '?').join(', ')}, ?)`);
      rows.forEach((r, i) => {
        const vals = cols.map((c) => r[c]);
        if (r.id && old.has(r.id) && !keep.has(r.id)) { upd.run(...vals, i, r.id); keep.add(r.id); } else ins.run(...vals, i);
      });
      const del = this.db.prepare(`DELETE FROM ${table} WHERE id = ?`);
      for (const id of old) if (!keep.has(id)) del.run(id);
    };
    tx(this.db, () => {
      sync('point_items', items, ['name', 'price']);
      sync('point_presets', presets, ['kind', 'name', 'amount', 'exempt']);
      this.db.exec('DELETE FROM point_teachers;');
      const t = this.db.prepare('INSERT INTO point_teachers(name, sort) VALUES (?, ?)');
      teachers.forEach((n, i) => t.run(n, i));
      this.db.prepare("INSERT INTO kv(key, value) VALUES ('points', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(JSON.stringify(settings));
      this.store.bump();
    });
  }

  // ----- 잔액 -----

  // { 학생ID: { balance: 현재 잔액, earned: 누적 상점 } }
  balances() {
    const out = {};
    const rows = this.db.prepare(
      "SELECT student_id, SUM(amount) AS balance, SUM(CASE WHEN kind = 'plus' THEN amount ELSE 0 END) AS earned "
      + 'FROM point_records WHERE canceled_at IS NULL GROUP BY student_id',
    ).all();
    for (const r of rows) out[r.student_id] = { balance: r.balance, earned: r.earned };
    return out;
  }

  balanceOf(sid) {
    const r = this.db.prepare('SELECT COALESCE(SUM(amount), 0) AS b FROM point_records WHERE canceled_at IS NULL AND student_id = ?').get(sid);
    return r.b;
  }

  records({ studentId = null, limit = 100 } = {}) {
    const lim = Math.min(Math.max(Number(limit) || 100, 1), 5000);
    const rows = studentId == null
      ? this.db.prepare('SELECT * FROM point_records ORDER BY id DESC LIMIT ?').all(lim)
      : this.db.prepare('SELECT * FROM point_records WHERE student_id = ? ORDER BY id DESC LIMIT ?').all(Number(studentId), lim);
    return rows.map(toRecord);
  }

  // ----- 주기·차감 -----

  checkTeacher(name) {
    const n = text(name, 20);
    if (!n) throw new UserError('선생님 이름을 골라 주세요.');
    const ok = this.db.prepare('SELECT 1 FROM point_teachers WHERE hidden = 0 AND name = ?').get(n);
    if (!ok) throw new UserError('선생님 이름 목록에 없는 이름입니다. 이름을 다시 골라 주세요.');
    return n;
  }

  student(sid) {
    const s = this.store.q.studentById.get(Number(sid));
    if (!s) throw new UserError('없는 학생입니다. 화면을 새로고침해 주세요.');
    return s;
  }

  // 상점·벌점 주기 (여러 학생 한 번에 가능)
  give({ studentIds, presetId, kind, reason, amount, teacher }, date, time) {
    const who = this.checkTeacher(teacher);
    const ids = [...new Set((Array.isArray(studentIds) ? studentIds : [studentIds]).map(Number))];
    if (!ids.length) throw new UserError('학생을 골라 주세요.');
    const students = ids.map((id) => this.student(id));
    let k; let name; let pts; let exempt;
    if (presetId != null) {
      const p = this.db.prepare('SELECT * FROM point_presets WHERE id = ? AND hidden = 0').get(Number(presetId));
      if (!p) throw new UserError('이유 버튼이 바뀌었습니다. 화면을 새로고침해 주세요.');
      [k, name, pts, exempt] = [p.kind, p.name, p.amount, p.exempt];
    } else {
      k = kind; name = text(reason, 40); pts = int(amount, 1, 10000000); exempt = 0;
      if (!['plus', 'minus'].includes(k)) throw new UserError('상점인지 벌점인지 골라 주세요.');
      if (!name) throw new UserError('이유를 써 주세요 (40자 이내).');
      if (pts === null) throw new UserError('점수는 1 이상의 정수로 써 주세요.');
    }
    return tx(this.db, () => {
      if (k === 'plus' && !exempt) this.checkLimit(students, pts, who, date);
      const ins = this.db.prepare(
        "INSERT INTO point_records(student_id, date, time, kind, source, reason, amount, teacher, exempt) VALUES (?, ?, ?, ?, 'manual', ?, ?, ?, ?)",
      );
      for (const s of students) ins.run(s.id, date, time, k, name, k === 'plus' ? pts : -pts, who, exempt);
      this.store.bump();
      return { count: students.length, kind: k, reason: name, amount: k === 'plus' ? pts : -pts };
    });
  }

  // 하루 한도 (설계서 9-2): 직접 준 상점만 센다. 벌점·소진·자동·한도 제외 버튼은 넣지 않는다.
  checkLimit(students, pts, teacher, date) {
    const st = this.settings();
    if (st.limitMode === 'none') return;
    const base = "SELECT COALESCE(SUM(amount), 0) AS n FROM point_records WHERE canceled_at IS NULL AND source = 'manual' AND kind = 'plus' AND exempt = 0 AND date = ?";
    if (st.limitMode === 'teacher') {
      const used = this.db.prepare(`${base} AND teacher = ?`).get(date, teacher).n;
      if (used + pts * students.length > st.limitValue) {
        throw new UserError(`${teacher}의 오늘 상점 한도(${st.limitValue.toLocaleString()})를 넘습니다. 오늘 준 상점: ${used.toLocaleString()}`);
      }
      return;
    }
    const q = this.db.prepare(`${base} AND student_id = ?`);
    const over = students.filter((s) => q.get(date, s.id).n + pts > st.limitValue);
    if (over.length) {
      throw new UserError(`오늘 상점 한도(학생 1명당 ${st.limitValue.toLocaleString()})를 넘는 학생이 있습니다: ${over.map((s) => s.name).join(', ')}`);
    }
  }

  // 매점 교환: 잔액이 모자라면 막는다 (외상 없음)
  redeem({ studentId, itemId, teacher }, date, time) {
    const who = this.checkTeacher(teacher);
    const s = this.student(studentId);
    const item = this.db.prepare('SELECT * FROM point_items WHERE id = ? AND hidden = 0').get(Number(itemId));
    if (!item) throw new UserError('매점 물건 목록이 바뀌었습니다. 화면을 새로고침해 주세요.');
    return tx(this.db, () => {
      const bal = this.balanceOf(s.id);
      if (bal < item.price) {
        throw new UserError(`포인트가 모자랍니다. ${s.name}: ${bal.toLocaleString()}점, ${item.name}: ${item.price.toLocaleString()}점`);
      }
      this.db.prepare(
        "INSERT INTO point_records(student_id, date, time, kind, source, reason, amount, teacher, exempt) VALUES (?, ?, ?, 'spend', 'manual', ?, ?, ?, 1)",
      ).run(s.id, date, time, item.name, -item.price, who);
      this.store.bump();
      return { balance: bal - item.price };
    });
  }

  // 실수 취소: 지우지 않고 "취소됨" 표시. 당일은 선생님, 지난 날짜는 원장님.
  cancel({ id, teacher }, role, date, time) {
    const r = this.db.prepare('SELECT * FROM point_records WHERE id = ?').get(Number(id));
    if (!r) throw new UserError('없는 기록입니다.');
    if (r.canceled_at) throw new UserError('이미 취소된 기록입니다.');
    if (r.date !== date && role !== 'owner') {
      const e = new UserError('지난 날짜 기록은 원장님 비밀번호로 취소할 수 있습니다.');
      e.needOwner = true;
      throw e;
    }
    const who = role === 'owner' && !teacher ? '원장님' : this.checkTeacher(teacher);
    tx(this.db, () => {
      this.db.prepare('UPDATE point_records SET canceled_at = ?, canceled_by = ? WHERE id = ?').run(`${date} ${time}`, who, r.id);
      this.store.bump();
    });
    return { ok: true };
  }

  // ----- 자동 상점 -----

  // 등원 확정 시 +10. 하루 한 번만 (취소된 것은 세지 않는다).
  onCheckIn(sid, date, time) {
    const st = this.settings();
    if (!st.attendOn || st.attendPoints <= 0) return null;
    return tx(this.db, () => {
      const had = this.db.prepare(
        "SELECT 1 FROM point_records WHERE student_id = ? AND date = ? AND source = 'attend' AND canceled_at IS NULL",
      ).get(sid, date);
      if (had) return null;
      this.db.prepare(
        "INSERT INTO point_records(student_id, date, time, kind, source, reason, amount, teacher, exempt) VALUES (?, ?, ?, 'plus', 'attend', ?, ?, ?, 1)",
      ).run(sid, date, time, SOURCE_LABEL.attend, st.attendPoints, AUTO);
      this.store.bump();
      return st.attendPoints;
    });
  }

  // 등원이 취소되거나 지워지면 그날 출석 상점도 취소한다
  onAttendRemoved(sid, date, time) {
    const n = this.db.prepare(
      "UPDATE point_records SET canceled_at = ?, canceled_by = '출결 취소' WHERE student_id = ? AND date = ? AND source = 'attend' AND canceled_at IS NULL",
    ).run(`${date} ${time}`, sid, date).changes;
    if (n) this.store.bump();
  }

  // 등원 화면·문자에 보여 줄 오늘의 자동 상점과 현재 잔액
  checkInSummary(sid, date) {
    const added = this.db.prepare(
      "SELECT reason, amount FROM point_records WHERE student_id = ? AND date = ? AND source IN ('attend', 'improve', 'keep') AND canceled_at IS NULL ORDER BY id",
    ).all(sid, date);
    return { balance: this.balanceOf(sid), added };
  }

  // 출석 향상·유지 보너스 (설계서 9-4 ②). 지난주를 아직 계산하지 않았으면 계산해 준다.
  runWeeklyBonus(today, time) {
    const thisMon = mondayOf(today);
    const lastMon = addDays(thisMon, -7);
    const doneRow = this.db.prepare("SELECT value FROM kv WHERE key = 'bonus_weeks'").get();
    const done = doneRow ? JSON.parse(doneRow.value) : [];
    if (done.includes(lastMon)) return { week: lastMon, skipped: true };

    const st = this.settings();
    const holidays = new Set(this.store.holidays());
    const opDays = (mon) => [0, 1, 2, 3, 4].map((i) => addDays(mon, i)).filter((d) => !holidays.has(d));
    const lastDays = opDays(lastMon);
    const prevDays = [...opDays(addDays(lastMon, -14)), ...opDays(addDays(lastMon, -7))];
    const att = this.store.attendance();
    const count = (sid, days) => days.filter((d) => att[d] && att[d][sid] && att[d][sid].inTime).length;

    const given = [];
    tx(this.db, () => {
      if (lastDays.length && prevDays.length) {
        const ins = this.db.prepare(
          "INSERT INTO point_records(student_id, date, time, kind, source, reason, amount, teacher, exempt, week) VALUES (?, ?, ?, 'plus', ?, ?, ?, ?, 1, ?)",
        );
        for (const s of this.store.students()) {
          const a = count(s.id, lastDays);   // 지난주 출석일
          const b = count(s.id, prevDays);   // 그 전 2주 출석일
          if (b === 0) continue;             // 신규·복귀 학생은 비교할 기준이 없다
          // 출석률 비교를 정수로: a/L 대 b/P  →  a·P 대 b·L
          const L = lastDays.length; const P = prevDays.length;
          const diff = a * P - b * L;
          if (diff >= 0 && st.keepOn && st.keepPoints > 0) {
            ins.run(s.id, today, time, 'keep', SOURCE_LABEL.keep, st.keepPoints, AUTO, lastMon);
            given.push({ sid: s.id, source: 'keep', amount: st.keepPoints });
          }
          if (diff > 0 && st.improveOn && st.improveMax > 0) {
            const pct = Math.floor((diff * 100) / (b * L));
            const pts = Math.min(pct, st.improveMax);
            if (pts > 0) {
              ins.run(s.id, today, time, 'improve', `${SOURCE_LABEL.improve} (+${pct}%)`, pts, AUTO, lastMon);
              given.push({ sid: s.id, source: 'improve', amount: pts });
            }
          }
        }
      }
      const keep = [...done, lastMon].sort().slice(-30);
      this.db.prepare("INSERT INTO kv(key, value) VALUES ('bonus_weeks', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(JSON.stringify(keep));
      if (given.length) this.store.bump();
    });
    return { week: lastMon, given };
  }

  // ----- 원생 삭제·백업 -----

  deleteForStudents(ids) {
    const del = this.db.prepare('DELETE FROM point_records WHERE student_id = ?');
    for (const id of ids) del.run(id);
  }

  exportAll() {
    const c = this.config();
    const bw = this.db.prepare("SELECT value FROM kv WHERE key = 'bonus_weeks'").get();
    return {
      records: this.db.prepare('SELECT * FROM point_records ORDER BY id').all(),
      items: c.items, presets: c.presets, teachers: c.teachers, settings: c.settings,
      bonusWeeks: bw ? JSON.parse(bw.value) : [],
    };
  }

  // 백업에 포인트가 있으면 그대로 넣고, 없으면(학원 PC 백업) 기록만 비운다. 설정은 그대로 둔다.
  importAll(points, studentIds) {
    this.db.exec('DELETE FROM point_records');
    this.db.prepare("DELETE FROM kv WHERE key = 'bonus_weeks'").run();
    if (!points || typeof points !== 'object') return;
    if (points.items || points.presets || points.teachers || points.settings) {
      const cur = this.config();
      this.setConfig({
        settings: points.settings || cur.settings,
        items: points.items || cur.items,
        presets: points.presets || cur.presets,
        teachers: points.teachers || cur.teachers,
      });
    }
    const ins = this.db.prepare(
      'INSERT INTO point_records(student_id, date, time, kind, source, reason, amount, teacher, exempt, week, canceled_at, canceled_by) '
      + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    for (const r of Array.isArray(points.records) ? points.records : []) {
      if (!studentIds.has(Number(r.student_id))) continue;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(r.date) || !Number.isInteger(r.amount)) continue;
      if (!['plus', 'minus', 'spend'].includes(r.kind)) continue;
      ins.run(Number(r.student_id), r.date, String(r.time || '00:00'), r.kind, String(r.source || 'manual'),
        String(r.reason || ''), r.amount, String(r.teacher || ''), r.exempt ? 1 : 0, r.week || null,
        r.canceled_at || null, r.canceled_by || null);
    }
    if (Array.isArray(points.bonusWeeks)) {
      this.db.prepare("INSERT INTO kv(key, value) VALUES ('bonus_weeks', ?)").run(JSON.stringify(points.bonusWeeks.filter((w) => typeof w === 'string')));
    }
  }

}

function toRecord(r) {
  return {
    id: r.id, studentId: r.student_id, date: r.date, time: r.time, kind: r.kind, source: r.source,
    reason: r.reason, amount: r.amount, teacher: r.teacher, exempt: !!r.exempt, week: r.week,
    canceledAt: r.canceled_at, canceledBy: r.canceled_by,
  };
}

module.exports = { Points, DEFAULT_SETTINGS, mondayOf, addDays };
