'use strict';
// 화면 시험 (실제 브라우저): node server/test/ui.e2e.js
// Playwright가 설치된 환경에서만 돈다. npm test에는 넣지 않는다.
//  1) NAS 버전: 처음 설정 → 원생 등록 → 등원·하원 → 다른 기기에 반영 → 기록 지우기(선생님 비밀번호) → 원장님 화면 잠금
//  2) 설치판(file://): 지금과 똑같이 localStorage로 동작하는지

process.env.TZ = 'Asia/Seoul';
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');
const { createApp } = require('../src/app');

const ROOT = path.join(__dirname, '..', '..');
const SHOTS = process.env.SHOTS_DIR || null;

async function shot(page, name) {
  if (!SHOTS) return;
  await page.waitForTimeout(600);   // 화면 전환 애니메이션이 끝난 뒤 찍는다
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

async function nasTest(browser) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbcp-e2e-'));
  const app = createApp({ dataDir, staticDir: ROOT });
  const server = http.createServer(app.handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/`;
  const errors = [];
  try {
    const pcCtx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
    const pc = await pcCtx.newPage();
    pc.on('pageerror', (e) => errors.push(`pc: ${e.message}`));
    pc.on('dialog', (d) => d.accept());
    await pc.goto(base);

    // 처음 설정
    await pc.waitForSelector('#nasSetup');
    await shot(pc, '01-setup');
    await pc.fill('#nasSetT', 'teach1'); await pc.fill('#nasSetT2', 'teach1');
    await pc.fill('#nasSetO', 'owner1'); await pc.fill('#nasSetO2', 'owner9');
    await pc.click('#nasSetOk');
    assert.match(await pc.textContent('#nasSetErr'), /서로 다릅니다/);
    await pc.fill('#nasSetO2', 'owner1');
    await pc.click('#nasSetOk');
    await pc.waitForSelector('#nasSetup', { state: 'detached' });

    // 설치판의 예시 학생 3명이 생기지 않아야 한다
    assert.equal(await pc.evaluate(() => DB.students.length), 0);

    // 원생 등록 (설정한 사람은 원장님으로 들어가 있다)
    await pc.evaluate(() => goTab('students'));
    await pc.waitForSelector('#screen-students.active');
    for (const [no, name] of [['01', '김민준'], ['02', '이서연']]) {
      await pc.click('.add-btn');
      await pc.fill('#mNo', no); await pc.fill('#mName', name);
      await pc.click('#addMov .mk');
      await pc.waitForFunction((n) => DB.students.some((s) => s.name === n), name);
    }
    await pc.waitForFunction(async () => (await (await fetch('/api/state')).json()).students.length === 2);

    // 학원 PC를 출결 데스크로 지정
    await pc.evaluate(() => goTab('settings'));
    await pc.waitForSelector('#nasDeskBtn');
    await shot(pc, '02-settings');
    await pc.click('#nasDeskBtn');
    await pc.waitForFunction(() => document.getElementById('nasDeskState').textContent.includes('출결 데스크'));

    // 출결 화면으로 돌아오면 잠긴다
    await pc.evaluate(() => goTab('home'));
    await pc.waitForFunction(async () => (await (await fetch('/api/status')).json()).role === 'none');

    // 선생님 폰은 따로 연다
    const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const phone = await phoneCtx.newPage();
    phone.on('pageerror', (e) => errors.push(`phone: ${e.message}`));
    phone.on('dialog', (d) => d.accept());
    await phone.goto(base);
    await phone.waitForFunction(() => window.NAS && NAS.isLoaded());

    // 등원
    await pc.fill('#numInput', '01');
    await pc.waitForSelector('#recordMov.show');
    assert.match(await pc.textContent('#resultText'), /김민준 등원 처리됨/);
    await shot(pc, '03-checkin');
    await pc.click('#recordMov button:has-text("확인")');
    // 다른 기기에 4초 안에 반영
    await phone.waitForFunction(() => Object.values(DB.attendance).some((d) => Object.keys(d).length > 0), null, { timeout: 8000 });

    // 등원 직후 학생 본인 취소
    await pc.fill('#numInput', '02');
    await pc.waitForSelector('#undoToast.show');
    await pc.click('#recordMov button:has-text("확인")');
    await pc.click('#undoToast button');
    await pc.waitForFunction(async () => {
      const st = await (await fetch('/api/state')).json();
      return Object.keys(st.attendance[st.today] || {}).length === 1;
    });

    // 하원
    await pc.fill('#numInput', '01');
    await pc.waitForFunction(() => document.getElementById('resultText').textContent.includes('하원 처리됨'));

    // 기록 지우기(✕) → 선생님 비밀번호를 묻는다
    await pc.click('.recent-item .cancel-btn');
    await pc.waitForSelector('#nasLock.show');
    await shot(pc, '04-lock');
    await pc.fill('#nasLockPw', 'wrong');
    await pc.click('#nasLockOk');
    await pc.waitForFunction(() => document.getElementById('nasLockErr').textContent.includes('맞지 않습니다'));
    await pc.fill('#nasLockPw', 'teach1');
    await pc.click('#nasLockOk');
    await pc.waitForFunction(async () => {
      const st = await (await fetch('/api/state')).json();
      const rec = Object.values(st.attendance[st.today] || {})[0];
      return rec && rec.outTime === null;
    });

    // 선생님 비밀번호로는 원장님 화면이 열리지 않는다
    await pc.evaluate(() => goTab('students'));
    await pc.waitForSelector('#nasLock.show');
    assert.match(await pc.textContent('#nasLockTitle'), /원장님/);
    await pc.click('#nasLockCancel');
    assert.equal(await pc.evaluate(() => document.querySelector('.screen.active').id), 'screen-home');

    // 폰: 주간 리포트는 선생님 비밀번호, 한 번 넣으면 기억
    await phone.evaluate(() => goTab('report'));
    await phone.waitForSelector('#nasLock.show');
    await phone.fill('#nasLockPw', 'teach1');
    await phone.click('#nasLockOk');
    await phone.waitForSelector('#screen-report.active');
    await phone.reload();
    await phone.waitForFunction(() => window.NAS && NAS.isLoaded());
    await phone.evaluate(() => goTab('report'));
    await phone.waitForSelector('#screen-report.active');
    assert.equal(await phone.isVisible('#nasLock.show'), false);
    await shot(phone, '05-phone-report');

    assert.deepEqual(errors, []);
    console.log('✅ NAS 버전 화면 시험 통과');
    await pcCtx.close();
    await phoneCtx.close();
  } finally {
    await new Promise((r) => server.close(r));
    app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

async function desktopTest(browser) {
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => d.accept());
  await page.goto('file://' + path.join(ROOT, 'index.html'));
  await page.waitForFunction(() => DB.students.length === 3);
  assert.equal(await page.evaluate(() => typeof window.NAS), 'undefined');
  await page.fill('#numInput', '01');
  await page.waitForSelector('#recordMov.show');
  assert.match(await page.textContent('#resultText'), /등원 처리됨/);
  await page.click('#recordMov button:has-text("확인")');
  await page.click('#undoToast button');
  await page.waitForFunction(() => Object.keys(DB.attendance[today()] || {}).length === 0);
  await page.fill('#numInput', '01');
  await page.click('#recordMov button:has-text("확인")');
  await page.fill('#numInput', '01');
  await page.waitForFunction(() => document.getElementById('resultText').textContent.includes('하원'));
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem(STORAGE_KEY)).attendance[today()]);
  assert.ok(Object.values(saved)[0].outTime);
  await page.click('.recent-item .cancel-btn');
  await page.waitForFunction(() => Object.values(DB.attendance[today()])[0].outTime === null);
  await page.evaluate(() => goTab('students'));
  await page.waitForSelector('#screen-students.active');
  assert.deepEqual(errors, []);
  console.log('✅ 설치판(file://) 화면 시험 통과');
  await ctx.close();
}

(async () => {
  const browser = await chromium.launch();
  try {
    await nasTest(browser);
    await desktopTest(browser);
  } finally {
    await browser.close();
  }
})().catch((e) => { console.error(e); process.exit(1); });
