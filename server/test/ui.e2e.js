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

// 포인트 화면: 선생님 폰에서 상점·벌점·매점·기록·여러 명, 원장님 설정, 등원 화면의 포인트 표시
async function pointsTest(browser) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbcp-e2e-pt-'));
  const app = createApp({ dataDir, staticDir: ROOT });
  const server = http.createServer(app.handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/`;
  const errors = [];
  const api = (page, method, url, body) => page.evaluate(([m, u, b]) => fetch(u, {
    method: m, headers: { 'Content-Type': 'application/json', 'X-SBCP': '1' }, body: b ? JSON.stringify(b) : undefined,
  }).then((r) => r.json()), [method, url, body]);
  try {
    // 준비: 원장님이 설정하고 학생 3명 등록 (API로)
    const ownerCtx = await browser.newContext();
    const owner = await ownerCtx.newPage();
    await owner.goto(base + 'api/health');
    await api(owner, 'POST', '/api/setup', { teacher: 'teach1', owner: 'owner1' });
    await api(owner, 'POST', '/api/import', { backup: { students: [
      { id: 11, no: '01', name: '김민준' }, { id: 12, no: '02', name: '이서연' }, { id: 13, no: '03', name: '박지훈' },
    ], attendance: {} } });

    const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });
    const phone = await phoneCtx.newPage();
    phone.on('pageerror', (e) => errors.push(`phone: ${e.message}`));
    phone.on('dialog', (d) => d.accept());
    await phone.goto(base);
    await phone.waitForFunction(() => window.NAS && NAS.isLoaded());
    assert.ok(await phone.isVisible('#tab-points'), '아래 메뉴에 포인트가 있다');

    // 폰은 "출결 확인"으로 시작하며 선생님 비밀번호를 묻는다. 한 번 넣으면 포인트도 바로 열린다
    await phone.waitForSelector('#nasLock.show');
    await phone.fill('#nasLockPw', 'teach1');
    await phone.click('#nasLockOk');
    await phone.waitForSelector('#screen-today.active');
    await phone.click('#tab-points');
    await phone.waitForSelector('#screen-points.active');
    assert.equal(await phone.isVisible('#nasLock.show'), false);
    await phone.waitForSelector('.pt-row');
    await shot(phone, '10-points-list');

    // 학생을 누르고 과제 완료 → 선생님 이름부터 고르게 한다
    await phone.click('.pt-row[data-sid="11"]');
    await phone.waitForSelector('#ptMov.show .pt-btn.plus');
    await shot(phone, '11-points-sheet');
    await phone.click('.pt-btn.plus:has-text("과제 완료")');
    await phone.waitForSelector('[data-t="매니저샘"]');
    await phone.click('[data-t="매니저샘"]');
    await phone.waitForFunction(() => DB.points.balances[11] && DB.points.balances[11].balance === 30);
    // 창은 열린 채로 남고, 이름을 기억해서 다음에는 바로 준다
    await phone.click('.pt-btn.plus:has-text("단어시험 만점")');
    await phone.waitForFunction(() => DB.points.balances[11].balance === 80);
    await phone.waitForSelector('#ptMov.show .pt-head .big');
    assert.match(await phone.textContent('#ptMov .pt-head .big'), /80/);

    // 벌점 직접 쓰기
    await phone.click('#ptMov [data-tab="minus"]');
    await phone.fill('#ptReason', '떠들기');
    await phone.fill('#ptAmount', '5');
    await phone.click('#ptCustomGo');
    await phone.waitForFunction(() => DB.points.balances[11].balance === 75);

    // 매점: 과자(100)는 모자라서 못 누른다
    await phone.click('#ptMov [data-tab="shop"]');
    assert.equal(await phone.isDisabled('[data-item]:has-text("과자 1봉지")'), true);
    await shot(phone, '12-points-shop');

    // 기록 → 방금 벌점 취소
    await phone.click('#ptMov [data-tab="log"]');
    await phone.waitForSelector('.pt-rec');
    await shot(phone, '13-points-log');
    await phone.click('.pt-rec:has-text("떠들기") button');
    await phone.waitForFunction(() => DB.points.balances[11].balance === 80);
    await phone.waitForSelector('.pt-rec.x:has-text("떠들기")');
    await phone.click('#ptClose');

    // 여러 명 한 번에 (매니저샘): 02, 03에 수업 태도 우수
    await phone.click('#ptMulti');
    await phone.click('.pt-row[data-sid="12"]');
    await phone.click('.pt-row[data-sid="13"]');
    assert.match(await phone.textContent('#ptDockText'), /2명/);
    await shot(phone, '14-points-multi');
    await phone.click('#ptDockGo');
    await phone.click('.pt-btn.plus:has-text("수업 태도 우수")');
    await phone.waitForFunction(() => DB.points.balances[12] && DB.points.balances[12].balance === 20 && DB.points.balances[13].balance === 20);

    // 하루 한도 (학생 1명당 300): 김민준은 이미 80 → 만점 50 × 5번째에 막힌다
    await phone.waitForSelector('#ptDock', { state: 'hidden' });   // 여러 명에게 준 뒤에는 고르기가 풀린다
    await phone.click('.pt-row[data-sid="11"]');
    for (let i = 0; i < 4; i++) {
      await phone.click('.pt-btn.plus:has-text("단어시험 만점")');
      await phone.waitForFunction((n) => DB.points.balances[11].balance === n, 80 + 50 * (i + 1));
    }
    await phone.click('.pt-btn.plus:has-text("단어시험 만점")');
    await phone.waitForFunction(() => /한도/.test(document.getElementById('toast').textContent));
    assert.equal(await phone.evaluate(() => DB.points.balances[11].balance), 280);
    // 이제 과자로 바꿀 수 있다
    await phone.click('#ptMov [data-tab="shop"]');
    await phone.click('[data-item]:has-text("과자 1봉지")');
    await phone.waitForFunction(() => DB.points.balances[11].balance === 180 && DB.points.balances[11].earned === 280);
    await phone.click('#ptClose');

    // 포인트 설정은 원장님 비밀번호
    await phone.click('#ptSettings');
    await phone.waitForSelector('#nasLock.show');
    assert.match(await phone.textContent('#nasLockTitle'), /원장님/);
    await phone.fill('#nasLockPw', 'owner1');
    await phone.click('#nasLockOk');
    await phone.waitForSelector('#psSave');
    await shot(phone, '15-points-settings');
    await phone.fill('#psAtt', '15');
    await phone.click('#psSave');
    await phone.waitForFunction(() => DB.points.config.settings.attendPoints === 15);

    // 학원 PC: 등원하면 포인트가 보인다
    const pcCtx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
    const pc = await pcCtx.newPage();
    pc.on('pageerror', (e) => errors.push(`pc: ${e.message}`));
    await pc.goto(base);
    await pc.waitForFunction(() => window.NAS && NAS.isLoaded());
    await pc.fill('#numInput', '01');
    await pc.waitForSelector('#recordMov.show');
    assert.match(await pc.textContent('#resultSub'), /포인트 195점 \(출석 \+15\)/);
    assert.match(await pc.textContent('#recStatus'), /포인트 195점/);
    await shot(pc, '16-checkin-points');
    // 학생 화면(비밀번호 없음)은 포인트 목록을 받지 않는다
    assert.equal(await pc.evaluate(() => DB.points), null);
    // 폰에 4초 안에 반영
    await phone.waitForFunction(() => DB.points.balances[11].balance === 195, null, { timeout: 8000 });

    assert.deepEqual(errors, []);
    console.log('✅ 포인트 화면 시험 통과');
    await ownerCtx.close(); await phoneCtx.close(); await pcCtx.close();
  } finally {
    await new Promise((r) => server.close(r));
    app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

// 선생님 폰 화면(3단계): 폰으로 열면 출결 확인부터, 학부모 연락처 전화·문자 버튼, 원장님이 연락처 입력
async function teacherScreenTest(browser) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbcp-e2e-td-'));
  const app = createApp({ dataDir, staticDir: ROOT });
  const server = http.createServer(app.handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/`;
  const errors = [];
  try {
    // 원장님 PC: 처음 설정 → 학생 등록(연락처 포함)
    const pcCtx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
    const pc = await pcCtx.newPage();
    pc.on('pageerror', (e) => errors.push(`pc: ${e.message}`));
    pc.on('dialog', (d) => d.accept());
    await pc.goto(base);
    await pc.waitForSelector('#nasSetup');
    await pc.fill('#nasSetT', 'teach1'); await pc.fill('#nasSetT2', 'teach1');
    await pc.fill('#nasSetO', 'owner1'); await pc.fill('#nasSetO2', 'owner1');
    await pc.click('#nasSetOk');
    await pc.waitForSelector('#nasSetup', { state: 'detached' });
    await pc.evaluate(() => goTab('students'));
    await pc.waitForSelector('#screen-students.active');
    await pc.click('.add-btn');
    await pc.fill('#mNo', '01'); await pc.fill('#mName', '김민준');
    await pc.fill('#mMom', '01012345678');
    assert.equal(await pc.inputValue('#mMom'), '010-1234-5678', '입력하면서 하이픈');
    assert.equal(await pc.isChecked('#mMomSms'), true, '엄마 문자 받기가 기본');
    await pc.fill('#mDad', '0109876');
    await pc.click('#addMov .mk');
    await pc.waitForFunction(() => /아빠 연락처/.test(document.getElementById('toast').textContent));
    await pc.fill('#mDad', '010-9876-5432');
    await shot(pc, '20-add-contact');
    await pc.click('#addMov .mk');
    await pc.waitForFunction(async () => (await (await fetch('/api/state')).json()).students.length === 1);
    await pc.click('.add-btn');
    await pc.fill('#mNo', '02'); await pc.fill('#mName', '이서연');
    await pc.click('#addMov .mk');
    await pc.waitForFunction(async () => (await (await fetch('/api/state')).json()).students.length === 2);
    // 수정 창에 연락처가 채워져 있다
    await pc.click('.stu-row:has-text("김민준") .stu-edit');
    assert.equal(await pc.inputValue('#eMom'), '010-1234-5678');
    assert.equal(await pc.inputValue('#eDad'), '010-9876-5432');
    assert.equal(await pc.isChecked('#eDadSms'), false);
    await pc.check('#eDadSms');
    await pc.click('#editMov .mk');
    await pc.waitForFunction(async () => (await (await fetch('/api/state')).json()).students.find((x) => x.no === '01').dadSms === true);
    // 등원 하나
    await pc.evaluate(() => goTab('home'));
    await pc.fill('#numInput', '01');
    await pc.waitForSelector('#recordMov.show');

    // 선생님 폰: 출결 확인 화면부터 (비밀번호 한 번)
    const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const phone = await phoneCtx.newPage();
    phone.on('pageerror', (e) => errors.push(`phone: ${e.message}`));
    await phone.goto(base);
    await phone.waitForSelector('#nasLock.show');
    await phone.fill('#nasLockPw', 'teach1');
    await phone.click('#nasLockOk');
    await phone.waitForSelector('#screen-today.active', { timeout: 8000 }).catch(async (e) => {
      console.log('DEBUG', errors, await phone.evaluate(() => ({ screen: document.querySelector('.screen.active').id,
        lock: document.getElementById('nasLock').className, err: document.getElementById('nasLockErr').textContent,
        title: document.getElementById('nasLockTitle').textContent, status: NAS.status() })));
      throw e;
    });
    assert.equal(await phone.isVisible('#tab-home'), false, '폰에서는 출결 데스크 메뉴를 숨긴다');
    await phone.waitForSelector('.td-row');
    assert.match(await phone.textContent('.td-row[data-sid]:has-text("김민준") .st'), /수업 중/);
    assert.match(await phone.textContent('.td-row:has-text("이서연") .st'), /미등원/);
    await shot(phone, '21-today-list');
    await phone.click('.td-pill[data-f="none"]');
    assert.equal(await phone.locator('.td-row').count(), 1);
    await phone.click('.td-pill[data-f="all"]');
    await phone.click('.td-row:has-text("김민준")');
    await phone.waitForSelector('#tdMov.show .td-contact');
    assert.equal(await phone.getAttribute('.td-contact:has-text("엄마") a[href^="tel:"]', 'href'), 'tel:01012345678');
    assert.equal(await phone.getAttribute('.td-contact:has-text("아빠") a[href^="sms:"]', 'href'), 'sms:01098765432');
    await shot(phone, '22-today-sheet');
    // 포인트 버튼 → 포인트 창
    await phone.click('#tdPoints');
    await phone.waitForSelector('#screen-points.active');
    await phone.waitForSelector('#ptMov.show .pt-head:has-text("김민준")');
    // 다시 열어도 비밀번호를 묻지 않는다 (폰은 기억)
    await phone.reload();
    await phone.waitForSelector('#screen-today.active');
    assert.equal(await phone.isVisible('#nasLock.show'), false);

    // 원장님 설정 화면의 주소 QR
    await pc.evaluate(() => { closeMov('recordMov'); goTab('settings'); });
    await pc.waitForSelector('#nasQr svg', { timeout: 10000 }).catch(async () => {
      // 원장님 접속이 풀렸으면 다시 넣는다
      await pc.fill('#nasLockPw', 'owner1'); await pc.click('#nasLockOk'); await pc.waitForSelector('#nasQr svg');
    });
    assert.match(await pc.textContent('#nasAddr'), /127\.0\.0\.1/);

    assert.deepEqual(errors, []);
    console.log('✅ 선생님 폰 화면 시험 통과');
    await pcCtx.close(); await phoneCtx.close();
  } finally {
    await new Promise((r) => server.close(r));
    app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

// 자동 문자 설정 화면(5단계): 흉내 낸 원장님 폰 앱과 연결 → 시험 발송 → 등원 문자
async function smsUiTest(browser) {
  const msgs = [];
  const phoneSrv = http.createServer((req, res) => {
    const send = (c, b) => { res.writeHead(c, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(b)); };
    if (req.url === '/health') return send(200, { status: 'pass', version: '1.79.4' });
    if (req.headers.authorization !== `Basic ${Buffer.from('sms:pw1234').toString('base64')}`) return send(401, {});
    if (req.method === 'GET') return send(200, req.url.includes('?') ? [] : { id: 'x', state: 'Delivered', recipients: [] });
    let body = ''; req.on('data', (c) => { body += c; });
    req.on('end', () => { msgs.push(JSON.parse(body)); send(202, { id: `m${msgs.length}`, state: 'Pending', recipients: [] }); });
  });
  await new Promise((r) => phoneSrv.listen(0, '127.0.0.1', r));
  const phonePort = phoneSrv.address().port;

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbcp-e2e-sms-'));
  const app = createApp({ dataDir, staticDir: ROOT });
  const tick = setInterval(app.smsTick, 500);
  const server = http.createServer(app.handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/`;
  const errors = [];
  try {
    const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
    const pc = await ctx.newPage();
    pc.on('pageerror', (e) => errors.push(e.message));
    pc.on('dialog', (d) => d.accept());
    await pc.goto(base);
    await pc.waitForSelector('#nasSetup');
    await pc.fill('#nasSetT', 'teach1'); await pc.fill('#nasSetT2', 'teach1');
    await pc.fill('#nasSetO', 'owner1'); await pc.fill('#nasSetO2', 'owner1');
    await pc.click('#nasSetOk');
    await pc.waitForSelector('#nasSetup', { state: 'detached' });
    await pc.evaluate(() => fetch('/api/import', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SBCP': '1' },
      body: JSON.stringify({ backup: { students: [{ id: 1, no: '01', name: '김민준' }], attendance: {}, settings: { academyName: '삼성영어 셀레나' } } }) }));
    await pc.evaluate(() => fetch('/api/collections/students', { method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-SBCP': '1' },
      body: JSON.stringify({ data: [{ id: 1, no: '01', name: '김민준', level: '', momPhone: '01012345678', momSms: true }] }) }));
    await pc.reload();
    await pc.waitForFunction(() => window.NAS && NAS.isLoaded());
    await pc.evaluate(() => goTab('settings'));
    await pc.waitForSelector('#nasSms');
    await pc.check('#smsOn');
    await pc.fill('#smsAddr', `127.0.0.1:${phonePort}`);
    await pc.fill('#smsUser', 'sms');
    await pc.fill('#smsPass', 'wrong');
    await pc.click('#smsCheck');
    await pc.waitForFunction(() => /아이디·비밀번호/.test(document.getElementById('toast').textContent));
    await pc.fill('#smsPass', 'pw1234');
    await pc.click('#smsCheck');
    await pc.waitForFunction(() => /연결됐습니다/.test(document.getElementById('toast').textContent));
    await pc.fill('#smsTestNo', '01011112222');
    await pc.click('#smsTest');
    await pc.waitForFunction(() => /보냄|전달됨/.test(document.getElementById('smsList').textContent), null, { timeout: 15000 });
    assert.deepEqual(msgs[0].phoneNumbers, ['+821011112222']);
    // 등원 → 약 12초 뒤 엄마에게
    await pc.evaluate(() => goTab('home'));
    await pc.fill('#numInput', '01');
    await pc.waitForSelector('#recordMov.show');
    const t0 = Date.now();
    while (msgs.length < 2 && Date.now() - t0 < 25000) await new Promise((r) => setTimeout(r, 300));
    assert.equal(msgs.length, 2);
    assert.ok(Date.now() - t0 > 9000, '취소 시간 동안은 보내지 않는다');
    assert.match(msgs[1].textMessage.text, /김민준 학생이 .*등원했습니다\.\n포인트 10점 \(출석 \+10\)/);
    await pc.evaluate(() => { closeMov('recordMov'); goTab('settings'); });
    await pc.waitForSelector('#nasLock.show, #smsList', { timeout: 10000 });
    if (await pc.isVisible('#nasLock.show')) { await pc.fill('#nasLockPw', 'owner1'); await pc.click('#nasLockOk'); }
    await pc.waitForFunction(() => /김민준 등원/.test(document.getElementById('smsList').textContent));
    await shot(pc, '30-sms-settings');
    assert.deepEqual(errors, []);
    console.log('✅ 자동 문자 화면 시험 통과');
    await ctx.close();
  } finally {
    clearInterval(tick);
    await new Promise((r) => server.close(r));
    phoneSrv.close();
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
    // ONLY=teacherScreenTest 처럼 하나만 돌릴 수 있다 (반복 확인용)
    const all = { nasTest, pointsTest, teacherScreenTest, smsUiTest, desktopTest };
    for (const [name, fn] of Object.entries(all)) {
      if (!process.env.ONLY || process.env.ONLY === name) await fn(browser);
    }
  } finally {
    await browser.close();
  }
})().catch((e) => { console.error(e); process.exit(1); });
