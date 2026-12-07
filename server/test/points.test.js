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
const A = 1700000000001; // 김민준
const B = 1700000000002; // 이서연
const C = 1700000000003; // 박지훈 (신규)

async function start(isoNow) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbcp-pt-'));
  const clock = { t: new Date(isoNow).getTime() };
  const app = createApp({ dataDir, staticDir: STATIC, now: () => new Date(clock.t) });
  const server = http.createServer(app.handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const close = () => new Promise((r) => server.close(() => { app.close(); fs.rmSync(dataDir, { recursive: true, force: true }); r(); }));
  return { app, base, clock, close };
}

function device(base) {
  const jar = {};
  return async function call(method, url, body) {
    const headers = { Cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ') };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (method !== 'GET') headers['X-SBCP'] = '1';
    const res = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const c of res.headers.getSetCookie()) {
      const [kv, ...attrs] = c.split(';');
      const [k, v] = kv.split('=');
      if (attrs.some((a) => a.trim() === 'Max-Age=0')) delete jar[k.trim()]; else jar[k.trim()] = v;
    }
    return { status: res.status, body: await res.json() };
  };
}

// 2026-11-16(월) ~ 12-04(금) 3주 출결. 12-07(월)에 지난주(11-30 주) 보너스를 계산한다.
function backup() {
  const att = {};
  const put = (d, sid) => { (att[d] ||= {})[sid] = { inTime: '15:00', outTime: '17:00' }; };
  // 그 전 2주(11-16 ~ 11-27): A는 주 2회씩, B는 매일
  for (const d of ['2026-11-16', '2026-11-18', '2026-11-23', '2026-11-25']) put(d, A);
  for (const w of ['2026-11-1', '2026-11-2']) for (const day of (w.endsWith('1') ? [16, 17, 18, 19, 20] : [23, 24, 25, 26, 27])) put(`2026-11-${day}`, B);
  // 지난주(11-30 ~ 12-04): A는 3회 (주 2회 → 3회), B는 매일 유지
  for (const d of ['2026-11-30', '2026-12-01', '2026-12-02']) put(d, A);
  for (const d of ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04']) put(d, B);
  put('2026-12-02', C);
  return {
    students: [
      { id: A, no: '01', name: '김민준', level: '' },
      { id: B, no: '02', name: '이서연', level: '' },
      { id: C, no: '03', name: '박지훈', level: '' },
    ],
    attendance: att, holidays: [], settings: { academyName: '삼성영어 셀레나' },
  };
}

// bonus: false면 출석 향상·유지 보너스를 꺼서 다른 규칙만 본다 (보너스는 따로 시험)
async function ready(s, { bonus = false } = {}) {
  const owner = device(s.base);
  await owner('POST', '/api/setup', { teacher: 'tttt', owner: 'oooo' });
  if (!bonus) {
    const cfg = (await owner('GET', '/api/points')).body.config;
    await owner('PUT', '/api/points/config', { ...cfg, settings: { ...cfg.settings, improveOn: false, keepOn: false } });
  }
  assert.equal((await owner('POST', '/api/import', { backup: backup() })).status, 200);
  const teacher = device(s.base);
  await teacher('POST', '/api/login', { role: 'teacher', password: 'tttt' });
  return { owner, teacher, desk: device(s.base) };
}

const bal = async (call) => (await call('GET', '/api/points')).body.balances;

test('처음 값: 이유 버튼·매점·선생님 이름·설정이 설계서 9-3대로 들어가 있다', async () => {
  const s = await start('2026-12-04T15:00:00+09:00');
  try {
    const { teacher } = await ready(s);
    const c = (await teacher('GET', '/api/points')).body.config;
    assert.deepEqual(c.teachers, ['원장샘', '매니저샘', '내신영어샘', '삼성영어샘']);
    assert.equal(c.items.find((i) => i.name === '과자 1봉지').price, 100);
    assert.equal(c.items.find((i) => i.name === '치킨 한 마리').price, 20000);
    assert.equal(c.presets.find((p) => p.name === '과제 완료').amount, 30);
    assert.equal(c.presets.find((p) => p.name === '시험 성적 향상').exempt, true);
    assert.equal(c.settings.attendPoints, 10);
    assert.equal(c.settings.limitValue, 300);
    // 학생(비밀번호 없음)은 포인트 목록을 볼 수 없다
    assert.equal((await device(s.base)('GET', '/api/points')).status, 401);
  } finally { await s.close(); }
});

test('등원하면 +10, 하루 한 번만, 등원을 취소하면 출석 상점도 취소', async () => {
  const s = await start('2026-12-04T15:00:00+09:00');   // 금요일 (보너스 없음)
  try {
    const { teacher, desk } = await ready(s);
    let r = (await desk('POST', '/api/attend', { no: '01' })).body;
    assert.deepEqual(r.points, { balance: 10, added: [{ reason: '출석', amount: 10 }] });
    // 학생 본인 취소 → 출석 상점도 취소
    await desk('POST', '/api/attend/undo', { token: r.undoToken });
    assert.equal((await bal(teacher))[A], undefined);
    // 다시 등원 → 다시 +10 (취소된 것은 세지 않는다)
    r = (await desk('POST', '/api/attend', { no: '01' })).body;
    assert.equal(r.points.balance, 10);
    // 하원은 더 주지 않는다
    r = (await desk('POST', '/api/attend', { no: '01' })).body;
    assert.equal(r.kind, 'out');
    assert.equal(r.points.balance, 10);
    // 선생님이 하원만 지우고 다시 하원해도 출석 상점은 한 번
    await teacher('POST', '/api/attend/delete', { date: '2026-12-04', sid: A, field: 'outTime' });
    await desk('POST', '/api/attend', { no: '01' });
    assert.equal((await bal(teacher))[A].balance, 10);
    // 등원 자체를 지우면 출석 상점 취소
    await teacher('POST', '/api/attend/delete', { date: '2026-12-04', sid: A, field: 'all' });
    assert.equal((await bal(teacher))[A], undefined, '취소된 기록만 남으면 잔액 없음');
  } finally { await s.close(); }
});

test('상점·벌점: 버튼·직접 입력, 여러 학생 한 번에, 마이너스 잔액 허용', async () => {
  const s = await start('2026-12-04T15:00:00+09:00');
  try {
    const { teacher } = await ready(s);
    const c = (await teacher('GET', '/api/points')).body.config;
    const hw = c.presets.find((p) => p.name === '과제 완료');
    const late = c.presets.find((p) => p.name === '무단 결석');
    let r = await teacher('POST', '/api/points/give', { studentIds: [A, B], presetId: hw.id, teacher: '매니저샘' });
    assert.equal(r.status, 200);
    assert.equal(r.body.count, 2);
    r = await teacher('POST', '/api/points/give', { studentIds: [A], presetId: late.id, teacher: '매니저샘' });
    assert.equal(r.status, 200);
    r = await teacher('POST', '/api/points/give', { studentIds: [B], kind: 'plus', reason: '청소 도움', amount: 15, teacher: '원장샘' });
    assert.equal(r.status, 200);
    const b = await bal(teacher);
    assert.deepEqual(b[A], { balance: -70, earned: 30 });
    assert.deepEqual(b[B], { balance: 45, earned: 45 });
    // 기록에 선생님 이름이 글자로 남는다
    const recs = (await teacher('GET', `/api/points/records?student=${B}`)).body.records;
    assert.equal(recs[0].reason, '청소 도움');
    assert.equal(recs[0].teacher, '원장샘');
    // 목록에 없는 선생님 이름은 거절
    r = await teacher('POST', '/api/points/give', { studentIds: [A], presetId: hw.id, teacher: '모르는샘' });
    assert.equal(r.status, 400);
    // 학생(비밀번호 없음)은 줄 수 없다
    assert.equal((await device(s.base)('POST', '/api/points/give', { studentIds: [A], presetId: hw.id, teacher: '원장샘' })).status, 401);
  } finally { await s.close(); }
});

test('하루 한도: 학생 1명당 300, 한도 제외 버튼·벌점은 세지 않음, 다음 날 다시', async () => {
  const s = await start('2026-12-04T15:00:00+09:00');
  try {
    const { teacher, owner } = await ready(s);
    const c = (await teacher('GET', '/api/points')).body.config;
    const top = c.presets.find((p) => p.name === '단어시험 만점');   // 50
    const exam = c.presets.find((p) => p.name === '내신 목표 달성'); // 1000, 한도 제외
    for (let i = 0; i < 6; i++) assert.equal((await teacher('POST', '/api/points/give', { studentIds: [A], presetId: top.id, teacher: '원장샘' })).status, 200);
    let r = await teacher('POST', '/api/points/give', { studentIds: [A, B], presetId: top.id, teacher: '원장샘' });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /김민준/);
    assert.doesNotMatch(r.body.error, /이서연/);
    assert.equal((await bal(teacher))[B], undefined, '한 명이라도 넘으면 아무에게도 주지 않는다');
    assert.equal((await teacher('POST', '/api/points/give', { studentIds: [A], presetId: exam.id, teacher: '원장샘' })).status, 200);
    // 취소한 상점은 한도에서 빠진다
    const recs = (await teacher('GET', `/api/points/records?student=${A}`)).body.records;
    await teacher('POST', '/api/points/cancel', { id: recs.find((x) => x.reason === '단어시험 만점').id, teacher: '원장샘' });
    assert.equal((await teacher('POST', '/api/points/give', { studentIds: [A], presetId: top.id, teacher: '원장샘' })).status, 200);
    // 선생님 1명당 방식으로 바꾸기
    const cfg = (await owner('GET', '/api/points')).body.config;
    assert.equal((await owner('PUT', '/api/points/config', { ...cfg, settings: { ...cfg.settings, limitMode: 'teacher', limitValue: 100 } })).status, 200);
    r = await teacher('POST', '/api/points/give', { studentIds: [B, C], presetId: top.id, teacher: '매니저샘' });
    assert.equal(r.status, 200);
    r = await teacher('POST', '/api/points/give', { studentIds: [B], presetId: top.id, teacher: '매니저샘' });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /매니저샘/);
    // 다음 날은 새로
    s.clock.t += 24 * 60 * 60 * 1000;
    assert.equal((await teacher('POST', '/api/points/give', { studentIds: [B], presetId: top.id, teacher: '매니저샘' })).status, 200);
  } finally { await s.close(); }
});

