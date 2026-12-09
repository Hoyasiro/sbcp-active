// 요청 처리 — 화면(public/)과 /api/*
//
// 권한 (설계서 3-1절)
//   public : 등·하원 체크, 6초 안 본인 취소, 출결 데스크 화면에 필요한 데이터
//   teacher: 오늘 출결 기록 지우기(✕), 학부모 연락처, 주간 리포트 화면
//   admin  : 원생·설정·휴원일·데이터 관리, 비밀번호 변경, 출결 데스크 모드
import path from 'node:path';
import crypto from 'node:crypto';
import { kvGet, kvSet, tx } from './db.js';
import { parseCookies, clientIp, sendJson, readJson, serveStatic, HttpError } from './http.js';
import { snapshot } from './backup.js';
import { createPoints } from './points.js';
import { createSms } from './sms.js';
import { createAi, TONE_LABEL } from './ai.js';
import { createEvents } from './events.js';
import { today, nowHM, now, fmtDate, fmtHM, isDate, isHM } from './time.js';

export const APP_VERSION = 'SBCP NAS 0.4';
const UNDO_MS = 8000;   // 화면의 6초 취소 버튼 + 여유
const RANK = { public: 0, teacher: 1, admin: 2 };
const DEF_SETTINGS = { academyName: '삼성영어 셀레나', phone: '' };

