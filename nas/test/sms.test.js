// 자동 문자 시험 (설계서 5절, 9-6절) — 원장님 폰 대신 가짜 발송기를 쓴다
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
import { buildBody } from '../server/sms.js';

let server, base, dataDir, app, db;
const outbox = [];
let phoneOnline = true;
async function fakeSend(cfg, to, body) {
  if (!phoneOnline) { const e = new Error('fetch failed'); e.cause = { code: 'ECONNREFUSED' }; throw e; }
  outbox.push({ to, body, user: cfg.username });
}
let clock = new Date('2026-12-14T15:00:00').getTime();   // 월요일
const at = (sec) => { clock += sec * 1000; setNowForTest(new Date(clock)); };

before(async () => {
  setNowForTest(new Date(clock));
  process.env.SBCP_SETUP_CODE = '123456';
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbcp-stest-'));
  db = openDb(path.join(dataDir, 'sbcp.db'));
  const auth = createAuth(db, { log: () => {} });
  app = createApp({ db, auth, dataDir, publicDir: path.join(import.meta.dirname, '..', 'public'), log: () => {}, smsSend: fakeSend, startWorkers: false });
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
      const [kv] = sc.split(';'); const [k, v] = kv.split('=');
      if (v === '' || /Max-Age=0/i.test(sc)) delete jar[k.trim()]; else jar[k.trim()] = v;
    }
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, body: json };
  }
  return { call };
}
let admin, teacher, kiosk;
const sid = {};
const tick = async () => { app.sms.confirmDue(); await app.sms.sendPending(); };

test('문자 내용 모양 (설계서 5-1절 예시)', () => {
  assert.equal(buildBody({ academy: '삼성영어 셀레나', name: '김민준', kind: 'in', date: '2026-12-07', time: '15:02', balance: 1230, attendAdd: 10, bonuses: [] }),
    '[삼성영어 셀레나] 김민준 학생이 12월 7일 15:02에 등원했습니다.\n포인트 1,230점 (출석 +10)');
  assert.equal(buildBody({ academy: '삼성영어 셀레나', name: '김민준', kind: 'out', date: '2026-12-07', time: '17:40', balance: 1280,
    todayMerit: { total: 80, reasons: ['과제 완료', '단어시험 통과', '수업 태도 우수'] }, todayDemerit: { total: -30, reasons: ['숙제 미제출'] } }),
    '[삼성영어 셀레나] 김민준 학생이 12월 7일 17:40에 하원했습니다.\n오늘 상점 +80 (과제 완료, 단어시험 통과, 수업 태도 우수)\n오늘 벌점 −30 (숙제 미제출)\n포인트 1,280점');
  assert.equal(buildBody({ academy: 'A', name: 'B', kind: 'out', date: '2026-12-07', time: '17:40', balance: -20, todayMerit: { total: 0, reasons: [] }, todayDemerit: { total: 0, reasons: [] } }),
    '[A] B 학생이 12월 7일 17:40에 하원했습니다.\n포인트 −20점');
});