test('매점: 잔액이 모자라면 막고, 사도 누적 상점은 줄지 않는다', async () => {
  const s = await start('2026-12-04T15:00:00+09:00');
  try {
    const { teacher } = await ready(s);
    const c = (await teacher('GET', '/api/points')).body.config;
    const snack = c.items.find((i) => i.name === '과자 1봉지');
    let r = await teacher('POST', '/api/points/redeem', { studentId: A, itemId: snack.id, teacher: '원장샘' });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /모자랍니다/);
    await teacher('POST', '/api/points/give', { studentIds: [A], kind: 'plus', reason: '테스트', amount: 120, teacher: '원장샘' });
    r = await teacher('POST', '/api/points/redeem', { studentId: A, itemId: snack.id, teacher: '원장샘' });
    assert.equal(r.status, 200);
    assert.equal(r.body.balance, 20);
    assert.deepEqual((await bal(teacher))[A], { balance: 20, earned: 120 });
    const rec = (await teacher('GET', `/api/points/records?student=${A}`)).body.records[0];
    assert.equal(rec.kind, 'spend');
    assert.equal(rec.reason, '과자 1봉지');
    assert.equal(rec.amount, -100);
  } finally { await s.close(); }
});

test('취소: 지우지 않고 표시, 당일은 선생님, 지난 날짜는 원장님', async () => {
  const s = await start('2026-12-04T15:00:00+09:00');
  try {
    const { teacher, owner } = await ready(s);
    await teacher('POST', '/api/points/give', { studentIds: [A], kind: 'plus', reason: '어제 것', amount: 30, teacher: '원장샘' });
    const id = (await teacher('GET', `/api/points/records?student=${A}`)).body.records[0].id;
    s.clock.t += 24 * 60 * 60 * 1000;
    let r = await teacher('POST', '/api/points/cancel', { id, teacher: '매니저샘' });
    assert.equal(r.status, 401);
    assert.equal(r.body.need, 'owner');
    await owner('POST', '/api/login', { role: 'owner', password: 'oooo' });   // 하루가 지나 원장님 접속은 풀려 있다
    r = await owner('POST', '/api/points/cancel', { id });
    assert.equal(r.status, 200);
    const rec = (await owner('GET', `/api/points/records?student=${A}`)).body.records[0];
    assert.equal(rec.canceledBy, '원장님');
    assert.ok(rec.canceledAt);
    assert.equal((await bal(owner))[A], undefined, '취소된 기록만 남으면 잔액 없음');
    assert.equal((await owner('POST', '/api/points/cancel', { id })).status, 400, '두 번 취소 불가');
  } finally { await s.close(); }
});

