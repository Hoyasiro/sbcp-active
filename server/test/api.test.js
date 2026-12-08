'use strict';
process.env.TZ = 'Asia/Seoul';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');

const STATIC = path.join(__dirname, '..', '..');

// 시계를 마음대로 움직일 수 있는 서버를 띄운다
async function start(opts = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbcp-test-'));
  const clock = { t: new Date('2026-12-07T15:00:00+09:00').getTime() };
  const app = createApp({ dataDir, staticDir: STATIC, now: () => new Date(clock.t), ...opts });
  const server = http.createServer(app.handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const close = () => new Promise((r) => server.close(() => { app.close(); fs.rmSync(dataDir, { recursive: true, force: true }); r(); }));
  return { app, base, clock, dataDir, close };
}

// 기기 하나(쿠키 보관함)
function device(base) {
  const jar = {};
  async function call(method, url, body, { csrf = true } = {}) {
    const headers = { Cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ') };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (csrf && method !== 'GET') headers['X-SBCP'] = '1';
    const res = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const c of res.headers.getSetCookie()) {
      const [kv, ...attrs] = c.split(';');
      const [k, v] = kv.split('=');
      if (attrs.some((a) => a.trim() === 'Max-Age=0')) delete jar[k.trim()];
      else jar[k.trim()] = v;
    }
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 화면 파일 */ }
    return { status: res.status, body: json, text };
  }
  return { call, jar };
}

const BACKUP = {
  students: [
    { id: 1700000000001, no: '01', name: '김민준', level: 'Lv.5' },
    { id: 1700000000002, no: '02', name: '이서연', level: 'Lv.5' },
  ],
  attendance: {
    '2026-12-01': { 1700000000001: { inTime: '15:00', outTime: '17:30' } },
    '2026-12-02': { 1700000000001: { inTime: '15:05', outTime: null }, 1700000000002: { inTime: '15:10', outTime: '17:00' } },
  },
  stats: { 1700000000001: { currentStreak: 2 } },
  holidays: ['2026-12-25'],
  settings: { academyName: '삼성영어 셀레나', phone: '' },
  weekly: { reports: {}, tries: {} },
  lucky: {},
  backupAt: '2026-12-07 14:00',
  appVersion: 'Acad-atd-03_2.0 (Desktop)',
};

async function setupWithData(s) {
  const owner = device(s.base);
  assert.equal((await owner.call('POST', '/api/setup', { teacher: 'tttt', owner: 'oooo' })).status, 200);
  assert.equal((await owner.call('POST', '/api/import', { backup: BACKUP })).status, 200);
  return owner;
}

test('처음 실행: 비밀번호를 정하기 전에는 관리 기능이 막힌다', async () => {
  const s = await start();
  try {
    const d = device(s.base);
    const st = await d.call('GET', '/api/status');
    assert.equal(st.body.needsSetup, true);
    assert.equal((await d.call('POST', '/api/import', { backup: BACKUP })).status, 409);
    // 두 비밀번호가 같으면 안 된다
    assert.equal((await d.call('POST', '/api/setup', { teacher: 'same', owner: 'same' })).status, 400);
    assert.equal((await d.call('POST', '/api/setup', { teacher: 'abc', owner: 'abcd' })).status, 400);
    assert.equal((await d.call('POST', '/api/setup', { teacher: 'tttt', owner: 'oooo' })).status, 200);
    // 정한 사람은 원장님으로 들어가 있다
    assert.equal((await d.call('GET', '/api/status')).body.role, 'owner');
    // 두 번째 설정은 거절
    assert.equal((await device(s.base).call('POST', '/api/setup', { teacher: 'x1234', owner: 'y1234' })).status, 409);
  } finally { await s.close(); }
});

test('백업 파일 불러오기: 지금 프로그램의 JSON을 그대로 넣는다', async () => {
  const s = await start();
  try {
    const owner = await setupWithData(s);
    const st = (await owner.call('GET', '/api/state')).body;
    assert.equal(st.students.length, 2);
    assert.deepEqual(st.attendance['2026-12-02']['1700000000002'], { inTime: '15:10', outTime: '17:00' });
    assert.deepEqual(st.holidays, ['2026-12-25']);
    assert.equal(st.settings.academyName, '삼성영어 셀레나');
    assert.equal(st.stats, undefined, '통계는 저장하지 않는다');
    // 불러오기 직전 백업이 남는다
    const list = (await owner.call('GET', '/api/backups')).body.list;
    assert.ok(list.some((b) => b.name.startsWith('before-import-')));
    // 잘못된 파일은 거절
    const bad = await owner.call('POST', '/api/import', { backup: { students: [{ id: 1 }], attendance: {} } });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /손상/);
  } finally { await s.close(); }
});

