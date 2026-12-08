// 전환하는 날: 연락처 없는 데스크톱판 백업을 다시 불러와도 학부모 연락처는 남는다
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { openDb } from '../server/db.js';
import { createAuth } from '../server/auth.js';
import { createApp } from '../server/app.js';

test('데스크톱판 백업 다시 불러오기: 연락처 유지 / NAS 백업이면 그 내용대로', async () => {
  process.env.SBCP_SETUP_CODE = '123456';
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbcp-ic-'));
  const db = openDb(path.join(dataDir, 'sbcp.db'));
  const quiet = () => {};
  const auth = createAuth(db, { log: quiet });
  const app = createApp({ db, auth, dataDir, publicDir: path.join(import.meta.dirname, '..', 'public'), log: quiet });
  const server = http.createServer((q, r) => app.handle(q, r));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const jar = {};
  const call = async (method, p, body) => {
    const headers = { 'Content-Type': 'application/json', 'X-SBCP': '1' };
    const c = Object.entries(jar).map(([k, v]) => k + '=' + v).join('; ');
    if (c) headers.Cookie = c;
    const res = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const sc of res.headers.getSetCookie()) { const [kv] = sc.split(';'); const [k, v] = kv.split('='); if (v) jar[k.trim()] = v; }
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  try {
    assert.equal((await call('POST', '/api/setup', { code: '123456', teacherPassword: 'teach1', adminPassword: 'admin1' })).status, 200);
    assert.equal((await call('POST', '/api/auth/unlock', { role: 'admin', password: 'admin1' })).status, 200);
    const desktop = { students: [{ id: 901, no: '91', name: '연락처시험', level: '' }], attendance: {}, holidays: [], settings: { academyName: '삼성영어 셀레나' } };
    assert.equal((await call('POST', '/api/import', desktop)).status, 200);
    assert.equal((await call('PUT', '/api/students/901', { no: '91', name: '연락처시험', level: '', momPhone: '010-3333-4444', momSms: true, dadPhone: '', dadSms: false })).status, 200);
    assert.equal((await call('POST', '/api/import', desktop)).status, 200);   // 같은 데스크톱판 백업을 다시
    const s = (await call('GET', '/api/state')).body.students.find((x) => x.id === 901);
    assert.equal(String(s.momPhone).replace(/\D/g, ''), '01033334444');
    // 연락처가 들어 있는 백업(NAS 백업)이면 그 내용대로
    await call('POST', '/api/import', { ...desktop, students: [{ ...desktop.students[0], momPhone: '', dadPhone: '01055556666' }] });
    const s2 = (await call('GET', '/api/state')).body.students.find((x) => x.id === 901);
    assert.equal(s2.momPhone, '');
    assert.equal(String(s2.dadPhone).replace(/\D/g, ''), '01055556666');
  } finally {
    app.close(); server.close(); db.close(); fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
