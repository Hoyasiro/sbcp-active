// 포인트 시험 (설계서 9절): node --test test/*.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { openDb, kvGet, kvSet } from '../server/db.js';
import { createAuth } from '../server/auth.js';
import { createApp } from '../server/app.js';
import { setNowForTest } from '../server/time.js';

let server, base, dataDir, app, db;
const quiet = () => {};

before(async () => {
  setNowForTest('2026-12-08T15:00:00');   // 화요일
  process.env.SBCP_SETUP_CODE = '123456';
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbcp-ptest-'));
  db = openDb(path.join(dataDir, 'sbcp.db'));
  const auth = createAuth(db, { log: quiet });
  app = createApp({ db, auth, dataDir, publicDir: path.join(import.meta.dirname, '..', 'public'), log: quiet });
  server = http.createServer((q, r) => app.handle(q, r));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
});
after(() => { app.close(); server.close(); db.close(); fs.rmSync(dataDir, { recursive: true, force: true }); setNowForTest(null); });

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
  return { call };
}

let admin, teacher, kiosk;
const sid = {};
const bal = async (no) => (await teacher.call('GET', '/api/points/student/' + sid[no])).body;
const reasonId = (cfg, name) => cfg.reasons.find((r) => r.name === name).id;

test('준비: 설치, 원생 4명', async () => {
  admin = device(); teacher = device(); kiosk = device();
  assert.equal((await admin.call('POST', '/api/setup', { code: '123456', teacherPassword: 'teach1', adminPassword: 'admin1' })).status, 200);
  await admin.call('POST', '/api/auth/unlock', { role: 'admin', password: 'admin1' });
  await teacher.call('POST', '/api/auth/unlock', { role: 'teacher', password: 'teach1', remember: true });
  for (const [no, name] of [['01', '가'], ['02', '나'], ['03', '다'], ['04', '라']]) {
    const r = await admin.call('POST', '/api/students', { no, name });
    sid[no] = r.body.id;
  }
});

test('학원 화면(비밀번호 없음)에는 포인트가 없고, 선생님은 요약과 설정을 받는다', async () => {
  assert.equal((await kiosk.call('GET', '/api/state')).body.points, null);
  const st = (await teacher.call('GET', '/api/state')).body;
  assert.ok(st.points.config.reasons.length >= 10);
  assert.deepEqual(st.points.config.teachers.map((t) => t.name), ['원장샘', '매니저샘', '내신영어샘', '삼성영어샘']);
  assert.equal((await kiosk.call('POST', '/api/points', { kind: 'merit', studentIds: [sid['01']], reason: 'x', amount: 5, teacher: '원장샘' })).status, 401);
});

test('출석 상점: 등원하면 +10, 6초 취소·선생님 ✕ 하면 함께 취소', async () => {
  let r = await kiosk.call('POST', '/api/attend', { no: '01' });
  assert.equal(r.body.result, 'in');
  assert.deepEqual(r.body.point, { added: 10, balance: 10 });
  r = await kiosk.call('POST', '/api/attend/undo', { token: r.body.undoToken });
  assert.equal((await bal('01')).balance, 0);
  r = await kiosk.call('POST', '/api/attend', { no: '01' });
  assert.deepEqual(r.body.point, { added: 10, balance: 10 });
  r = await kiosk.call('POST', '/api/attend', { no: '01' });   // 하원: 포인트 없음
  assert.equal(r.body.result, 'out');
  assert.equal(r.body.point, null);
  // 선생님이 오늘 기록 지우기 → 출석 상점 취소, 다시 등원하면 다시 받는다
  await teacher.call('POST', '/api/attendance/cancel', { sid: sid['01'], field: 'all' });
  assert.equal((await bal('01')).balance, 0);
  r = await kiosk.call('POST', '/api/attend', { no: '01' });
  assert.equal(r.body.point.balance, 10);
  const h = (await bal('01')).history;
  assert.equal(h.filter((x) => x.source === 'attend' && !x.canceledAt).length, 1);
  assert.equal(h.filter((x) => x.source === 'attend' && x.canceledAt).length, 2);
});