test('등·하원: 비밀번호 없이 번호로 체크, 시각은 서버 시계', async () => {
  const s = await start();
  try {
    await setupWithData(s);
    const desk = device(s.base);
    let r = (await desk.call('POST', '/api/attend', { no: '1' })).body;
    assert.equal(r.kind, 'in');
    assert.equal(r.date, '2026-12-07');
    assert.deepEqual(r.record, { inTime: '15:00', outTime: null });
    assert.ok(r.undoToken);
    s.clock.t += 2 * 60 * 60 * 1000;
    r = (await desk.call('POST', '/api/attend', { no: '01' })).body;
    assert.equal(r.kind, 'out');
    assert.deepEqual(r.record, { inTime: '15:00', outTime: '17:00' });
    r = (await desk.call('POST', '/api/attend', { no: '01' })).body;
    assert.equal(r.kind, 'done');
    r = (await desk.call('POST', '/api/attend', { no: '77' })).body;
    assert.equal(r.kind, 'unknown');
    // 학생이 보는 상태에는 연락처가 없다
    const st = (await desk.call('GET', '/api/state')).body;
    assert.equal(st.students[0].momPhone, undefined);
    assert.deepEqual(st.attendance['2026-12-07']['1700000000001'], { inTime: '15:00', outTime: '17:00' });
  } finally { await s.close(); }
});

test('학생 본인 취소: 10초 안에만, 한 번만', async () => {
  const s = await start();
  try {
    await setupWithData(s);
    const desk = device(s.base);
    const a = (await desk.call('POST', '/api/attend', { no: '02' })).body;
    assert.equal((await desk.call('POST', '/api/attend/undo', { token: a.undoToken })).status, 200);
    assert.equal((await desk.call('POST', '/api/attend/undo', { token: a.undoToken })).status, 400);
    let st = (await desk.call('GET', '/api/state')).body;
    assert.equal(st.attendance['2026-12-07'], undefined);
    // 다시 등원 → 하원 → 하원만 취소
    await desk.call('POST', '/api/attend', { no: '02' });
    const out = (await desk.call('POST', '/api/attend', { no: '02' })).body;
    assert.equal(out.kind, 'out');
    await desk.call('POST', '/api/attend/undo', { token: out.undoToken });
    st = (await desk.call('GET', '/api/state')).body;
    assert.deepEqual(st.attendance['2026-12-07']['1700000000002'], { inTime: '15:00', outTime: null });
    // 시간이 지나면 취소 불가
    const out2 = (await desk.call('POST', '/api/attend', { no: '02' })).body;
    s.clock.t += 11 * 1000;
    assert.equal((await desk.call('POST', '/api/attend/undo', { token: out2.undoToken })).status, 400);
  } finally { await s.close(); }
});

test('기록 지우기(✕): 선생님은 오늘만, 원장님은 지난 날짜도', async () => {
  const s = await start();
  try {
    await setupWithData(s);
    const desk = device(s.base);
    await desk.call('POST', '/api/attend', { no: '01' });
    assert.equal((await desk.call('POST', '/api/attend/delete', { date: '2026-12-07', sid: 1700000000001 })).status, 401);
    const teacher = device(s.base);
    assert.equal((await teacher.call('POST', '/api/login', { role: 'teacher', password: 'tttt' })).status, 200);
    assert.equal((await teacher.call('POST', '/api/attend/delete', { date: '2026-12-07', sid: 1700000000001 })).status, 200);
    assert.equal((await teacher.call('POST', '/api/attend/delete', { date: '2026-12-01', sid: 1700000000001 })).status, 403);
    const owner = device(s.base);
    await owner.call('POST', '/api/login', { role: 'owner', password: 'oooo' });
    assert.equal((await owner.call('POST', '/api/attend/delete', { date: '2026-12-02', sid: 1700000000002, field: 'outTime' })).status, 200);
    const st = (await owner.call('GET', '/api/state')).body;
    assert.equal(st.attendance['2026-12-07'], undefined);
    assert.deepEqual(st.attendance['2026-12-02']['1700000000002'], { inTime: '15:10', outTime: null });
  } finally { await s.close(); }
});

