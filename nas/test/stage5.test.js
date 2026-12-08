// 5단계 시험 — AI 주간 리포트(설계서 6절)와 이벤트 관리(7절)
// 진짜 Claude는 부르지 않는다. 가짜 응답기로 요청 모양과 백업 모델 전환을 확인한다.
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

const FAKE_KEY = 'sk-ant-test-0000000000000000000000-ABCD';
let server, base, dataDir, app, db;
const calls = [];
let script = [];   // 차례로 꺼내 쓰는 가짜 응답. 비면 성공
function reply(status, json) { return { ok: status >= 200 && status < 300, status, json: async () => json }; }
async function fakeFetch(url, init) {
  const body = JSON.parse(init.body);
  calls.push({ url, headers: init.headers, body });
  const next = script.shift();
  if (next === 'offline') { throw new TypeError('fetch failed'); }
  if (next === 529) return reply(529, { type: 'error' });
  if (next === 401) return reply(401, { type: 'error', error: { message: 'invalid x-api-key ' + FAKE_KEY } });
  if (next === 'refusal') return reply(200, { stop_reason: 'refusal', stop_details: { category: 'cyber' }, content: [] });
  const name = /학생 이름: (.+)/.exec(body.messages[0].content);
  return reply(200, { stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: (name ? name[1] : '?') + ' 잘했어요 (' + body.model + ')' }] });
}

const setClock = (s) => setNowForTest(new Date(s));

before(async () => {
  setClock('2026-12-07T09:00:00');   // 월요일
  process.env.SBCP_SETUP_CODE = '123456';
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbcp-5test-'));
  db = openDb(path.join(dataDir, 'sbcp.db'));
  const auth = createAuth(db, { log: () => {} });
  app = createApp({ db, auth, dataDir, publicDir: path.join(import.meta.dirname, '..', 'public'), log: () => {}, smsSend: async () => {}, aiFetch: fakeFetch, aiGapMs: 0, startWorkers: false });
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
    return { status: res.status, body: json, text };
  }
  return { call };
}
let admin, teacher, kiosk;
const sid = {};

test('준비: 지난주(12/7~11) 출결 — 01 매일, 02 월요일만, 03 없음', async () => {
  admin = device(); teacher = device(); kiosk = device();
  await admin.call('POST', '/api/setup', { code: '123456', teacherPassword: 'teach1', adminPassword: 'admin1' });
  await admin.call('POST', '/api/auth/unlock', { role: 'admin', password: 'admin1' });
  await teacher.call('POST', '/api/auth/unlock', { role: 'teacher', password: 'teach1', remember: true });
  for (const [no, name] of [['01', '가나다'], ['02', '라마바'], ['03', '사아자']]) sid[no] = (await admin.call('POST', '/api/students', { no, name })).body.id;
  for (const d of ['07', '08', '09', '10', '11']) {
    setClock('2026-12-' + d + 'T15:00:00'); await kiosk.call('POST', '/api/attend', { no: '01' });
    if (d === '07') await kiosk.call('POST', '/api/attend', { no: '02' });
    setClock('2026-12-' + d + 'T17:00:00'); await kiosk.call('POST', '/api/attend', { no: '01' });
  }
});

test('AI 키: 원장님만 등록, 어느 화면·백업에도 키가 내려가지 않는다', async () => {
  setClock('2026-12-14T13:00:00');   // 다음 주 월요일
  assert.equal(app.ai.tick(), null, '키가 없으면 시도하지 않는다');
  assert.equal((await teacher.call('PUT', '/api/ai/key', { key: FAKE_KEY })).status, 401);
  assert.equal((await admin.call('PUT', '/api/ai/key', { key: 'short' })).status, 400);
  assert.equal((await admin.call('PUT', '/api/ai/key', { key: FAKE_KEY })).status, 200);
  for (const [dev, p] of [[admin, '/api/state'], [admin, '/api/reports/status'], [admin, '/api/backup'], [teacher, '/api/state'], [kiosk, '/api/state']]) {
    const r = await dev.call('GET', p);
    assert.equal(r.text.includes(FAKE_KEY.slice(0, 20)), false, p + '에 키가 섞이면 안 된다');
  }
  const st = (await admin.call('GET', '/api/reports/status')).body;
  assert.equal(st.hasKey, true); assert.equal(st.keyTail, 'ABCD');
  assert.equal(st.remain, 2, '01·02만 대상 (03은 지난주 출석 없음)');
  assert.equal((await kiosk.call('GET', '/api/state')).body.ai, null);
});