test('상점·벌점: 이유 버튼, 직접 입력, 여러 명, 하루 한도, 한도 제외', async () => {
  const cfg = (await teacher.call('GET', '/api/state')).body.points.config;
  let r = await teacher.call('POST', '/api/points', { kind: 'merit', studentIds: [sid['02'], sid['03']], reasonId: reasonId(cfg, '과제 완료'), teacher: '매니저샘' });
  assert.equal(r.status, 200); assert.equal(r.body.count, 2);
  assert.equal((await bal('02')).balance, 30);
  // 선생님 이름은 목록에 있어야 한다
  r = await teacher.call('POST', '/api/points', { kind: 'merit', studentIds: [sid['02']], reasonId: reasonId(cfg, '과제 완료'), teacher: '모르는샘' });
  assert.equal(r.status, 400);
  // 직접 입력 +250 → 오늘 280, 다음 +30이면 310 → 막힘
  r = await teacher.call('POST', '/api/points', { kind: 'merit', studentIds: [sid['02']], reason: '발표 잘함', amount: 250, teacher: '원장샘' });
  assert.equal(r.status, 200);
  r = await teacher.call('POST', '/api/points', { kind: 'merit', studentIds: [sid['02'], sid['03']], reasonId: reasonId(cfg, '과제 완료'), teacher: '원장샘' });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /나\(오늘 280점\)/);
  assert.equal((await bal('03')).balance, 30, '한 명이라도 넘으면 아무에게도 주지 않는다');
  // 한도 제외 버튼은 통과
  r = await teacher.call('POST', '/api/points', { kind: 'merit', studentIds: [sid['02']], reasonId: reasonId(cfg, '시험 성적 향상'), teacher: '원장샘' });
  assert.equal(r.status, 200);
  assert.deepEqual({ b: (await bal('02')).balance, m: (await bal('02')).merit }, { b: 580, m: 580 });
  // 벌점: 0 아래로 내려갈 수 있다
  r = await teacher.call('POST', '/api/points', { kind: 'demerit', studentIds: [sid['04']], reasonId: reasonId(cfg, '지각'), teacher: '원장샘' });
  assert.equal(r.status, 200);
  assert.deepEqual({ b: (await bal('04')).balance, m: (await bal('04')).merit }, { b: -10, m: 0 });
  r = await teacher.call('POST', '/api/points', { kind: 'merit', studentIds: [sid['04']], reason: '', amount: 10, teacher: '원장샘' });
  assert.equal(r.status, 400);
});

test('하루 한도 방식: 선생님 1명당', async () => {
  const cfg = (await teacher.call('GET', '/api/state')).body.points.config;
  let r = await admin.call('PUT', '/api/points/config', { ...cfg, limit: { mode: 'teacher', perStudent: 300, perTeacher: 100 } });
  assert.equal(r.status, 200);
  r = await teacher.call('POST', '/api/points', { kind: 'merit', studentIds: [sid['03'], sid['04']], reason: '청소', amount: 60, teacher: '삼성영어샘' });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /삼성영어샘/);
  r = await teacher.call('POST', '/api/points', { kind: 'merit', studentIds: [sid['03']], reason: '청소', amount: 60, teacher: '삼성영어샘' });
  assert.equal(r.status, 200);
  assert.equal((await teacher.call('PUT', '/api/points/config', cfg)).status, 401, '설정은 원장님만');
  await admin.call('PUT', '/api/points/config', cfg);
});

test('매점: 잔액이 모자라면 막고, 누적 상점은 줄지 않는다', async () => {
  const cfg = (await teacher.call('GET', '/api/state')).body.points.config;
  const item = (n) => cfg.items.find((i) => i.name === n).id;
  let r = await teacher.call('POST', '/api/points/spend', { studentId: sid['04'], itemId: item('과자'), teacher: '원장샘' });
  assert.equal(r.status, 409);
  r = await teacher.call('POST', '/api/points/spend', { studentId: sid['02'], itemId: item('노트'), teacher: '원장샘' });
  assert.equal(r.status, 200);
  assert.equal(r.body.balance, 80);
  assert.deepEqual({ b: (await bal('02')).balance, m: (await bal('02')).merit }, { b: 80, m: 580 });
  r = await teacher.call('POST', '/api/points/spend', { studentId: sid['02'], itemId: item('과자'), teacher: '원장샘' });
  assert.equal(r.status, 409);
});

