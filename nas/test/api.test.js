// API 시험: node --test test/
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { openDb } from '../server/db.js';
import { createAuth } from '../server/auth.js';
import { createApp } from '../server/app.js';
import { setNowForTest } from '../server/time.js';

let server, base, dataDir, app, db;
const quiet = () => {};

before(async () => {
  process.env.SBCP_SETUP_CODE = '123456';
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbcp-test-'));
  db = openDb(path.join(dataDir, 'sbcp.db'));
  const auth = createAuth(db, { log: quiet });
  app = createApp({ db, auth, dataDir, publicDir: path.join(import.meta.dirname, '..', 'public'), log: quiet });
  server = http.createServer((q, r) => app.handle(q, r));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
});
after(() => { app.close(); server.close(); db.close(); fs.rmSync(dataDir, { recursive: true, force: true }); setNowForTest(null); });

// 기기 하나 = 쿠키 묶음 하나
function device() {
  const jar = {};
  async function call(method, p, body) {
    const headers = { 'Content-Type': 'application/json', 'X-SBCP': '1' };
    const c = Object.entries(jar).map(([k, v]) => k + '=' + v).join('; ');
    if (c) headers.Cookie = c;
    const res = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const sc of res.headers.getSetCookie()) {
      const [kv, ...attrs] = sc.split(';');
      const [k, v] = kv.split('=');
      if (attrs.some((a) => /Max-Age=0/i.test(a)) || v === '') delete jar[k.trim()]; else jar[k.trim()] = v;
    }
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, body: json };
  }
  return { call, jar };
}

test('처음 설치: 설치 코드가 있어야 비밀번호를 정한다', async () => {
  const d = device();
  let r = await d.call('GET', '/api/state');
  assert.equal(r.body.meta.needsSetup, true);
  r = await d.call('POST', '/api/attend', { no: '01' });
  assert.equal(r.status, 409);
  r = await d.call('POST', '/api/setup', { code: '000000', teacherPassword: 'tttt', adminPassword: 'aaaa' });
  assert.equal(r.status, 403);
  r = await d.call('POST', '/api/setup', { code: '123456', teacherPassword: 'same', adminPassword: 'same' });
  assert.equal(r.status, 400);
  r = await d.call('POST', '/api/setup', { code: '123456', teacherPassword: 'teach1', adminPassword: 'admin1' });
  assert.equal(r.status, 200);
  r = await d.call('POST', '/api/setup', { code: '123456', teacherPassword: 'x1234', adminPassword: 'y1234' });
  assert.equal(r.status, 409);
});

test('X-SBCP 헤더 없는 변경 요청은 막는다', async () => {
  const res = await fetch(base + '/api/attend', { method: 'POST', body: '{"no":"01"}' });
  assert.equal(res.status, 403);
});

test('원장님 권한: 원생 등록, 연락처는 선생님 이상만 보인다', async () => {
  const admin = device();
  let r = await admin.call('POST', '/api/students', { no: '1', name: '김민준', level: 'Lv.5', momPhone: '010-1111-2222' });
  assert.equal(r.status, 401);
  r = await admin.call('POST', '/api/auth/unlock', { role: 'admin', password: 'admin1' });
  assert.equal(r.status, 200);
  r = await admin.call('POST', '/api/students', { no: '1', name: '김민준', level: 'Lv.5', momPhone: '010-1111-2222', dadSms: false });
  assert.equal(r.status, 200);
  r = await admin.call('POST', '/api/students', { no: '01', name: '중복', level: '' });
  assert.equal(r.status, 409);
  r = await admin.call('POST', '/api/students', { no: '02', name: '이서연', momPhone: 'abc' });
  assert.equal(r.status, 400);
  r = await admin.call('POST', '/api/students', { no: '02', name: '이서연' });
  assert.equal(r.status, 200);

  const pub = device();
  r = await pub.call('GET', '/api/state');
  const s = r.body.students.find((x) => x.no === '01');
  assert.equal(s.name, '김민준');
  assert.equal(s.momPhone, undefined, '비밀번호 없이는 연락처가 안 보인다');

  r = await admin.call('GET', '/api/state');
  const s2 = r.body.students.find((x) => x.no === '01');
  assert.equal(s2.momPhone, '010-1111-2222');
  assert.equal(s2.momSms, true);
  assert.equal(s2.dadSms, false);
});