test('준비: 설치, 원생, 문자 설정은 원장님만', async () => {
  admin = device(); teacher = device(); kiosk = device();
  await admin.call('POST', '/api/setup', { code: '123456', teacherPassword: 'teach1', adminPassword: 'admin1' });
  await admin.call('POST', '/api/auth/unlock', { role: 'admin', password: 'admin1' });
  await teacher.call('POST', '/api/auth/unlock', { role: 'teacher', password: 'teach1', remember: true });
  await admin.call('PUT', '/api/settings', { academyName: '삼성영어 셀레나' });
  for (const [no, name, momPhone, dadPhone, dadSms] of [
    ['01', '김민준', '010-1111-2222', '010-3333-4444', true],
    ['02', '이서연', '010-5555-6666', '010-7777-8888', false],
    ['03', '박도윤', '', '', true],
  ]) sid[no] = (await admin.call('POST', '/api/students', { no, name, momPhone, dadPhone, dadSms })).body.id;
  assert.equal((await teacher.call('GET', '/api/sms')).status, 401);
  assert.equal((await teacher.call('PUT', '/api/sms/config', { enabled: true })).status, 401);
  let r = await admin.call('PUT', '/api/sms/config', { enabled: true, url: 'not a url', username: 'sms', password: 'pw' });
  assert.equal(r.status, 400);
  r = await admin.call('PUT', '/api/sms/config', { enabled: true, url: 'http://192.168.219.77:8080', username: 'sms', password: 'secret' });
  assert.equal(r.status, 200);
  r = await admin.call('GET', '/api/sms');
  assert.equal(r.body.config.hasPassword, true);
  assert.equal(JSON.stringify(r.body).includes('secret'), false, '비밀번호는 화면에 돌려주지 않는다');
  // 비밀번호 칸을 비워 저장하면 예전 비밀번호 유지
  await admin.call('PUT', '/api/sms/config', { enabled: true, url: 'http://192.168.219.77:8080', username: 'sms', password: '' });
  assert.equal((await admin.call('GET', '/api/sms')).body.config.hasPassword, true);
});

test('등원: 10초 기다렸다가 확정, 문자 받기 체크된 번호로만', async () => {
  await kiosk.call('POST', '/api/attend', { no: '01' });
  await kiosk.call('POST', '/api/attend', { no: '02' });
  await kiosk.call('POST', '/api/attend', { no: '03' });   // 연락처 없음
  await tick();
  assert.equal(outbox.length, 0, '10초 전에는 보내지 않는다');
  at(11); await tick();
  assert.deepEqual(outbox.map((m) => m.to).sort(), ['01011112222', '01033334444', '01055556666']);
  assert.equal(outbox[0].body, '[삼성영어 셀레나] 김민준 학생이 12월 14일 15:00에 등원했습니다.\n포인트 10점 (출석 +10)');
  outbox.length = 0;
});

test('6초 안에 취소하면 문자 없음, 선생님이 10초 안에 지워도 없음', async () => {
  at(60);
  let r = await kiosk.call('POST', '/api/attend', { no: '01' });   // 하원
  await kiosk.call('POST', '/api/attend/undo', { token: r.body.undoToken });
  at(11); await tick();
  assert.equal(outbox.length, 0);
  at(60);
  await kiosk.call('POST', '/api/attend', { no: '02' });            // 하원
  await teacher.call('POST', '/api/attendance/cancel', { sid: sid['02'], field: 'outTime' });
  at(11); await tick();
  assert.equal(outbox.length, 0);
});

test('하원: 오늘 상점·벌점 요약 (출석 상점·매점은 빼고, 같은 이유는 한 번)', async () => {
  const cfg = (await teacher.call('GET', '/api/state')).body.points.config;
  const rid = (n) => cfg.reasons.find((r) => r.name === n).id;
  for (const n of ['과제 완료', '수업 태도 우수', '과제 완료']) {
    await teacher.call('POST', '/api/points', { kind: 'merit', studentIds: [sid['01']], reasonId: rid(n), teacher: '원장샘' });
  }
  await teacher.call('POST', '/api/points', { kind: 'demerit', studentIds: [sid['01']], reasonId: rid('숙제 미제출'), teacher: '원장샘' });
  await teacher.call('POST', '/api/points/spend', { studentId: sid['01'], itemId: cfg.items[0].id, teacher: '원장샘' }).catch(() => {});
  at(60);
  await kiosk.call('POST', '/api/attend', { no: '01' });   // 하원 (16:02)
  at(11); await tick();
  const mom = outbox.find((m) => m.to === '01011112222');
  assert.equal(mom.body, '[삼성영어 셀레나] 김민준 학생이 12월 14일 15:03에 하원했습니다.\n오늘 상점 +80 (과제 완료, 수업 태도 우수)\n오늘 벌점 −30 (숙제 미제출)\n포인트 60점');
  outbox.length = 0;
});