test('출석 향상·유지 보너스: 월요일에 지난주를 그 전 2주와 비교', async () => {
  const s = await start('2026-12-07T15:00:00+09:00');   // 월요일
  try {
    const { teacher, desk } = await ready(s, { bonus: true });
    // 첫 등원 때 보너스가 먼저 계산되어 함께 보인다
    const r = (await desk('POST', '/api/attend', { no: '01' })).body;
    // A: 그 전 2주 4/10 = 40% → 지난주 3/5 = 60% → +50% → 향상 50 + 유지 20, 출석 10
    assert.deepEqual(r.points.added.map((x) => [x.reason, x.amount]), [
      ['출석 유지 보너스', 20], ['출석 향상 보너스 (+50%)', 50], ['출석', 10],
    ]);
    assert.equal(r.points.balance, 80);
    const b = await bal(teacher);
    assert.equal(b[B].balance, 20, '매일 출석 유지 → 유지 보너스만');
    assert.equal(b[C], undefined, '그 전 2주 출석이 없으면 계산하지 않음');
    // 같은 주를 두 번 주지 않는다
    s.app.dailyBackup();
    assert.equal((await bal(teacher))[B].balance, 20);
  } finally { await s.close(); }
});

test('보너스: 휴원일은 운영일에서 빼고, 출석이 줄면 없음, 최대 +100', async () => {
  const s = await start('2026-12-07T15:00:00+09:00');
  try {
    const owner = device(s.base);
    await owner('POST', '/api/setup', { teacher: 'tttt', owner: 'oooo' });
    const bk = backup();
    // A: 그 전 2주 1회 → 지난주 3회 (+400%) → 최대 100
    for (const d of ['2026-11-18', '2026-11-23', '2026-11-25']) delete bk.attendance[d][A];
    // B: 지난주 12-03, 12-04를 휴원일로 → 3/3 = 100% 유지
    bk.holidays = ['2026-12-03', '2026-12-04'];
    // C를 감소 사례로: 그 전 2주 5/10 = 50%, 지난주 1/3 = 33%
    for (const d of ['2026-11-17', '2026-11-19', '2026-11-24', '2026-11-26', '2026-11-27']) bk.attendance[d][C] = { inTime: '15:00', outTime: null };
    await owner('POST', '/api/import', { backup: bk });
    s.app.dailyBackup();
    const b = (await owner('GET', '/api/points')).body.balances;
    assert.equal(b[A].balance, 120);
    assert.equal(b[B].balance, 20);
    assert.equal(b[C], undefined);
  } finally { await s.close(); }
});

