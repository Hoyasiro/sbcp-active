// 비밀번호를 잊었을 때: 데이터 폴더의 RESET_PASSWORDS 파일로 한 번만 초기화
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../server/db.js';
import { createAuth } from '../server/auth.js';

test('RESET_PASSWORDS 파일 → 비밀번호만 지우고 설치 화면, 파일은 한 번만 처리', () => {
  process.env.SBCP_SETUP_CODE = '123456';
  delete process.env.SBCP_RESET_PASSWORDS;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbcp-reset-'));
  try {
    const db = openDb(path.join(dataDir, 'sbcp.db'));
    const quiet = () => {};
    let auth = createAuth(db, { log: quiet, dataDir, fs });
    const r = auth.setup({ code: '123456', teacherPassword: 'teach1', adminPassword: 'owner1' });
    assert.notEqual(r.ok, false);
    assert.equal(auth.needsSetup(), false);
    assert.equal(auth.resetIfRequested(), false, '파일이 없으면 아무것도 안 함');
    fs.writeFileSync(path.join(dataDir, 'RESET_PASSWORDS'), '');
    auth = createAuth(db, { log: quiet, dataDir, fs });
    assert.equal(auth.resetIfRequested(), true);
    assert.equal(auth.needsSetup(), true);
    assert.equal(fs.existsSync(path.join(dataDir, 'RESET_PASSWORDS')), false, '파일 이름이 바뀌어 다시 처리하지 않는다');
    assert.ok(fs.readdirSync(dataDir).some((f) => f.startsWith('RESET_PASSWORDS.done-')));
    auth.setup({ code: '123456', teacherPassword: 'new-t', adminPassword: 'new-o' });
    assert.equal(auth.resetIfRequested(), false, '다시 시작해도 또 지우지 않는다');
    assert.equal(auth.needsSetup(), false);
    db.close();
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});
