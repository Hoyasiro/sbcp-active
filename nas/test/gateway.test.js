// 원장님 폰 발송 앱(SMS Gateway for Android, 로컬 서버)에 보내는 모양 — 앱의 공개 API 명세대로
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { sendViaGateway, gatewayBase, toE164 } from '../server/sms.js';

function fakeApp({ legacyOnly = false } = {}) {
  const got = [];
  const server = http.createServer((req, res) => {
    const auth = Buffer.from(String(req.headers.authorization || '').replace(/^Basic /, ''), 'base64').toString();
    if (auth !== 'sms:pw') { res.writeHead(401); return res.end('{}'); }
    const ok = legacyOnly ? req.url === '/message' : req.url === '/messages';
    if (req.method !== 'POST' || !ok) { res.writeHead(404); return res.end('{}'); }
    let b = ''; req.on('data', (c) => { b += c; });
    req.on('end', () => { got.push({ path: req.url, body: JSON.parse(b) }); res.writeHead(202, { 'Content-Type': 'application/json' }); res.end('{"id":"m1","state":"Pending"}'); });
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ got, port: server.address().port, close: () => server.close() })));
}

test('주소 정리: http:// 와 포트를 빼먹어도 된다', () => {
  assert.equal(gatewayBase('192.168.219.23:8080'), 'http://192.168.219.23:8080');
  assert.equal(gatewayBase('192.168.219.23'), 'http://192.168.219.23:8080');
  assert.equal(gatewayBase('http://192.168.219.23:8080/'), 'http://192.168.219.23:8080');
  assert.equal(toE164('010-1234-5678'), '+821012345678');
});

test('명세대로 /messages 에 textMessage 와 +82 번호로 보낸다', async () => {
  const app = await fakeApp();
  try {
    await sendViaGateway({ url: '127.0.0.1:' + app.port, username: 'sms', password: 'pw' }, '01012345678', '안녕하세요');
    assert.deepEqual(app.got, [{ path: '/messages', body: { textMessage: { text: '안녕하세요' }, phoneNumbers: ['+821012345678'] } }]);
    await assert.rejects(sendViaGateway({ url: '127.0.0.1:' + app.port, username: 'sms', password: 'x' }, '010', 'a'), /아이디·비밀번호/);
  } finally { app.close(); }
});

test('옛 버전 앱이면 /message 로 다시 보낸다', async () => {
  const app = await fakeApp({ legacyOnly: true });
  try {
    await sendViaGateway({ url: 'http://127.0.0.1:' + app.port, username: 'sms', password: 'pw' }, '01012345678', '시험');
    assert.equal(app.got[0].path, '/message');
    assert.equal(app.got[0].body.message, '시험');
  } finally { app.close(); }
});