export function createApp({ db, auth, dataDir, publicDir, log = console.log, smsSend, aiFetch, aiGapMs, startWorkers = true }) {
  // ----- 변경 알림 (다른 기기 화면을 바로 새로 그리게) -----
  let version = 1;
  const listeners = new Set();
  function changed() {
    version += 1;
    const msg = 'data: ' + JSON.stringify({ v: version }) + '\n\n';
    for (const res of listeners) { try { res.write(msg); } catch {} }
  }
  const heartbeat = setInterval(() => { for (const res of listeners) { try { res.write(': ping\n\n'); } catch {} } }, 25000);

  const undo = new Map();   // 토큰 → { sid, date, kind, exp }
  const points = createPoints(db, { changed: () => changed(), log });
  const sms = createSms(db, { points, changed: () => changed(), log, ...(smsSend ? { send: smsSend } : {}),
    academyName: () => Object.assign({}, DEF_SETTINGS, kvGet(db, 'settings', {})).academyName });
  const ai = createAi(db, { changed: () => changed(), log, ...(aiFetch ? { fetchImpl: aiFetch } : {}), ...(aiGapMs != null ? { gapMs: aiGapMs, rateWaitMs: aiGapMs } : {}) });
  const events = createEvents(db, { changed: () => changed(), log });
  if (startWorkers) { sms.start(); ai.start(); events.start(); }

  // ----- 데이터 → 화면용 모양 (데스크톱판 DB와 같은 모양) -----
  function studentOut(r, role) {
    const s = { id: r.id, no: r.no, name: r.name, level: r.level };
    if (RANK[role] >= RANK.teacher) {
      s.momPhone = r.mom_phone; s.momSms = !!r.mom_sms;
      s.dadPhone = r.dad_phone; s.dadSms = !!r.dad_sms;
    }
    return s;
  }
  function attendanceMap() {
    const out = {};
    for (const r of db.prepare('SELECT date, student_id, in_time, out_time FROM attendance ORDER BY date').all()) {
      (out[r.date] ||= {})[r.student_id] = { inTime: r.in_time, outTime: r.out_time || null };
    }
    return out;
  }
  function stateFor(who) {
    const n = now();
    return {
      students: db.prepare('SELECT * FROM students ORDER BY no').all().map((r) => studentOut(r, who.role)),
      attendance: attendanceMap(),
      holidays: db.prepare('SELECT date FROM holidays ORDER BY date').all().map((r) => r.date),
      settings: Object.assign({}, DEF_SETTINGS, kvGet(db, 'settings', {})),
      weekly: kvGet(db, 'weekly', { reports: {}, tries: {} }),
      lucky: events.stateOut(who.role),
      ai: RANK[who.role] >= RANK.teacher ? { hasKey: !!kvGet(db, 'aiKey', ''), running: ai.isRunning() } : null,
      // 포인트는 선생님 이상만 (학원 화면에는 보여 주지 않는다, 9-5절)
      points: RANK[who.role] >= RANK.teacher ? { summary: points.summary(), config: points.config() } : null,
      sms: RANK[who.role] >= RANK.admin ? sms.status().counts : null,
      meta: {
        version, role: who.role, desk: who.desk, needsSetup: auth.needsSetup(), appVersion: APP_VERSION,
        serverNow: n.getTime(), serverDate: fmtDate(n), serverTime: fmtHM(n),
      },
    };
  }

  // ----- 출결 -----
  function attend(noRaw) {
    const no = String(noRaw || '').replace(/\D/g, '').slice(0, 2).padStart(2, '0');
    const s = db.prepare('SELECT * FROM students WHERE no = ?').get(no);
    if (!s) return { result: 'notfound', no };
    try { points.weeklyBonus(); } catch (e) { log('⚠️ 출석 보너스 계산 실패: ' + e.message); }   // 월요일 첫 등원 전에 보너스를 넣어 둔다
    const td = today(), t = nowHM();
    const rec = db.prepare('SELECT in_time, out_time FROM attendance WHERE date = ? AND student_id = ?').get(td, s.id);
    let result, pt = null, lucky = null;
    if (!rec) {
      tx(db, () => {
        db.prepare('INSERT INTO attendance (date, student_id, in_time, out_time) VALUES (?, ?, ?, NULL)').run(td, s.id, t);
        pt = points.onCheckIn(s.id, td);
      });
      result = 'in';
      try { lucky = events.onCheckIn(s.id); } catch (e) { log('⚠️ 이벤트 공개 실패: ' + e.message); }
    } else if (!rec.out_time) {
      db.prepare('UPDATE attendance SET out_time = ? WHERE date = ? AND student_id = ?').run(t, td, s.id);
      result = 'out';
    } else {
      return { result: 'done', student: studentOut(s, 'public'), date: td, record: { inTime: rec.in_time, outTime: rec.out_time } };
    }
    sms.onAttend(s.id, result, td, t);   // 10초 뒤 확정되면 학부모 문자
    const token = crypto.randomBytes(12).toString('base64url');
    undo.set(token, { sid: s.id, date: td, kind: result, exp: Date.now() + UNDO_MS });
    for (const [k, u] of undo) if (u.exp < Date.now()) undo.delete(k);
    changed();
    const r2 = db.prepare('SELECT in_time, out_time FROM attendance WHERE date = ? AND student_id = ?').get(td, s.id);
    // 학생 본인이 자기 포인트를 잠깐 본다 (등원 때만)
    const point = pt ? { added: pt.added, balance: pt.balance } : null;
    return { result, student: studentOut(s, 'public'), date: td, record: { inTime: r2.in_time, outTime: r2.out_time || null }, undoToken: token, point, lucky };
  }

  function undoAttend(token) {
    const u = undo.get(token);
    undo.delete(token);
    if (!u || u.exp < Date.now()) throw new HttpError(410, '취소할 수 있는 시간이 지났습니다. 선생님께 말씀해 주세요.');
    if (u.kind === 'in') {
      tx(db, () => {
        db.prepare('DELETE FROM attendance WHERE date = ? AND student_id = ?').run(u.date, u.sid);
        points.onCheckInRemoved(u.sid, u.date, '학생 취소');
        events.onCheckInRemoved(u.sid, u.date);
      });
    }
    else db.prepare('UPDATE attendance SET out_time = NULL WHERE date = ? AND student_id = ?').run(u.date, u.sid);
    changed();
    return { ok: true, sid: u.sid, date: u.date, kind: u.kind };
  }

  function cancelAttendance({ sid, field }) {
    const td = today();
    const id = Number(sid);
    if (field === 'all') {
      tx(db, () => {
        db.prepare('DELETE FROM attendance WHERE date = ? AND student_id = ?').run(td, id);
        points.onCheckInRemoved(id, td, '출결 삭제');
        events.onCheckInRemoved(id, td);
      });
    }
    else if (field === 'outTime') db.prepare('UPDATE attendance SET out_time = NULL WHERE date = ? AND student_id = ?').run(td, id);
    else throw new HttpError(400, '잘못된 요청입니다.');
    changed();
    return { ok: true };
  }

  // ----- 원생 -----
  function cleanStudent(b) {
    const no = String(b.no || '').replace(/\D/g, '').slice(0, 2).padStart(2, '0');
    const name = String(b.name || '').trim();
    if (!b.no || !name) throw new HttpError(400, '등록번호, 이름은 필수입니다.');
    if (name.length > 20) throw new HttpError(400, '이름이 너무 깁니다.');
    const phone = (v) => {
      const p = String(v || '').trim();
      if (p && !/^[0-9-]{9,14}$/.test(p)) throw new HttpError(400, '연락처는 숫자와 - 만 넣어 주세요. (예: 010-1234-5678)');
      return p;
    };
    return {
      no, name, level: String(b.level || '').trim().slice(0, 30),
      mom_phone: phone(b.momPhone), mom_sms: b.momSms === false ? 0 : 1,
      dad_phone: phone(b.dadPhone), dad_sms: b.dadSms === false ? 0 : 1,
    };
  }
  function addStudent(b) {
    const s = cleanStudent(b);
    if (db.prepare('SELECT 1 FROM students WHERE no = ?').get(s.no)) throw new HttpError(409, '이미 사용 중인 번호입니다.');
    const maxId = db.prepare('SELECT MAX(id) m FROM students').get().m || 0;
    const id = Math.max(Date.now(), maxId + 1);
    db.prepare('INSERT INTO students (id, no, name, level, mom_phone, mom_sms, dad_phone, dad_sms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, s.no, s.name, s.level, s.mom_phone, s.mom_sms, s.dad_phone, s.dad_sms);
    changed();
    return { ok: true, id };
  }
  function editStudent(id, b) {
    const s = cleanStudent(b);
    if (!db.prepare('SELECT 1 FROM students WHERE id = ?').get(id)) throw new HttpError(404, '학생을 찾을 수 없습니다.');
    if (db.prepare('SELECT 1 FROM students WHERE no = ? AND id <> ?').get(s.no, id)) throw new HttpError(409, '이미 사용 중인 번호입니다.');
    db.prepare('UPDATE students SET no = ?, name = ?, level = ?, mom_phone = ?, mom_sms = ?, dad_phone = ?, dad_sms = ? WHERE id = ?')
      .run(s.no, s.name, s.level, s.mom_phone, s.mom_sms, s.dad_phone, s.dad_sms, id);
    changed();
    return { ok: true };
  }
  function deleteStudent(id) {
    tx(db, () => {
      db.prepare('DELETE FROM attendance WHERE student_id = ?').run(id);
      db.prepare('DELETE FROM points WHERE student_id = ?').run(id);
      db.prepare('DELETE FROM students WHERE id = ?').run(id);
    });
    changed();
    return { ok: true };
  }

  // ----- 휴원일·설정 -----
  function addHolidays(dates) {
    if (!Array.isArray(dates) || !dates.every(isDate)) throw new HttpError(400, '날짜 형식이 올바르지 않습니다.');
    let added = 0;
    for (const d of dates) added += db.prepare('INSERT OR IGNORE INTO holidays (date) VALUES (?)').run(d).changes;
    if (added) changed();
    return { ok: true, added };
  }
  function removeHoliday(d) {
    db.prepare('DELETE FROM holidays WHERE date = ?').run(d);
    changed();
    return { ok: true };
  }
  function saveSettings(b) {
    const cur = Object.assign({}, DEF_SETTINGS, kvGet(db, 'settings', {}));
    cur.academyName = String(b.academyName || '').trim().slice(0, 40) || '학원';
    cur.phone = String(b.phone || '').trim().slice(0, 20);
    kvSet(db, 'settings', cur);
    changed();
    return { ok: true };
  }

  // ----- 백업 내보내기 / 불러오기 (데스크톱판 백업 파일과 같은 모양) -----
  function exportBackup() {
    const st = stateFor({ role: 'admin', desk: false });
    const n = now();
    return {
      students: st.students, attendance: st.attendance, stats: {}, holidays: st.holidays,
      settings: st.settings, weekly: st.weekly,
      ...events.exportAll(),
      reportHistory: ai.history(),
      ...points.exportAll(),
      backupAt: fmtDate(n) + ' ' + fmtHM(n), appVersion: APP_VERSION,
    };
  }
  function validateBackup(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return '백업 파일의 내용이 비어 있거나 형식이 다릅니다.';
    if (!Array.isArray(obj.students)) return '학생 명단(students)이 없습니다. 이 프로그램에서 만든 백업 파일이 맞는지 확인해 주세요.';
    if (!obj.attendance || typeof obj.attendance !== 'object' || Array.isArray(obj.attendance)) return '출결 기록(attendance)이 없습니다.';
    const nos = new Set();
    for (let i = 0; i < obj.students.length; i++) {
      const s = obj.students[i];
      if (!s || s.id == null || !s.no || !s.name || !Number.isFinite(Number(s.id))) return (i + 1) + '번째 학생 정보가 손상되었습니다 (번호·이름 누락).';
      const no = String(s.no).padStart(2, '0');
      if (nos.has(no)) return '등록번호 ' + no + '이(가) 두 번 들어 있습니다.';
      nos.add(no);
    }
    return null;
  }
  function importBackup(obj) {
    const problem = validateBackup(obj);
    if (problem) throw new HttpError(400, problem);
    // 덮어쓰기 직전 상태를 따로 한 벌 남긴다
    const stamp = fmtDate(now()) + '_' + fmtHM(now()).replace(':', '');
    const before = path.join(dataDir, 'backups', 'before-import-' + stamp + '.db');
    snapshot(db, before);

    const ids = new Set();
    let days = 0, records = 0, skipped = 0, pr = { points: 0, pointsSkipped: 0 };
    tx(db, () => {
      // 데스크톱판 백업처럼 포인트가 없는 파일이면 지금 포인트 기록을 살려 둔다 (같은 학생 id끼리)
      const keepPoints = points.currentRows();
      // 데스크톱판 백업에는 학부모 연락처가 없다 → 같은 학생 id의 지금 연락처를 살려 둔다 (전환하는 날 다시 불러와도 연락처가 남게)
      const oldContacts = new Map(db.prepare('SELECT id, mom_phone, mom_sms, dad_phone, dad_sms FROM students').all().map((r) => [r.id, r]));
      db.exec('DELETE FROM points; DELETE FROM attendance; DELETE FROM students; DELETE FROM holidays;');
      const ins = db.prepare('INSERT INTO students (id, no, name, level, mom_phone, mom_sms, dad_phone, dad_sms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
      for (const s of obj.students) {
        const id = Number(s.id);
        const hasContacts = 'momPhone' in s || 'dadPhone' in s;
        const old = !hasContacts && oldContacts.get(id);
        if (old) {
          ins.run(id, String(s.no).padStart(2, '0'), String(s.name).trim(), String(s.level || ''), old.mom_phone, old.mom_sms, old.dad_phone, old.dad_sms);
        } else {
          ins.run(id, String(s.no).padStart(2, '0'), String(s.name).trim(), String(s.level || ''),
            String(s.momPhone || ''), s.momSms === false ? 0 : 1, String(s.dadPhone || ''), s.dadSms === false ? 0 : 1);
        }
        ids.add(id);
      }
      const insA = db.prepare('INSERT OR REPLACE INTO attendance (date, student_id, in_time, out_time) VALUES (?, ?, ?, ?)');
      for (const [d, bySid] of Object.entries(obj.attendance)) {
        if (!isDate(d) || !bySid || typeof bySid !== 'object') continue;
        let any = false;
        for (const [sid, r] of Object.entries(bySid)) {
          if (!ids.has(Number(sid)) || !r || !isHM(r.inTime)) { skipped++; continue; }   // 삭제된 학생의 기록 등
          insA.run(d, Number(sid), r.inTime, isHM(r.outTime) ? r.outTime : null);
          records++; any = true;
        }
        if (any) days++;
      }
      const insH = db.prepare('INSERT OR IGNORE INTO holidays (date) VALUES (?)');
      for (const d of Array.isArray(obj.holidays) ? obj.holidays : []) if (isDate(d)) insH.run(d);
      if (obj.settings && typeof obj.settings === 'object') {
        kvSet(db, 'settings', Object.assign({}, DEF_SETTINGS, {
          academyName: String(obj.settings.academyName || DEF_SETTINGS.academyName), phone: String(obj.settings.phone || ''),
        }));
      }
      kvSet(db, 'weekly', obj.weekly && typeof obj.weekly === 'object' ? obj.weekly : { reports: {}, tries: {} });
      events.importAll(obj);
      if (Array.isArray(obj.reportHistory)) kvSet(db, 'reportHistory', obj.reportHistory.slice(0, 1000));
      pr = points.importAll(obj, ids, keepPoints);
    });
    changed();
    log('데이터 불러오기: 학생 ' + obj.students.length + '명, 출결 ' + days + '일 (' + records + '건), 건너뜀 ' + skipped + '건, 포인트 ' + pr.points + '건');
    return { ok: true, students: obj.students.length, days, records, skipped, ...pr, beforeBackup: path.basename(before) };
  }

  // ----- 라우팅 -----
  function need(who, role) {
    if (RANK[who.role] < RANK[role]) {
      const e = new HttpError(401, role === 'admin' ? '원장님 비밀번호가 필요합니다.' : '선생님 비밀번호가 필요합니다.');
      e.need = role;   // 화면이 비밀번호 창을 띄우고 같은 요청을 다시 보낼 수 있게
      throw e;
    }
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    if (!p.startsWith('/api/')) {
      if (req.method === 'GET' && serveStatic(req, res, publicDir)) return;
      return sendJson(res, 404, { error: '없는 주소입니다.' });
    }

    const cookies = parseCookies(req);
    const who = auth.identify(cookies);
    const ip = clientIp(req);
    try {
      // 바꾸는 요청은 우리 화면에서 온 것만 받는다 (다른 사이트가 몰래 보내는 요청 차단)
      if (req.method !== 'GET' && req.headers['x-sbcp'] !== '1') throw new HttpError(403, '허용되지 않은 요청입니다.');

      const m = (method, re) => req.method === method && re.exec(p);
      let r;

      if (m('GET', /^\/api\/state$/)) return sendJson(res, 200, stateFor(who));
      // 화면에서 입력 중일 때 5분 잠금을 늘린다 (요청이 오면 auth가 시간을 연장한다)
      if (m('GET', /^\/api\/ping$/)) return sendJson(res, 200, { role: who.role });

      if (m('GET', /^\/api\/events$/)) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
        res.write('data: ' + JSON.stringify({ v: version }) + '\n\n');
        listeners.add(res);
        req.on('close', () => listeners.delete(res));
        return;
      }

      if (m('POST', /^\/api\/setup$/)) {
        r = auth.setup(await readJson(req));
        if (!r.ok) throw new HttpError(r.status, r.error);
        changed();
        return sendJson(res, 200, { ok: true });
      }
      if (m('POST', /^\/api\/auth\/unlock$/)) {
        r = auth.unlock(await readJson(req), cookies, ip);
        if (!r.ok) throw new HttpError(r.status, r.error);
        return sendJson(res, 200, { ok: true }, r.setCookies);
      }
      if (m('POST', /^\/api\/auth\/lock$/)) return sendJson(res, 200, { ok: true }, auth.lock(cookies));
      if (m('POST', /^\/api\/auth\/forget$/)) return sendJson(res, 200, { ok: true }, auth.forget(cookies));
      if (m('POST', /^\/api\/auth\/password$/)) {
        need(who, 'admin');
        r = auth.changePassword(await readJson(req));
        if (!r.ok) throw new HttpError(r.status, r.error);
        return sendJson(res, 200, { ok: true });
      }
      if (m('POST', /^\/api\/auth\/desk$/)) {
        need(who, 'admin');
        const b = await readJson(req);
        return sendJson(res, 200, { ok: true }, auth.setDesk(!!b.on, cookies));
      }

      if (m('POST', /^\/api\/attend$/)) {
        if (auth.needsSetup()) throw new HttpError(409, '아직 처음 설치가 끝나지 않았습니다.');
        return sendJson(res, 200, attend((await readJson(req)).no));
      }
      if (m('POST', /^\/api\/attend\/undo$/)) return sendJson(res, 200, undoAttend((await readJson(req)).token));
      if (m('POST', /^\/api\/attendance\/cancel$/)) { need(who, 'teacher'); return sendJson(res, 200, cancelAttendance(await readJson(req))); }

      if (m('POST', /^\/api\/students$/)) { need(who, 'admin'); return sendJson(res, 200, addStudent(await readJson(req))); }
      if ((r = m('PUT', /^\/api\/students\/(\d+)$/))) { need(who, 'admin'); return sendJson(res, 200, editStudent(Number(r[1]), await readJson(req))); }
      if ((r = m('DELETE', /^\/api\/students\/(\d+)$/))) { need(who, 'admin'); return sendJson(res, 200, deleteStudent(Number(r[1]))); }

      if (m('POST', /^\/api\/holidays$/)) { need(who, 'admin'); return sendJson(res, 200, addHolidays((await readJson(req)).dates)); }
      if ((r = m('DELETE', /^\/api\/holidays\/(\d{4}-\d{2}-\d{2})$/))) { need(who, 'admin'); return sendJson(res, 200, removeHoliday(r[1])); }
      if (m('PUT', /^\/api\/settings$/)) { need(who, 'admin'); return sendJson(res, 200, saveSettings(await readJson(req))); }

      // ----- 포인트 -----
      if (m('POST', /^\/api\/points$/)) { need(who, 'teacher'); return sendJson(res, 200, points.give(await readJson(req))); }
      if (m('POST', /^\/api\/points\/spend$/)) { need(who, 'teacher'); return sendJson(res, 200, points.spend(await readJson(req))); }
      if ((r = m('POST', /^\/api\/points\/(\d+)\/cancel$/))) { need(who, 'teacher'); return sendJson(res, 200, points.cancel(Number(r[1]), await readJson(req), who.role)); }
      if ((r = m('GET', /^\/api\/points\/student\/(\d+)$/))) {
        need(who, 'teacher');
        return sendJson(res, 200, { ...points.balanceOf(Number(r[1])), history: points.history(Number(r[1])) });
      }
      if (m('PUT', /^\/api\/points\/config$/)) { need(who, 'admin'); return sendJson(res, 200, points.saveConfig(await readJson(req))); }
      if (m('GET', /^\/api\/points\/log$/)) {
        need(who, 'admin');
        return sendJson(res, 200, { rows: points.log(url.searchParams.get('from'), url.searchParams.get('to')) });
      }
      if (m('GET', /^\/api\/points\.csv$/)) {
        need(who, 'admin');
        const from = url.searchParams.get('from'), to = url.searchParams.get('to');
        const body = points.csv(from, to);
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store',
          'Content-Disposition': 'attachment; filename="points_' + from + '_' + to + '.csv"',
        });
        return res.end(body);
      }

      // ----- 자동 문자 (원장님) -----
      if (m('GET', /^\/api\/sms$/)) { need(who, 'admin'); return sendJson(res, 200, sms.status()); }
      if (m('PUT', /^\/api\/sms\/config$/)) { need(who, 'admin'); return sendJson(res, 200, sms.saveConfig(await readJson(req))); }
      if (m('POST', /^\/api\/sms\/test$/)) { need(who, 'admin'); return sendJson(res, 200, await sms.testSend(await readJson(req))); }
      if (m('POST', /^\/api\/sms\/retry$/)) { need(who, 'admin'); return sendJson(res, 200, sms.retryFailed()); }
      if ((r = m('POST', /^\/api\/sms\/(\d+)\/cancel$/))) { need(who, 'admin'); return sendJson(res, 200, sms.cancelOne(Number(r[1]))); }

      // ----- AI 리포트 -----
      if (m('POST', /^\/api\/reports\/generate$/)) { need(who, 'teacher'); return sendJson(res, 200, await ai.generate(await readJson(req))); }
      if (m('POST', /^\/api\/reports\/weekly\/run$/)) {
        need(who, 'teacher');
        if (ai.isRunning()) return sendJson(res, 200, { ok: false, error: '이미 만들고 있습니다.' });
        if (!kvGet(db, 'aiKey', '')) return sendJson(res, 200, { ok: false, error: 'AI 키가 등록되지 않았습니다.' });
        ai.runWeekly().catch((e) => log('⚠️ 리포트 생성 오류: ' + e.message));   // 오래 걸리므로 기다리지 않는다
        return sendJson(res, 200, { ok: true, started: true });
      }
      if (m('GET', /^\/api\/reports\/status$/)) { need(who, 'teacher'); return sendJson(res, 200, ai.status()); }
      if (m('GET', /^\/api\/reports\/history$/)) { need(who, 'teacher'); return sendJson(res, 200, { rows: ai.history(), toneLabel: TONE_LABEL }); }
      if (m('DELETE', /^\/api\/reports\/history$/)) { need(who, 'admin'); return sendJson(res, 200, ai.clearHistory()); }
      if (m('PUT', /^\/api\/ai\/key$/)) {
        need(who, 'admin');
        r = ai.saveKey(await readJson(req));
        if (!r.ok) throw new HttpError(400, r.error);
        return sendJson(res, 200, r);
      }
      if (m('POST', /^\/api\/ai\/test$/)) { need(who, 'admin'); return sendJson(res, 200, await ai.testKey()); }

      // ----- 이벤트 (럭키 드로우) -----
      if (m('PUT', /^\/api\/lucky\/config$/)) { need(who, 'admin'); return sendJson(res, 200, events.saveConfig(await readJson(req))); }
      if (m('POST', /^\/api\/lucky\/given$/)) {
        need(who, 'teacher');
        const b = await readJson(req);
        return sendJson(res, 200, events.setGiven(b.sid, b.given));
      }

      if (m('GET', /^\/api\/backup$/)) {
        need(who, 'admin');
        const body = JSON.stringify(exportBackup());
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
          'Content-Disposition': "attachment; filename=\"acad_backup_" + today() + ".json\"",
        });
        return res.end(body);
      }
      if (m('POST', /^\/api\/import$/)) { need(who, 'admin'); return sendJson(res, 200, importBackup(await readJson(req, 50_000_000))); }

      throw new HttpError(404, '없는 주소입니다.');
    } catch (e) {
      if (e instanceof HttpError) return sendJson(res, e.status, e.need ? { error: e.message, need: e.need } : { error: e.message });
      log('오류: ' + (e && e.stack || e));
      return sendJson(res, 500, { error: '서버에서 문제가 생겼습니다. 잠시 후 다시 시도해 주세요.' });
    }
  }

  function close() {
    sms.stop(); ai.stop(); events.stop();
    clearInterval(heartbeat);
    for (const res of listeners) { try { res.end(); } catch {} }
    listeners.clear();
  }

  return { handle, close, points, sms, ai, events };
}