test('등원 → 하원 → 완료, 6초 취소', async () => {
  setNowForTest('2026-12-08T15:02:00');
  const desk = device();
  let r = await desk.call('POST', '/api/attend', { no: '1' });
  assert.equal(r.body.result, 'in');
  assert.equal(r.body.record.inTime, '15:02');
  assert.equal(r.body.date, '2026-12-08');
  // 바로 취소
  r = await desk.call('POST', '/api/attend/undo', { token: r.body.undoToken });
  assert.equal(r.status, 200);
  r = await desk.call('GET', '/api/state');
  assert.equal(r.body.attendance['2026-12-08']?.[r.body.students[0].id], undefined);

  r = await desk.call('POST', '/api/attend', { no: '01' });
  assert.equal(r.body.result, 'in');
  setNowForTest('2026-12-08T17:40:00');
  r = await desk.call('POST', '/api/attend', { no: '01' });
  assert.equal(r.body.result, 'out');
  assert.deepEqual(r.body.record, { inTime: '15:02', outTime: '17:40' });
  r = await desk.call('POST', '/api/attend', { no: '01' });
  assert.equal(r.body.result, 'done');
  r = await desk.call('POST', '/api/attend', { no: '77' });
  assert.equal(r.body.result, 'notfound');
  // 같은 토큰은 두 번 못 쓴다
  r = await desk.call('POST', '/api/attend/undo', { token: 'nope' });
  assert.equal(r.status, 410);
});

test('오늘 기록 지우기(✕)는 선생님 비밀번호가 필요하다', async () => {
  const pub = device();
  const st = (await pub.call('GET', '/api/state')).body;
  const sid = st.students.find((x) => x.no === '01').id;
  let r = await pub.call('POST', '/api/attendance/cancel', { sid, field: 'outTime' });
  assert.equal(r.status, 401);

  const phone = device();
  r = await phone.call('POST', '/api/auth/unlock', { role: 'teacher', password: 'wrong' });
  assert.equal(r.status, 401);
  r = await phone.call('POST', '/api/auth/unlock', { role: 'teacher', password: 'teach1', remember: true });
  assert.equal(r.status, 200);
  assert.ok(phone.jar.sbcp_t, '선생님 폰은 기억 쿠키를 받는다');
  r = await phone.call('POST', '/api/attendance/cancel', { sid, field: 'outTime' });
  assert.equal(r.status, 200);
  r = await phone.call('GET', '/api/state');
  assert.equal(r.body.meta.role, 'teacher');
  assert.equal(r.body.attendance['2026-12-08'][sid].outTime, null);
  // 원장님 기능은 안 된다
  r = await phone.call('PUT', '/api/settings', { academyName: 'x' });
  assert.equal(r.status, 401);
});

test('출결 데스크 모드: 선생님 비밀번호를 기억하지 않고, 잠그면 다시 막힌다', async () => {
  const pc = device();
  await pc.call('POST', '/api/auth/unlock', { role: 'admin', password: 'admin1' });
  let r = await pc.call('POST', '/api/auth/desk', { on: true });
  assert.equal(r.status, 200);
  assert.ok(pc.jar.sbcp_d);
  await pc.call('POST', '/api/auth/lock');
  r = await pc.call('GET', '/api/state');
  assert.equal(r.body.meta.desk, true);
  assert.equal(r.body.meta.role, 'public');

  r = await pc.call('POST', '/api/auth/unlock', { role: 'teacher', password: 'teach1', remember: true });
  assert.equal(r.status, 200);
  assert.equal(pc.jar.sbcp_t, undefined, '데스크에서는 기억 쿠키를 주지 않는다');
  r = await pc.call('GET', '/api/state');
  assert.equal(r.body.meta.role, 'teacher');
  await pc.call('POST', '/api/auth/lock');
  r = await pc.call('GET', '/api/state');
  assert.equal(r.body.meta.role, 'public');
});