test('권한: 원생·휴원일·설정은 원장님만, 지난주 리포트는 데스크도 저장', async () => {
  const s = await start();
  try {
    await setupWithData(s);
    const anyone = device(s.base);
    const teacher = device(s.base);
    await teacher.call('POST', '/api/login', { role: 'teacher', password: 'tttt' });
    const list = [{ id: 1700000000001, no: '01', name: '김민준', level: 'Lv.6' }];
    assert.equal((await anyone.call('PUT', '/api/collections/students', { data: list })).status, 401);
    assert.equal((await teacher.call('PUT', '/api/collections/students', { data: list })).status, 401);
    assert.equal((await teacher.call('PUT', '/api/collections/settings', { data: { academyName: 'x' } })).status, 401);
    assert.equal((await anyone.call('PUT', '/api/collections/weekly', { data: { reports: { a: 1 }, tries: {} } })).status, 200);
    assert.equal((await anyone.call('PUT', '/api/collections/unknown', { data: {} })).status, 404);
    // 다른 사이트에서 보낸 요청(X-SBCP 머리글 없음)은 거절
    assert.equal((await anyone.call('PUT', '/api/collections/weekly', { data: {} }, { csrf: false })).status, 403);
  } finally { await s.close(); }
});

test('원생 목록 저장: 빠진 학생은 출결도 지우고, 번호 맞바꾸기도 된다', async () => {
  const s = await start();
  try {
    const owner = await setupWithData(s);
    const v0 = (await owner.call('GET', '/api/version')).body.version;
    // 01 ↔ 02 번호 맞바꾸기
    let r = await owner.call('PUT', '/api/collections/students', { data: [
      { id: 1700000000001, no: '02', name: '김민준', level: 'Lv.5' },
      { id: 1700000000002, no: '01', name: '이서연', level: 'Lv.5' },
    ] });
    assert.equal(r.status, 200);
    assert.ok(r.body.version > v0);
    // 이서연 삭제
    r = await owner.call('PUT', '/api/collections/students', { data: [{ id: 1700000000001, no: '02', name: '김민준', level: 'Lv.5' }] });
    assert.equal(r.status, 200);
    const st = (await owner.call('GET', '/api/state')).body;
    assert.deepEqual(st.students.map((x) => x.no), ['02']);
    assert.equal(st.attendance['2026-12-02']['1700000000002'], undefined);
    // 번호 중복은 거절
    r = await owner.call('PUT', '/api/collections/students', { data: [
      { id: 1, no: '03', name: 'a' }, { id: 2, no: '03', name: 'b' },
    ] });
    assert.equal(r.status, 400);
  } finally { await s.close(); }
});

test('접속 유지: 원장님은 5분, 데스크의 선생님은 5분, 폰의 선생님은 오래', async () => {
  const s = await start();
  try {
    await setupWithData(s);
    const phone = device(s.base);
    await phone.call('POST', '/api/login', { role: 'teacher', password: 'tttt' });
    await phone.call('POST', '/api/login', { role: 'owner', password: 'oooo' });
    assert.equal((await phone.call('GET', '/api/status')).body.role, 'owner');
    s.clock.t += 6 * 60 * 1000;
    assert.equal((await phone.call('GET', '/api/status')).body.role, 'teacher', '원장님 접속만 풀린다');
    s.clock.t += 30 * 24 * 60 * 60 * 1000;
    assert.equal((await phone.call('GET', '/api/status')).body.role, 'teacher');

    // 학원 PC를 데스크로 지정
    const pc = device(s.base);
    await pc.call('POST', '/api/login', { role: 'owner', password: 'oooo' });
    assert.equal((await pc.call('POST', '/api/desk', { on: true })).status, 200);
    await pc.call('POST', '/api/logout', {});
    await pc.call('POST', '/api/login', { role: 'teacher', password: 'tttt' });
    const st = (await pc.call('GET', '/api/status')).body;
    assert.equal(st.desk, true);
    assert.equal(st.role, 'teacher');
    s.clock.t += 4 * 60 * 1000;
    assert.equal((await pc.call('GET', '/api/status')).body.role, 'teacher');
    s.clock.t += 6 * 60 * 1000;
    assert.equal((await pc.call('GET', '/api/status')).body.role, 'none');
  } finally { await s.close(); }
});