test('취소: 당일은 선생님, 지난 날짜는 원장님', async () => {
  let h = (await bal('02')).history;
  const spendRec = h.find((x) => x.kind === 'spend');
  let r = await teacher.call('POST', '/api/points/' + spendRec.id + '/cancel', { teacher: '원장샘' });
  assert.equal(r.status, 200);
  assert.equal((await bal('02')).balance, 580);
  r = await teacher.call('POST', '/api/points/' + spendRec.id + '/cancel', { teacher: '원장샘' });
  assert.equal(r.status, 409);
  setNowForTest('2026-12-09T10:00:00');
  const old = h.find((x) => x.reason === '발표 잘함');
  r = await teacher.call('POST', '/api/points/' + old.id + '/cancel', { teacher: '원장샘' });
  assert.equal(r.status, 401);
  r = await admin.call('POST', '/api/points/' + old.id + '/cancel', {});
  assert.equal(r.status, 200);
  h = (await bal('02')).history;
  assert.equal(h.find((x) => x.id === old.id).canceledBy, '원장님');
  // 기록·CSV (원장님)
  r = await admin.call('GET', '/api/points/log?from=2026-12-01&to=2026-12-31');
  assert.ok(r.body.rows.length >= 8);
  r = await admin.call('GET', '/api/points.csv?from=2026-12-01&to=2026-12-31');
  assert.match(r.body, /발표 잘함/);
  assert.equal((await teacher.call('GET', '/api/points/log?from=2026-12-01&to=2026-12-31')).status, 401);
});

test('출석 향상·유지 보너스: 월요일에 주별로 한 번만', async () => {
  // 시작일을 앞당겨 둔다 (실제로는 설치한 날부터)
  const c = kvGet(db, 'pointConfig'); c.bonusFrom = '2026-11-01'; kvSet(db, 'pointConfig', c);
  db.exec('DELETE FROM attendance');
  const add = (no, dates) => { for (const d of dates) db.prepare("INSERT INTO attendance VALUES (?, ?, '15:00', '17:00')").run(d, sid[no]); };
  const prior = ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'];
  const last = ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11'];
  add('01', [prior[0], prior[2], prior[5], prior[7]]); add('01', last.slice(0, 3));   // 주 2회 → 3회: +50 +20
  add('02', prior); add('02', last);                                                   // 매일 유지: +20
  add('03', prior.slice(0, 6)); add('03', last.slice(0, 2));                          // 줄어듦: 없음
  add('04', last);                                                                     // 그 전 2주 0일: 없음
  const before = {}; for (const no of ['01', '02', '03', '04']) before[no] = (await bal(no)).balance;

  setNowForTest('2026-12-14T09:00:00');   // 월요일
  const r = app.points.weeklyBonus();
  assert.equal(r.week, '2026-12-07');
  const got = {}; for (const no of ['01', '02', '03', '04']) got[no] = (await bal(no)).balance - before[no];
  assert.deepEqual(got, { '01': 70, '02': 20, '03': 0, '04': 0 });
  assert.equal(app.points.weeklyBonus(), null, '같은 주에 두 번 주지 않는다');
  const h = (await bal('01')).history.filter((x) => x.bonusWeek === '2026-12-07');
  assert.deepEqual(h.map((x) => [x.source, x.amount, x.teacher]).sort(), [['improve', 50, '자동'], ['keep', 20, '자동']]);
});

test('휴원일은 운영일에서 빠진다 (전체 휴원 주는 지급 없음)', async () => {
  setNowForTest('2026-12-21T09:00:00');
  const days = ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18'];
  await admin.call('POST', '/api/holidays', { dates: days });
  const b = (await bal('02')).balance;
  const r = app.points.weeklyBonus();
  assert.deepEqual(r, { week: '2026-12-14', given: 0 });
  assert.equal((await bal('02')).balance, b);
});

test('백업: 포인트가 함께 나가고 들어온다. 포인트 없는 백업은 지금 기록을 살린다', async () => {
  let r = await admin.call('GET', '/api/backup');
  const bk = r.body;
  assert.ok(bk.points.length > 10);
  assert.ok(bk.pointConfig.items.length);
  const total = bk.points.length;
  const b02 = (await bal('02')).balance;
  r = await admin.call('POST', '/api/import', bk);
  assert.equal(r.status, 200);
  assert.equal(r.body.points, total);
  assert.equal((await bal('02')).balance, b02);
  // 데스크톱판 백업 (포인트 없음)
  const desk = { students: bk.students, attendance: bk.attendance, holidays: [], settings: bk.settings };
  r = await admin.call('POST', '/api/import', desk);
  assert.equal(r.body.points, total);
  assert.equal((await bal('02')).balance, b02);
  // 원생 삭제 → 포인트도 삭제
  await admin.call('DELETE', '/api/students/' + sid['02']);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM points WHERE student_id = ?').get(sid['02']).c, 0);
});