test('선생님 비밀번호를 바꾸면 기억한 폰이 모두 풀린다', async () => {
  const phone = device();
  await phone.call('POST', '/api/auth/unlock', { role: 'teacher', password: 'teach1', remember: true });
  assert.equal((await phone.call('GET', '/api/state')).body.meta.role, 'teacher');
  const admin = device();
  await admin.call('POST', '/api/auth/unlock', { role: 'admin', password: 'admin1' });
  let r = await admin.call('POST', '/api/auth/password', { which: 'teacher', password: 'admin1' });
  assert.equal(r.status, 400, '원장님 비밀번호와 같으면 안 된다');
  r = await admin.call('POST', '/api/auth/password', { which: 'teacher', password: 'teach2' });
  assert.equal(r.status, 200);
  assert.equal((await phone.call('GET', '/api/state')).body.meta.role, 'public');
  r = await phone.call('POST', '/api/auth/unlock', { role: 'teacher', password: 'teach2', remember: true });
  assert.equal(r.status, 200);
});

test('백업 불러오기: 데스크톱판 백업 파일', async () => {
  const backup = {
    students: [{ id: 1700000000001, no: '01', name: '김하늘', level: 'Lv.1' }, { id: 1700000000002, no: '02', name: '박바다', level: '' }],
    attendance: {
      '2026-12-01': { 1700000000001: { inTime: '15:00', outTime: '17:00' }, 1700000000002: { inTime: '15:10', outTime: null }, 999: { inTime: '15:00' } },
      '2026-12-02': { 1700000000001: { inTime: '15:05', outTime: null } },
    },
    stats: {}, holidays: ['2026-12-25'], settings: { academyName: '시험학원', phone: '010' },
    weekly: { reports: { '2026-11-30': { 1700000000001: { text: '잘했어요', at: '2026-12-07 13:30' } } }, tries: {} },
    lucky: { '2026-11': { winners: [] } }, backupAt: '2026-12-08 10:00',
  };
  const admin = device();
  let r = await admin.call('POST', '/api/import', backup);
  assert.equal(r.status, 401);
  await admin.call('POST', '/api/auth/unlock', { role: 'admin', password: 'admin1' });
  r = await admin.call('POST', '/api/import', { students: 'x' });
  assert.equal(r.status, 400);
  r = await admin.call('POST', '/api/import', backup);
  assert.equal(r.status, 200);
  assert.equal(r.body.students, 2);
  assert.equal(r.body.days, 2);
  assert.equal(r.body.records, 3);
  assert.equal(r.body.skipped, 1, '없는 학생(999)의 기록은 건너뛴다');
  assert.ok(fs.existsSync(path.join(dataDir, 'backups', r.body.beforeBackup)), '덮어쓰기 전 상태를 남긴다');

  r = await admin.call('GET', '/api/state');
  assert.equal(r.body.students.length, 2);
  assert.equal(r.body.settings.academyName, '시험학원');
  assert.deepEqual(r.body.holidays, ['2026-12-25']);
  assert.equal(r.body.attendance['2026-12-01']['1700000000002'].outTime, null);
  assert.equal(r.body.weekly.reports['2026-11-30']['1700000000001'].text, '잘했어요');
  assert.equal(r.body.students[0].momSms, true);

  // 내보낸 파일을 다시 불러와도 같아야 한다
  const exp = await admin.call('GET', '/api/backup');
  assert.equal(exp.status, 200);
  r = await admin.call('POST', '/api/import', exp.body);
  assert.equal(r.status, 200);
  assert.equal(r.body.records, 3);

  // 원생 삭제는 출결도 지운다
  r = await admin.call('DELETE', '/api/students/1700000000001');
  assert.equal(r.status, 200);
  r = await admin.call('GET', '/api/state');
  assert.equal(r.body.attendance['2026-12-02'], undefined);
});

test('비밀번호를 연달아 틀리면 잠시 막는다', async () => {
  const d = device();
  let r;
  for (let i = 0; i < 5; i++) r = await d.call('POST', '/api/auth/unlock', { role: 'admin', password: 'bad' + i });
  r = await d.call('POST', '/api/auth/unlock', { role: 'admin', password: 'admin1' });
  assert.equal(r.status, 429);
});