test('비밀번호 변경: 그 역할의 모든 접속이 풀린다', async () => {
  const s = await start();
  try {
    await setupWithData(s);
    const phone = device(s.base);
    await phone.call('POST', '/api/login', { role: 'teacher', password: 'tttt' });
    const owner = device(s.base);
    await owner.call('POST', '/api/login', { role: 'owner', password: 'oooo' });
    assert.equal((await owner.call('POST', '/api/password', { role: 'teacher', password: 'oooo' })).status, 400, '원장님 비밀번호와 같으면 안 됨');
    assert.equal((await owner.call('POST', '/api/password', { role: 'teacher', password: 'new-t' })).status, 200);
    assert.equal((await phone.call('GET', '/api/status')).body.role, 'none');
    assert.equal((await phone.call('POST', '/api/login', { role: 'teacher', password: 'tttt' })).status, 401);
    assert.equal((await phone.call('POST', '/api/login', { role: 'teacher', password: 'new-t' })).status, 200);
  } finally { await s.close(); }
});

test('비밀번호를 5번 틀리면 1분 동안 막힌다', async () => {
  const s = await start();
  try {
    await setupWithData(s);
    const d = device(s.base);
    for (let i = 0; i < 5; i++) assert.equal((await d.call('POST', '/api/login', { role: 'owner', password: 'nope' })).status, 401);
    const locked = await d.call('POST', '/api/login', { role: 'owner', password: 'oooo' });
    assert.equal(locked.status, 429);
    s.clock.t += 61 * 1000;
    assert.equal((await d.call('POST', '/api/login', { role: 'owner', password: 'oooo' })).status, 200);
  } finally { await s.close(); }
});

test('화면 파일: index.html에 nas.js를 끼워 내주고, 다른 폴더는 내주지 않는다', async () => {
  const s = await start();
  try {
    const d = device(s.base);
    const html = await d.call('GET', '/');
    assert.equal(html.status, 200);
    assert.match(html.text, /<script src="js\/nas\.js"><\/script>\s*<script src="js\/nas-points\.js"><\/script>\s*<script src="js\/nas-teacher\.js"><\/script>\s*<script src="js\/nas-sms\.js"><\/script>\s*<script src="js\/main\.js"><\/script>/);
    assert.equal((await d.call('GET', '/js/main.js')).status, 200);
    assert.equal((await d.call('GET', '/docs/인수인계서.md')).status, 404);
    assert.equal((await d.call('GET', '/server/src/app.js')).status, 404);
    assert.equal((await d.call('GET', '/js/../server/src/app.js')).status, 404);
    assert.equal((await d.call('GET', '/js/%2e%2e%2fserver%2fsrc%2fapp.js')).status, 404);
  } finally { await s.close(); }
});

test('자동 백업: 하루 한 번, 30일 지난 것은 정리', async () => {
  const s = await start();
  try {
    const dir = path.join(s.dataDir, 'backups');
    fs.writeFileSync(path.join(dir, 'sbcp-2026-10-01.db'), 'old');
    fs.writeFileSync(path.join(dir, 'before-import-20261001-000000.db'), 'keep');
    s.app.dailyBackup();
    s.app.dailyBackup();
    const files = fs.readdirSync(dir).sort();
    assert.deepEqual(files, ['before-import-20261001-000000.db', 'sbcp-2026-12-07.db']);
  } finally { await s.close(); }
});

test('데이터 버전: 바뀔 때마다 올라가 다른 기기가 새로 받을 수 있다', async () => {
  const s = await start();
  try {
    await setupWithData(s);
    const d = device(s.base);
    const v1 = (await d.call('GET', '/api/version')).body.version;
    await d.call('POST', '/api/attend', { no: '01' });
    const v2 = (await d.call('GET', '/api/version')).body.version;
    assert.ok(v2 > v1);
    await d.call('POST', '/api/attend', { no: '99' });
    assert.equal((await d.call('GET', '/api/version')).body.version, v2, '없는 번호는 버전을 올리지 않는다');
  } finally { await s.close(); }
});