test('원장님 폰이 없으면 쌓아 두고, 돌아오면 보낸다. 12시간 넘으면 보내지 않는다', async () => {
  phoneOnline = false;
  at(60);
  await kiosk.call('POST', '/api/attend', { no: '02' });   // 하원 다시
  at(11); await tick();
  let st = (await admin.call('GET', '/api/sms')).body;
  assert.equal(st.counts.pending, 1);
  assert.match(st.health.lastError, /연결할 수 없습니다/);
  at(10); await tick();
  assert.equal(outbox.length, 0, '기다리는 동안은 다시 보내지 않는다 (30초 간격)');
  phoneOnline = true;
  at(31); await tick();
  assert.equal(outbox.length, 1);
  assert.match(outbox[0].body, /이서연 학생이 12월 14일 15:04에 하원했습니다/);
  outbox.length = 0;
  // 오래된 것은 포기
  phoneOnline = false;
  setNowForTest(new Date('2026-12-15T15:00:00')); clock = new Date('2026-12-15T15:00:00').getTime();
  await kiosk.call('POST', '/api/attend', { no: '03' });
  await kiosk.call('POST', '/api/attend', { no: '01' });
  at(11); await tick();
  at(13 * 3600); phoneOnline = true; await tick();
  assert.equal(outbox.length, 0);
  st = (await admin.call('GET', '/api/sms')).body;
  assert.equal(st.counts.failed, 2);
  // 원장님이 '다시 보내기'를 누르면 보낸다
  await admin.call('POST', '/api/sms/retry');
  await tick();
  assert.equal(outbox.length, 2);
  outbox.length = 0;
});

test('월요일 첫 등원이면 지난주 보너스도 함께 알린다', async () => {
  // 보너스 기록을 직접 넣는다 (계산은 points 시험에서)
  setNowForTest(new Date('2026-12-21T15:00:00')); clock = new Date('2026-12-21T15:00:00').getTime();
  db.prepare(`INSERT INTO points (student_id, date, time, kind, source, reason, amount, teacher, bonus_week) VALUES
    (?, '2026-12-21', '00:00', 'merit', 'improve', '출석 향상 보너스', 50, '자동', '2026-12-14'),
    (?, '2026-12-21', '00:00', 'merit', 'keep', '출석 유지 보너스', 20, '자동', '2026-12-14')`).run(sid['02'], sid['02']);
  await kiosk.call('POST', '/api/attend', { no: '02' });
  at(11); await tick();
  assert.equal(outbox[0].body, '[삼성영어 셀레나] 이서연 학생이 12월 21일 15:00에 등원했습니다.\n포인트 90점 (출석 +10, 출석 향상 보너스 +50, 출석 유지 보너스 +20)');
  outbox.length = 0;
  // 화요일 등원에는 보너스를 다시 적지 않는다
  setNowForTest(new Date('2026-12-22T15:00:00')); clock = new Date('2026-12-22T15:00:00').getTime();
  await kiosk.call('POST', '/api/attend', { no: '02' });
  at(11); await tick();
  assert.equal(outbox[0].body, '[삼성영어 셀레나] 이서연 학생이 12월 22일 15:00에 등원했습니다.\n포인트 100점 (출석 +10)');
  outbox.length = 0;
});

test('문자 끄기: 체크해도 문자가 생기지 않는다. 시험 발송은 원장님만', async () => {
  await admin.call('PUT', '/api/sms/config', { enabled: false, url: 'http://192.168.219.77:8080', username: 'sms', password: '' });
  await kiosk.call('POST', '/api/attend', { no: '02' });
  at(11); await tick();
  assert.equal(outbox.length, 0);
  let r = await admin.call('POST', '/api/sms/test', { to: '010-9999-0000' });
  assert.equal(r.status, 200);
  assert.equal(outbox[0].to, '01099990000');
  assert.match(outbox[0].body, /자동 문자 시험/);
  assert.equal((await teacher.call('POST', '/api/sms/test', { to: '010-9999-0000' })).status, 401);
});
