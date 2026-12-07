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
const A = 21; const B = 22;

// 원장님 폰의 문자 발송 앱(SMS Gateway for Android, 로컬 서버 모드)을 흉내 낸다
async function fakePhone({ user = 'sms', pass = 'pw1234' } = {}) {
  const phone = { messages: [], up: true, states: {}, user, pass };
  const server = http.createServer((req, res) => {
    const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (!phone.up) { req.socket.destroy(); return; }
    if (req.url === '/health') return send(200, { status: 'pass', version: '1.79.4', releaseId: 1 });
    const auth = Buffer.from(String(req.headers.authorization || '').replace(/^Basic /, ''), 'base64').toString();
    if (auth !== `${phone.user}:${phone.pass}`) return send(401, { message: 'Unauthorized' });
    if (req.method === 'GET' && req.url.startsWith('/messages?')) return send(200, []);
    const m = /^\/messages\/(.+)$/.exec(req.url);
    if (req.method === 'GET' && m) return send(200, { id: m[1], state: phone.states[m[1]] || 'Sent', recipients: [{ phoneNumber: 'x', state: phone.states[m[1]] || 'Sent', error: phone.states[m[1]] === 'Failed' ? 'RESULT_ERROR_GENERIC_FAILURE' : undefined }] });
    if (req.method === 'POST' && req.url === '/messages') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const msg = JSON.parse(body);
        const id = `m${phone.messages.length + 1}`;
        phone.messages.push({ id, ...msg });
        send(202, { id, state: 'Pending', recipients: msg.phoneNumbers.map((p) => ({ phoneNumber: p, state: 'Pending' })) });
      });
      return;
    }
    send(404, { message: 'not found' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  phone.port = server.address().port;
  phone.close = () => new Promise((r) => { server.closeAllConnections(); server.close(r); });
  return phone;
}

async function start() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbcp-sms-'));
  const clock = { t: new Date('2026-12-04T15:00:00+09:00').getTime() };   // 금요일
  const app = createApp({ dataDir, staticDir: STATIC, now: () => new Date(clock.t) });
  const server = http.createServer(app.handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const close = () => new Promise((r) => server.close(() => { app.close(); fs.rmSync(dataDir, { recursive: true, force: true }); r(); }));
  const advance = async (ms) => { clock.t += ms; await app.smsTick(); };
  return { app, base, clock, close, advance };
}

function device(base) {
  const jar = {};
  return async function call(method, url, body) {
    const headers = { Cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ') };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (method !== 'GET') headers['X-SBCP'] = '1';
    const res = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const [k, v] = kv.split('='); jar[k.trim()] = v; }
    return { status: res.status, body: await res.json() };
  };
}

async function ready(s, phone, { enabled = true } = {}) {
  const owner = device(s.base);
  await owner('POST', '/api/setup', { teacher: 'tttt', owner: 'oooo' });
  const cfg = (await owner('GET', '/api/points')).body.config;   // 보너스는 꺼서 문자 내용을 단순하게
  await owner('PUT', '/api/points/config', { ...cfg, settings: { ...cfg.settings, improveOn: false, keepOn: false } });
  await owner('POST', '/api/import', { backup: { students: [
    { id: A, no: '01', name: '김민준' }, { id: B, no: '02', name: '이서연' },
  ], attendance: {}, settings: { academyName: '삼성영어 셀레나' } } });
  const st = (await owner('GET', '/api/state')).body.students;
  await owner('PUT', '/api/collections/students', { data: st.map((x) => (x.id === A
    ? { ...x, momPhone: '01012345678', momSms: true, dadPhone: '01098765432', dadSms: false }
    : { ...x, momPhone: '01055556666', momSms: true, dadPhone: '01077778888', dadSms: true })) });
  if (phone) {
    const r = await owner('PUT', '/api/sms/config', { enabled, address: `127.0.0.1:${phone.port}`, username: phone.user, password: phone.pass });
    assert.equal(r.status, 200);
  }
  const teacher = device(s.base);
  await teacher('POST', '/api/login', { role: 'teacher', password: 'tttt' });
  return { owner, teacher, desk: device(s.base) };
}

test('등원 문자: 취소 시간이 지난 뒤 "문자 받기" 번호로만, 포인트 현황을 붙여 보낸다', async () => {
  const s = await start(); const phone = await fakePhone();
  try {
    const { desk } = await ready(s, phone);
    await desk('POST', '/api/attend', { no: '01' });
    await s.advance(5000);
    assert.equal(phone.messages.length, 0, '취소할 수 있는 동안은 보내지 않는다');
    await s.advance(8000);
    assert.equal(phone.messages.length, 1, '엄마만 (아빠는 문자 받기 꺼짐)');
    const m = phone.messages[0];
    assert.deepEqual(m.phoneNumbers, ['+821012345678']);
    assert.equal(m.textMessage.text, '[삼성영어 셀레나] 김민준 학생이 12월 4일 15:00에 등원했습니다.\n포인트 10점 (출석 +10)');
    // 엄마·아빠 둘 다 받는 학생은 두 건
    await desk('POST', '/api/attend', { no: '02' });
    await s.advance(13000);
    assert.deepEqual(phone.messages.slice(1).map((x) => x.phoneNumbers[0]), ['+821055556666', '+821077778888']);
  } finally { await s.close(); await phone.close(); }
});

test('학생 본인이 바로 취소하면 문자는 나가지 않는다 (등원·하원 각각)', async () => {
  const s = await start(); const phone = await fakePhone();
  try {
    const { desk, teacher } = await ready(s, phone);
    const a = (await desk('POST', '/api/attend', { no: '01' })).body;
    await s.advance(3000);
    await desk('POST', '/api/attend/undo', { token: a.undoToken });
    await s.advance(20000);
    assert.equal(phone.messages.length, 0);
    // 등원은 확정, 하원만 취소
    await desk('POST', '/api/attend', { no: '01' });
    await s.advance(13000);
    const out = (await desk('POST', '/api/attend', { no: '01' })).body;
    await desk('POST', '/api/attend/undo', { token: out.undoToken });
    await s.advance(13000);
    assert.equal(phone.messages.length, 1);
    assert.match(phone.messages[0].textMessage.text, /등원했습니다/);
    // 선생님이 확정 전에 기록을 지워도 나가지 않는다. 이미 나간 문자는 정정하지 않는다.
    await desk('POST', '/api/attend', { no: '01' });   // 하원
    await teacher('POST', '/api/attend/delete', { date: '2026-12-04', sid: A, field: 'outTime' });
    await s.advance(13000);
    assert.equal(phone.messages.length, 1);
  } finally { await s.close(); await phone.close(); }
});

test('하원 문자: 오늘 직접 받은 상점·벌점과 이유, 현재 포인트 (매점·출석 상점은 적지 않음)', async () => {
  const s = await start(); const phone = await fakePhone();
  try {
    const { desk, teacher } = await ready(s, phone);
    await desk('POST', '/api/attend', { no: '01' });
    await s.advance(13000);
    const c = (await teacher('GET', '/api/points')).body.config;
    const id = (n) => c.presets.find((p) => p.name === n).id;
    for (const n of ['과제 완료', '단어시험 통과', '수업 태도 우수', '과제 완료', '과제 완료']) {
      await teacher('POST', '/api/points/give', { studentIds: [A], presetId: id(n), teacher: '원장샘' });
    }
    await teacher('POST', '/api/points/give', { studentIds: [A], presetId: id('숙제 미제출'), teacher: '원장샘' });
    await teacher('POST', '/api/points/redeem', { studentId: A, itemId: c.items.find((i) => i.name === '과자 1봉지').id, teacher: '원장샘' });
    s.clock.t += 2 * 60 * 60 * 1000;
    await desk('POST', '/api/attend', { no: '01' });
    await s.advance(13000);
    assert.equal(phone.messages[1].textMessage.text, [
      '[삼성영어 셀레나] 김민준 학생이 12월 4일 17:00에 하원했습니다.',
      '오늘 상점 +140 (과제 완료, 단어시험 통과, 수업 태도 우수)',
      '오늘 벌점 -30 (숙제 미제출)',
      '포인트 20점',   // 출석 10 + 140 - 30 - 과자 100
    ].join('\n'));
  } finally { await s.close(); await phone.close(); }
});

test('폰이 와이파이에 없으면 쌓아 두었다가 돌아오면 순서대로 보낸다', async () => {
  const s = await start(); const phone = await fakePhone();
  try {
    const { desk, owner } = await ready(s, phone);
    phone.up = false;
    await desk('POST', '/api/attend', { no: '01' });
    await desk('POST', '/api/attend', { no: '02' });
    await s.advance(13000);
    let sum = (await owner('GET', '/api/sms')).body;
    assert.equal(sum.waiting, 3);
    assert.match(sum.lastError, /연결하지 못했습니다/);
    phone.up = true;
    await s.advance(20 * 1000);
    await s.advance(40 * 1000);
    assert.equal(phone.messages.length, 3);
    assert.match(phone.messages[0].textMessage.text, /김민준/);
    sum = (await owner('GET', '/api/sms')).body;
    assert.equal(sum.waiting, 0);
    assert.equal(sum.sentToday, 3);
  } finally { await s.close(); await phone.close(); }
});

test('폰 주소가 바뀌면 와이파이 안에서 다시 찾는다', async () => {
  const s = await start(); const phone = await fakePhone();
  try {
    const { owner, desk } = await ready(s, phone);
    // 주소가 바뀐 상황: 저장된 주소는 틀리고, 포트는 그대로
    await owner('PUT', '/api/sms/config', { enabled: true, address: '127.0.0.1:1', port: phone.port, username: phone.user });
    assert.equal((await owner('POST', '/api/sms/check')).body.ok, false);
    const r = await owner('POST', '/api/sms/discover');
    assert.equal(r.body.ok, true);
    assert.equal(r.body.address, `127.0.0.1:${phone.port}`);
    assert.equal((await owner('POST', '/api/sms/check')).body.ok, true);
    await desk('POST', '/api/attend', { no: '01' });
    await s.advance(13000);
    assert.equal(phone.messages.length, 1);
  } finally { await s.close(); await phone.close(); }
});

test('아이디·비밀번호가 틀리면 실패로 버리지 않고 기다린다', async () => {
  const s = await start(); const phone = await fakePhone();
  try {
    const { owner, desk } = await ready(s, phone);
    await owner('PUT', '/api/sms/config', { enabled: true, address: `127.0.0.1:${phone.port}`, username: phone.user, password: 'wrong' });
    const chk = (await owner('POST', '/api/sms/check')).body;
    assert.equal(chk.ok, false);
    assert.match(chk.error, /아이디·비밀번호/);
    await desk('POST', '/api/attend', { no: '01' });
    await s.advance(13000);
    let sum = (await owner('GET', '/api/sms')).body;
    assert.equal(sum.waiting, 1);
    assert.match(sum.recent[0].error, /아이디·비밀번호/);
    await owner('PUT', '/api/sms/config', { enabled: true, address: `127.0.0.1:${phone.port}`, username: phone.user, password: phone.pass });
    await s.advance(60 * 1000);
    assert.equal(phone.messages.length, 1);
    sum = (await owner('GET', '/api/sms')).body;
    assert.equal(sum.config.hasPassword, true);
    assert.equal(sum.config.password, undefined, '비밀번호는 화면으로 내보내지 않는다');
  } finally { await s.close(); await phone.close(); }
});

test('전달 상태 확인: 전달됨 / 통신사 실패', async () => {
  const s = await start(); const phone = await fakePhone();
  try {
    const { owner, desk } = await ready(s, phone);
    await desk('POST', '/api/attend', { no: '02' });
    await s.advance(13000);
    phone.states.m1 = 'Delivered';
    phone.states.m2 = 'Failed';
    await s.advance(61 * 1000);
    const sum = (await owner('GET', '/api/sms')).body;
    const st = sum.recent.map((r) => r.status).sort();
    assert.deepEqual(st, ['delivered', 'failed']);
    assert.equal(sum.failed24h, 1);
    assert.match(sum.recent.find((r) => r.status === 'failed').error, /통신사/);
    // 학부모 번호는 가려서 보여 준다
    assert.match(sum.recent[0].phone, /^010-\*\*\*\*-\d{4}$/);
    // 실패한 것 다시 보내기
    assert.equal((await owner('POST', '/api/sms/retry')).body.count, 1);
    await s.advance(1000);
    assert.equal(phone.messages.length, 3);
  } finally { await s.close(); await phone.close(); }
});

test('문자 끔 / 연락처 없음 / 원장님만 설정 / 시험 발송', async () => {
  const s = await start(); const phone = await fakePhone();
  try {
    const { owner, teacher, desk } = await ready(s, phone, { enabled: false });
    await desk('POST', '/api/attend', { no: '01' });
    await s.advance(13000);
    assert.equal(phone.messages.length, 0, '꺼져 있으면 대기열에도 넣지 않는다');
    assert.equal((await teacher('GET', '/api/sms')).status, 401);
    assert.equal((await teacher('POST', '/api/sms/test', { phone: '01011112222' })).status, 401);
    await owner('PUT', '/api/sms/config', { enabled: true, address: `127.0.0.1:${phone.port}`, username: phone.user });
    assert.equal((await owner('POST', '/api/sms/test', { phone: '010-1111-2222' })).status, 200);
    await s.advance(100);
    assert.deepEqual(phone.messages[0].phoneNumbers, ['+821011112222']);
    assert.match(phone.messages[0].textMessage.text, /시험 발송/);
    assert.equal((await owner('POST', '/api/sms/test', { phone: '123' })).status, 400);
    // 원생을 지우면 그 학생의 문자 기록도 지운다
    const st = (await owner('GET', '/api/state')).body.students;
    await desk('POST', '/api/attend', { no: '02' });
    await owner('PUT', '/api/collections/students', { data: st.filter((x) => x.id !== B) });
    await s.advance(13000);
    assert.equal(phone.messages.length, 1);
  } finally { await s.close(); await phone.close(); }
});