test('학부모 연락처: 원장님이 저장, 선생님은 보고, 학생 화면에는 없고, 연락처 없이 저장해도 지켜진다', async () => {
  const s = await start();
  try {
    const owner = await setupWithData(s);
    const base = (await owner.call('GET', '/api/state')).body.students;
    const withC = base.map((x) => (x.no === '01' ? { ...x, momPhone: '010-1234-5678', momSms: true, dadPhone: '', dadSms: false } : x));
    assert.equal((await owner.call('PUT', '/api/collections/students', { data: withC })).status, 200);
    // 잘못된 번호는 거절
    const bad = withC.map((x) => (x.no === '01' ? { ...x, dadPhone: '12345' } : x));
    assert.equal((await owner.call('PUT', '/api/collections/students', { data: bad })).status, 400);
    const teacher = device(s.base);
    await teacher.call('POST', '/api/login', { role: 'teacher', password: 'tttt' });
    let st = (await teacher.call('GET', '/api/state')).body.students.find((x) => x.no === '01');
    assert.equal(st.momPhone, '01012345678');
    assert.equal(st.momSms, true);
    assert.equal(st.dadSms, false);
    const desk = device(s.base);
    assert.equal((await desk.call('GET', '/api/state')).body.students[0].momPhone, undefined);
    // 연락처 칸 없이(예: 이름만 고친 목록) 저장해도 연락처는 그대로
    const plain = base.map((x) => ({ id: x.id, no: x.no, name: x.name + '', level: 'Lv.9' }));
    await owner.call('PUT', '/api/collections/students', { data: plain });
    st = (await teacher.call('GET', '/api/state')).body.students.find((x) => x.no === '01');
    assert.equal(st.momPhone, '01012345678');
    assert.equal(st.level, 'Lv.9');
  } finally { await s.close(); }
});

test('비밀번호를 잊었을 때: 데이터 폴더에 RESET_PASSWORDS 파일 → 다시 시작하면 처음 설정, 데이터는 그대로', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbcp-reset-'));
  try {
    let app = createApp({ dataDir, staticDir: STATIC });
    app.auth.setup('tttt', 'oooo');
    app.store.importBackup(BACKUP);
    app.close();
    fs.writeFileSync(path.join(dataDir, 'RESET_PASSWORDS'), '');
    app = createApp({ dataDir, staticDir: STATIC });
    assert.equal(app.auth.needsSetup(), true);
    assert.equal(app.store.students().length, 2, '출결 데이터는 남는다');
    assert.equal(fs.existsSync(path.join(dataDir, 'RESET_PASSWORDS')), false, '한 번만 처리');
    app.auth.setup('new-t', 'new-o');
    app.close();
    app = createApp({ dataDir, staticDir: STATIC });
    assert.equal(app.auth.needsSetup(), false, '다시 시작해도 또 지우지 않는다');
    app.close();
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('NAS 백업 파일: 학부모 연락처까지 담고, 다시 불러오면 그대로 돌아온다', async () => {
  const s = await start();
  try {
    const owner = await setupWithData(s);
    const st = (await owner.call('GET', '/api/state')).body.students;
    await owner.call('PUT', '/api/collections/students', { data: st.map((x) => (x.no === '02' ? { ...x, momPhone: '01022223333', momSms: true, dadPhone: '01044445555', dadSms: false } : x)) });
    const bk = (await owner.call('GET', '/api/backup')).body;
    const b02 = bk.students.find((x) => x.no === '02');
    assert.equal(b02.momPhone, '01022223333');
    assert.equal(b02.dadSms, false);
    await owner.call('POST', '/api/import', { backup: { ...BACKUP } });   // 연락처 없는 학원 PC 백업
    assert.equal((await owner.call('GET', '/api/state')).body.students.find((x) => x.no === '02').momPhone, '');
    await owner.call('POST', '/api/import', { backup: bk });              // NAS 백업으로 복구
    const back = (await owner.call('GET', '/api/state')).body.students.find((x) => x.no === '02');
    assert.equal(back.momPhone, '01022223333');
    assert.equal(back.momSms, true);
    assert.equal(back.dadPhone, '01044445555');
  } finally { await s.close(); }
});