test('13:30 자동 생성: Haiku → 529·거절이면 Sonnet(서버 대체 켬)', async () => {
  assert.equal(app.ai.tick(), null, '13:30 전에는 시도하지 않는다');
  setClock('2026-12-14T13:31:00');
  calls.length = 0;
  script = [529, 'ok', 'refusal', 'ok'];   // 01: Haiku 과부하 → Sonnet 성공, 02: Haiku 거절 → Sonnet 성공
  const r = await app.ai.tick();
  assert.deepEqual([r.made, r.failed], [2, 0]);
  assert.deepEqual(calls.map((c) => c.body.model), ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-sonnet-5-5']);
  const [h, s] = calls;
  assert.equal(h.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(h.headers['anthropic-version'], '2026-10-21');
  assert.equal(h.headers['x-api-key'], FAKE_KEY);
  assert.equal(h.headers['anthropic-beta'], undefined); assert.equal(h.body.fallbacks, undefined);
  assert.equal(s.headers['anthropic-beta'], 'server-side-fallback-2026-07-01'); assert.equal(s.body.fallbacks, 'default');
  assert.deepEqual(h.body.output_config, { effort: 'low' });
  assert.equal(h.body.max_tokens, 4000);
  assert.match(h.body.system, /공개 게시물/);
  const data = h.body.messages[0].content;
  assert.match(data, /학생 이름: 가나다/);
  assert.match(data, /출석: 5일 \/ 5일 \(100%\)/);
  assert.match(data, /연속 출석: 5일/);
  assert.match(data, /평균 체류 시간: 120분/);
  assert.match(data, /등급: 최고/);
  const w = (await kiosk.call('GET', '/api/state')).body.weekly;
  assert.match(w.reports['2026-12-07'][sid['01']].text, /가나다 잘했어요/);
  assert.match(w.reports['2026-12-07'][sid['02']].text, /라마바/);
  assert.ok(w.tries['2026-12-14']['13:30']);
  // 14:00: 남은 학생이 없으면 부르지 않는다
  setClock('2026-12-14T14:01:00'); calls.length = 0;
  await app.ai.tick();
  assert.equal(calls.length, 0);
  assert.equal(app.ai.tick(), null, '두 번 다 시도했으면 더 하지 않는다');
});

test('14:00 재시도: 실패했던 학생만, 인터넷이 끊기면 멈춤', async () => {
  // 다음 주로 가서 1차에 실패시킨다
  setClock('2026-12-15T15:00:00'); await kiosk.call('POST', '/api/attend', { no: '03' });
  setClock('2026-12-16T15:00:00'); await kiosk.call('POST', '/api/attend', { no: '01' });
  setClock('2026-12-21T13:30:00'); calls.length = 0;
  script = ['offline'];
  let r = await app.ai.tick();
  assert.deepEqual([r.made, r.failed], [0, 1]);
  assert.equal(calls.length, 1, '연결이 안 되면 나머지는 다음 시도로');
  setClock('2026-12-21T14:00:00'); calls.length = 0; script = [];
  r = await app.ai.tick();
  assert.equal(r.made, 2);
  assert.equal(calls.length, 2);
  setClock('2026-12-26T13:40:00');   // 토요일
  assert.equal(app.ai.tick(), null, '주말에는 돌리지 않는다');
});

test('리포트 화면: 선생님이 만들고, 같은 조건이면 다시 부르지 않는다', async () => {
  setClock('2026-12-22T16:00:00');
  await kiosk.call('POST', '/api/attend', { no: '01' });
  assert.equal((await kiosk.call('POST', '/api/reports/generate', { sid: sid['01'], tone: 'parent' })).status, 401);
  calls.length = 0;
  let r = await teacher.call('POST', '/api/reports/generate', { sid: sid['01'], tone: 'parent' });
  assert.equal(r.body.ok, true);
  assert.match(calls[0].body.system, /학부모/);
  assert.match(calls[0].body.messages[0].content, /출석: 1일 \/ 5일 \(20%\)/);
  r = await teacher.call('POST', '/api/reports/generate', { sid: sid['01'], tone: 'parent' });
  assert.equal(r.body.cached, true); assert.equal(calls.length, 1);
  r = await teacher.call('POST', '/api/reports/generate', { sid: sid['02'], tone: 'student' });
  assert.equal(r.body.ok, false); assert.match(r.body.error, /출결 기록이 없습니다/);
  // 키가 틀리면 원문 오류(키 포함)를 화면에 보내지 않는다
  script = [401];
  r = await teacher.call('POST', '/api/reports/generate', { sid: sid['01'], tone: 'student' });
  assert.equal(r.body.ok, false); assert.match(r.body.error, /AI 키가 올바르지/);
  assert.equal(r.text.includes(FAKE_KEY), false);
  const h = await teacher.call('GET', '/api/reports/history');
  assert.equal(h.body.rows[0].tone, 'parent');
  assert.equal(h.body.rows.length, 5, '보드 4건 + 학부모용 1건');
  assert.equal((await teacher.call('DELETE', '/api/reports/history')).status, 401);
  assert.equal((await admin.call('DELETE', '/api/reports/history')).status, 200);
  assert.equal((await teacher.call('GET', '/api/reports/history')).body.rows.length, 0);
});

test('이벤트: 원장님만 설정, 진행일에 몰래 추첨, 등원하면 공개', async () => {
  setClock('2026-12-23T00:30:00');
  const cfg = { enabled: true, date: '2026-12-23', count: 1, prize: 'CU 2천원권', exclude: [sid['02']], reprintUntil: '2026-12-31' };
  assert.equal((await teacher.call('PUT', '/api/lucky/config', cfg)).status, 401);
  assert.equal((await admin.call('PUT', '/api/lucky/config', { ...cfg, count: 0 })).status, 400);
  assert.equal((await admin.call('PUT', '/api/lucky/config', { ...cfg, prize: '' })).status, 400);
  assert.equal((await admin.call('PUT', '/api/lucky/config', cfg)).status, 200);
  // 대상: 12월에 등원한 01·02·03 중 02 제외 → 1명 뽑음. 누구인지는 어디에도 안 보인다
  const a = (await admin.call('GET', '/api/state')).body.lucky;
  assert.equal(a.drawn, true); assert.equal(a.poolSize, 2); assert.deepEqual(a.exclude, [sid['02']]); assert.equal(a.revealed.length, 0);
  const k = (await kiosk.call('GET', '/api/state')).body.lucky;
  assert.equal(k.today, true); assert.equal(k.total, 1); assert.equal(k.revealed.length, 0);
  assert.equal(k.exclude, undefined); assert.equal(k.winners, undefined);
  assert.equal(JSON.stringify(k).includes('poolSize'), false);

  setClock('2026-12-23T15:00:00');
  assert.equal((await kiosk.call('POST', '/api/attend', { no: '02' })).body.lucky, null, '제외 학생은 당첨되지 않는다');
  const r1 = (await kiosk.call('POST', '/api/attend', { no: '01' })).body;
  const r3 = (await kiosk.call('POST', '/api/attend', { no: '03' })).body;
  const winner = r1.lucky ? '01' : '03';
  const wr = r1.lucky ? r1 : r3;
  assert.equal(!!r1.lucky + !!r3.lucky, 1, '정확히 1명 공개');
  assert.deepEqual(wr.lucky, { prize: 'CU 2천원권', label: '12월' });
  let st = (await kiosk.call('GET', '/api/state')).body.lucky;
  assert.deepEqual(st.revealed.map((w) => w.no), [winner]);
  assert.equal(st.canPrint, true);
  // 6초 안에 취소하면 공개도 되돌리고, 다시 등원하면 또 공개
  await kiosk.call('POST', '/api/attend/undo', { token: wr.undoToken });
  assert.equal((await kiosk.call('GET', '/api/state')).body.lucky.revealed.length, 0);
  assert.deepEqual((await kiosk.call('POST', '/api/attend', { no: winner })).body.lucky, { prize: 'CU 2천원권', label: '12월' });
  // 수여 완료 표시는 선생님 이상
  assert.equal((await kiosk.call('POST', '/api/lucky/given', { sid: sid[winner], given: true })).status, 401);
  assert.equal((await teacher.call('POST', '/api/lucky/given', { sid: sid[winner], given: true })).status, 200);
  assert.equal((await teacher.call('POST', '/api/lucky/given', { sid: sid['02'], given: true })).status, 404);
  assert.equal((await kiosk.call('GET', '/api/state')).body.lucky.revealed[0].given, true);
});

test('이벤트: 다음 날에는 화면이 꺼지고 재인쇄 기한까지만 인쇄', async () => {
  setClock('2026-12-24T15:00:00');
  let st = (await kiosk.call('GET', '/api/state')).body.lucky;
  assert.equal(st.today, false); assert.equal(st.canPrint, true);
  setClock('2027-01-01T10:00:00');
  st = (await kiosk.call('GET', '/api/state')).body.lucky;
  assert.equal(st.canPrint, false);
  // 끄면 그날이어도 아무 일도 없다
  await admin.call('PUT', '/api/lucky/config', { enabled: false, date: '2027-01-01', count: 3, prize: '쿠폰', exclude: [] });
  assert.equal((await kiosk.call('POST', '/api/attend', { no: '01' })).body.lucky, null);
  assert.equal((await admin.call('GET', '/api/state')).body.lucky.drawn, false);
  // 백업에 설정·기록이 들어간다
  const b = (await admin.call('GET', '/api/backup')).body;
  assert.equal(b.luckyConfig.prize, '쿠폰');
  assert.ok(b.lucky['2026-12-23'].winners.length === 1);
});