test('원생 삭제 시 포인트 기록도 삭제, 백업에 포인트 포함·복구', async () => {
  const s = await start('2026-12-04T15:00:00+09:00');
  try {
    const { owner, teacher } = await ready(s);
    await teacher('POST', '/api/points/give', { studentIds: [A, B], kind: 'plus', reason: '테스트', amount: 30, teacher: '원장샘' });
    const bk = (await owner('GET', '/api/backup')).body;
    assert.equal(bk.points.records.length, 2);
    assert.equal(bk.points.teachers.length, 4);
    // B 삭제
    const st = (await owner('GET', '/api/state')).body;
    await owner('PUT', '/api/collections/students', { data: st.students.filter((x) => x.id !== B) });
    assert.equal((await bal(owner))[B], undefined);
    assert.equal((await owner('GET', `/api/points/records?student=${B}`)).body.records.length, 0);
    // NAS 백업으로 복구하면 포인트도 돌아온다
    await owner('POST', '/api/import', { backup: bk });
    assert.equal((await bal(owner))[B].balance, 30);
    // 학원 PC 백업(포인트 없음)을 넣으면 기록은 비고 설정은 남는다
    await owner('POST', '/api/import', { backup: backup() });
    assert.deepEqual(await bal(owner), {});
    assert.equal((await owner('GET', '/api/points')).body.config.teachers.length, 4);
  } finally { await s.close(); }
});

test('포인트 설정은 원장님만, 잘못된 값은 거절', async () => {
  const s = await start('2026-12-04T15:00:00+09:00');
  try {
    const { owner, teacher } = await ready(s);
    const cfg = (await owner('GET', '/api/points')).body.config;
    assert.equal((await teacher('PUT', '/api/points/config', cfg)).status, 401);
    assert.equal((await owner('PUT', '/api/points/config', { ...cfg, teachers: [] })).status, 400);
    assert.equal((await owner('PUT', '/api/points/config', { ...cfg, teachers: ['자동'] })).status, 400);
    assert.equal((await owner('PUT', '/api/points/config', { ...cfg, items: [{ name: '과자', price: 0 }] })).status, 400);
    const r = await owner('PUT', '/api/points/config', { ...cfg, items: [{ name: '젤리', price: 50 }], teachers: ['원장샘', '새샘'] });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.config.items.map((i) => i.name), ['젤리']);
    assert.deepEqual(r.body.config.teachers, ['원장샘', '새샘']);
  } finally { await s.close(); }
});
