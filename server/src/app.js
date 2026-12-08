'use strict';
// NAS 서버: 화면 파일을 내주고, 출결 데이터를 API로 주고받는다.
// 외부 라이브러리 없이 Node 기본 모듈만 쓴다.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { open } = require('./db');
const { Store, UserError } = require('./store');
const { Auth, AuthError } = require('./auth');
const { Backups } = require('./backup');
const { Points } = require('./points');
const { Sms } = require('./sms');

const SERVER_VERSION = 'NAS 0.1';
const UNDO_MS = 10 * 1000;            // 학생 본인 취소(화면은 6초) + 여유
const BODY_LIMIT = 20 * 1024 * 1024;  // 백업 파일 불러오기용

// 화면에서 통째로 저장하는 묶음과, 저장에 필요한 권한
const COLLECTIONS = {
  students: 'owner',
  holidays: 'owner',
  settings: 'owner',
  // 지난주 리포트와 럭키 드로우는 지금 출결 데스크(학원 PC)가 비밀번호 없이 만든다.
  // AI 리포트를 서버로 옮기면(설계서 12절 6단계) 서버만 쓰도록 바꾼다.
  weekly: null,
  lucky: null,
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

function p2(n) { return String(n).padStart(2, '0'); }
function localDate(d) { return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`; }
function localTime(d) { return `${p2(d.getHours())}:${p2(d.getMinutes())}`; }
function stamp(d) { return `${localDate(d).replace(/-/g, '')}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`; }

// 비밀번호를 잊었을 때 (설계서 3-3): NAS 데이터 폴더에 RESET_PASSWORDS 라는 빈 파일을 넣고 프로그램을 다시 시작하면
// 두 비밀번호와 모든 접속만 지우고 "처음 설정" 화면이 다시 나온다. 출결·포인트 데이터는 그대로다.
// NAS 파일에 손댈 수 있는 사람(NAS 관리자)만 할 수 있다. 처리한 뒤 파일 이름을 바꿔 두어 다시 지우지 않는다.
const RESET_FILE = 'RESET_PASSWORDS';
function resetPasswordsIfAsked(db, dataDir) {
  const flag = path.join(dataDir, RESET_FILE);
  if (!fs.existsSync(flag)) return false;
  db.exec('DELETE FROM passwords; DELETE FROM sessions;');
  fs.renameSync(flag, path.join(dataDir, `${RESET_FILE}.done-${Date.now()}`));
  console.log('비밀번호를 초기화했습니다. 처음 설정 화면에서 새로 정해 주세요.');
  return true;
}

function createApp({ dataDir, staticDir, now = () => new Date(), authOpts = {}, backupKeepDays = 30, smsFetch }) {
  const { db } = open(dataDir);
  resetPasswordsIfAsked(db, dataDir);
  const store = new Store(db);
  const points = new Points(db, store);
  store.points = points;
  const sms = new Sms(db, store, points, { now: () => now().getTime(), fetchImpl: smsFetch || fetch });
  store.sms = sms;
  const auth = new Auth(db, { ...authOpts, now: () => now().getTime() });
  const backups = new Backups(db, dataDir, { keepDays: backupKeepDays, now });
  const undo = new Map();   // 토큰 → { date, sid, prev, expires }

  // ----- 도우미 -----

  function cookies(req) {
    const out = {};
    for (const part of String(req.headers.cookie || '').split(';')) {
      const i = part.indexOf('=');
      if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    }
    return out;
  }

  function setCookie(res, name, value, maxAgeSec) {
    const list = [].concat(res.getHeader('Set-Cookie') || []);
    const attrs = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Strict'];
    if (maxAgeSec != null) attrs.push(`Max-Age=${maxAgeSec}`);
    list.push(attrs.join('; '));
    res.setHeader('Set-Cookie', list);
  }

  function clientIp(req) {
    return req.socket.remoteAddress || 'unknown';
  }

  // 이 요청의 권한: owner(원장님) ⊃ teacher(선생님) ⊃ none
  function roleOf(req) {
    const c = cookies(req);
    const desk = c.sbcp_desk === '1';
    if (auth.touch(c.sbcp_o, 'owner')) return { role: 'owner', desk };
    if (auth.touch(c.sbcp_t, 'teacher', { desk })) return { role: 'teacher', desk };
    return { role: 'none', desk };
  }

  function allowed(have, need) {
    if (!need) return true;
    if (need === 'teacher') return have === 'teacher' || have === 'owner';
    return have === 'owner';
  }

  function send(res, status, body) {
    const data = JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(data),
    });
    res.end(data);
  }

  function readJson(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > BODY_LIMIT) {
          reject(new UserError('보낸 내용이 너무 큽니다.'));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        if (!chunks.length) return resolve({});
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^﻿/, '')));
        } catch {
          reject(new UserError('내용 형식(JSON)이 올바르지 않습니다.'));
        }
      });
      req.on('error', reject);
    });
  }

  function cleanUndo() {
    const t = now().getTime();
    for (const [k, v] of undo) if (v.expires < t) undo.delete(k);
  }

  // ----- API -----

  const routes = {
    'GET /api/health': () => ({ ok: true }),

    'GET /api/status': (req, ctx) => {
      const d = now();
      return {
        needsSetup: auth.needsSetup(),
        role: ctx.role,
        desk: ctx.desk,
        version: store.version(),
        serverVersion: SERVER_VERSION,
        today: localDate(d),
        time: localTime(d),
      };
    },

    'POST /api/setup': async (req, ctx, res) => {
      const b = await readJson(req);
      auth.setup(b.teacher, b.owner);
      // 처음 정한 사람은 원장님이므로 바로 원장님으로 들어가 있게 한다
      const token = auth.login('owner', b.owner, clientIp(req));
      setCookie(res, 'sbcp_o', token);
      return { ok: true };
    },

    'POST /api/login': async (req, ctx, res) => {
      const b = await readJson(req);
      const token = auth.login(b.role, b.password, clientIp(req));
      if (b.role === 'owner') setCookie(res, 'sbcp_o', token);
      else setCookie(res, 'sbcp_t', token, ctx.desk ? undefined : Math.floor(auth.opts.rememberMs / 1000));
      return { ok: true, role: b.role };
    },

    'POST /api/logout': async (req, ctx, res) => {
      const b = await readJson(req);
      const c = cookies(req);
      const which = b.role === 'owner' ? ['owner'] : b.role === 'teacher' ? ['teacher'] : ['owner', 'teacher'];
      if (which.includes('owner')) { auth.logout(c.sbcp_o); setCookie(res, 'sbcp_o', '', 0); }
      if (which.includes('teacher')) { auth.logout(c.sbcp_t); setCookie(res, 'sbcp_t', '', 0); }
      return { ok: true };
    },

    'POST /api/password': { need: 'owner', fn: async (req) => {
      const b = await readJson(req);
      auth.changePassword(b.role, b.password);
      return { ok: true };
    } },

    'POST /api/desk': { need: 'owner', fn: async (req, ctx, res) => {
      const b = await readJson(req);
      if (b.on) setCookie(res, 'sbcp_desk', '1', 10 * 365 * 24 * 60 * 60);
      else setCookie(res, 'sbcp_desk', '', 0);
      // 데스크로 바꾸면 이 기기에 기억된 선생님 접속도 푼다
      if (b.on) { auth.logout(cookies(req).sbcp_t); setCookie(res, 'sbcp_t', '', 0); }
      return { ok: true, desk: !!b.on };
    } },

    'GET /api/version': () => ({ version: store.version() }),

    'GET /api/state': (req, ctx) => {
      const teacher = allowed(ctx.role, 'teacher');
      const out = { ...store.state({ withContacts: teacher }), today: localDate(now()) };
      if (teacher) out.points = { balances: points.balances(), config: points.config() };
      return out;
    },

    'POST /api/attend': async (req) => {
      const b = await readJson(req);
      const d = now();
      const date = localDate(d); const time = localTime(d);
      points.runWeeklyBonus(date, time);   // 월요일 첫 등원 때 지난주 보너스가 먼저 들어가 있게
      const r = store.attend(b.no, date, time);
      if (r.kind === 'in') points.onCheckIn(r.student.id, date, time);
      if (r.kind === 'in' || r.kind === 'out') r.points = points.checkInSummary(r.student.id, date);
      if (r.kind === 'in' || r.kind === 'out') sms.onAttend(r.kind, r.student.id, date, time);   // 약 10초 뒤 확정
      if (r.kind === 'in' || r.kind === 'out') {
        cleanUndo();
        const token = crypto.randomBytes(16).toString('hex');
        undo.set(token, { date: r.date, sid: r.student.id, prev: r.prev, expires: d.getTime() + UNDO_MS });
        r.undoToken = token;
      }
      delete r.prev;
      return r;
    },

    'POST /api/attend/undo': async (req) => {
      const b = await readJson(req);
      cleanUndo();
      const u = undo.get(b.token);
      if (!u) throw new UserError('취소할 수 있는 시간이 지났습니다.');
      undo.delete(b.token);
      store.restoreAttendance(u.date, u.sid, u.prev);
      if (!u.prev) points.onAttendRemoved(u.sid, u.date, localTime(now()));
      sms.cancelHold(u.sid, u.date, [u.prev ? 'out' : 'in']);   // 취소되면 문자는 나가지 않는다
      return { ok: true };
    },

    'POST /api/attend/delete': { need: 'teacher', fn: async (req, ctx) => {
      const b = await readJson(req);
      const date = String(b.date || '');
      // 선생님은 오늘 기록만, 원장님은 지난 기록도 지울 수 있다
      if (ctx.role !== 'owner' && date !== localDate(now())) throw new AuthError('지난 날짜 기록은 원장님만 지울 수 있습니다.', 403);
      const field = b.field === 'outTime' ? 'outTime' : 'all';
      const ok = store.deleteAttendance(date, Number(b.sid), field);
      if (!ok) throw new UserError('지울 기록이 없습니다.');
      if (field === 'all') points.onAttendRemoved(Number(b.sid), date, localTime(now()));
      sms.cancelHold(Number(b.sid), date, field === 'all' ? ['in', 'out'] : ['out']);
      return { ok: true };
    } },

    // ----- 포인트 (설계서 9절) -----
    'GET /api/points': { need: 'teacher', fn: () => ({ balances: points.balances(), config: points.config() }) },

    'GET /api/points/records': { need: 'teacher', fn: (req) => {
      const q = new URL(req.url, 'http://x').searchParams;
      return { records: points.records({ studentId: q.get('student'), limit: q.get('limit') }) };
    } },

    'POST /api/points/give': { need: 'teacher', fn: async (req) => {
      const b = await readJson(req);
      const d = now();
      return points.give(b, localDate(d), localTime(d));
    } },

    'POST /api/points/redeem': { need: 'teacher', fn: async (req) => {
      const b = await readJson(req);
      const d = now();
      return points.redeem(b, localDate(d), localTime(d));
    } },

    'POST /api/points/cancel': { need: 'teacher', fn: async (req, ctx) => {
      const b = await readJson(req);
      const d = now();
      try {
        return points.cancel(b, ctx.role, localDate(d), localTime(d));
      } catch (e) {
        if (e.needOwner) throw Object.assign(new AuthError(e.message, 401), { need: 'owner' });
        throw e;
      }
    } },

    'PUT /api/points/config': { need: 'owner', fn: async (req) => {
      const b = await readJson(req);
      points.setConfig(b);
      return { ok: true, config: points.config() };
    } },

    // ----- 자동 문자 (설계서 5절) -----
    'GET /api/sms': { need: 'owner', fn: () => sms.summary() },

    'PUT /api/sms/config': { need: 'owner', fn: async (req) => ({ ok: true, config: sms.setConfig(await readJson(req)) }) },

    'POST /api/sms/check': { need: 'owner', fn: () => sms.check() },

    'POST /api/sms/discover': { need: 'owner', fn: () => sms.discover() },

    'POST /api/sms/test': { need: 'owner', fn: async (req) => {
      const b = await readJson(req);
      sms.enqueueTest(b.phone);
      sms.tick().catch((e) => console.error(e));
      return { ok: true };
    } },

    'POST /api/sms/retry': { need: 'owner', fn: () => ({ ok: true, count: sms.retryFailed() }) },

    'GET /api/backup': { need: 'owner', fn: () => {
      const d = now();
      return store.exportBackup(SERVER_VERSION, `${localDate(d)} ${localTime(d)}`);
    } },

    'GET /api/backups': { need: 'owner', fn: () => ({ list: backups.list() }) },

    'POST /api/import': { need: 'owner', fn: async (req) => {
      const b = await readJson(req);
      backups.beforeImport(stamp(now()));
      return { ok: true, ...store.importBackup(b.backup) };
    } },
  };

  async function handleApi(req, res, pathname) {
    sms.noteClient(req.socket.remoteAddress);   // 폰 찾기에 쓸 와이파이 대역
    const ctx = roleOf(req);
    if (req.method !== 'GET' && req.headers['x-sbcp'] !== '1') {
      return send(res, 403, { error: '허용되지 않은 요청입니다.' });
    }
    let route = routes[`${req.method} ${pathname}`];
    let need = null;
    let params = null;
    const m = /^\/api\/collections\/([a-z]+)$/.exec(pathname);
    if (!route && m && req.method === 'PUT' && Object.prototype.hasOwnProperty.call(COLLECTIONS, m[1])) {
      need = COLLECTIONS[m[1]];
      params = m[1];
      route = async (rq) => {
        const b = await readJson(rq);
        if (params === 'students') store.setStudents(b.data);
        else if (params === 'holidays') store.setHolidays(b.data);
        else store.setBlob(params, b.data);
        return { ok: true, version: store.version() };
      };
    }
    if (!route) return send(res, 404, { error: '없는 주소입니다.' });
    if (typeof route === 'object') { need = route.need; route = route.fn; }
    if (!auth.needsSetup() && need && !allowed(ctx.role, need)) {
      return send(res, 401, { error: need === 'owner' ? '원장님 비밀번호가 필요합니다.' : '선생님 비밀번호가 필요합니다.', need });
    }
    if (auth.needsSetup() && need) return send(res, 409, { error: '먼저 비밀번호를 정해 주세요.', needsSetup: true });
    try {
      const out = await route(req, ctx, res);
      send(res, 200, out);
    } catch (e) {
      if (e instanceof AuthError) return send(res, e.status, { error: e.message, need: e.need });
      if (e instanceof UserError) return send(res, 400, { error: e.message });
      console.error(e);
      send(res, 500, { error: '서버에서 문제가 생겼습니다.' });
    }
  }

  // ----- 화면 파일 -----

  const indexHtml = () => {
    const html = fs.readFileSync(path.join(staticDir, 'index.html'), 'utf8');
    const tag = '<script src="js/main.js"></script>';
    if (!html.includes(tag)) throw new Error('index.html에서 main.js 스크립트를 찾지 못했습니다.');
    const extra = ['qrcode.js', 'nas.js', 'nas-points.js', 'nas-teacher.js', 'nas-sms.js'].map((f) => `<script src="js/${f}"></script>`).join('\n');
    return html.replace(tag, `${extra}\n${tag}`);
  };

  function handleStatic(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: '허용되지 않은 요청입니다.' });
    const headers = { 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' };
    if (pathname === '/' || pathname === '/index.html') {
      const body = indexHtml();
      res.writeHead(200, { ...headers, 'Content-Type': MIME['.html'] });
      return res.end(req.method === 'HEAD' ? undefined : body);
    }
    // 화면에 필요한 폴더만 내준다 (docs, server, data 등은 내주지 않음)
    if (!/^\/(css|js)\/[A-Za-z0-9_.-]+$/.test(pathname)) return send(res, 404, { error: '없는 주소입니다.' });
    const file = path.join(staticDir, pathname);
    const type = MIME[path.extname(file)];
    if (!type || !fs.existsSync(file)) return send(res, 404, { error: '없는 주소입니다.' });
    res.writeHead(200, { ...headers, 'Content-Type': type });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  }

  function handler(req, res) {
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    } catch {
      return send(res, 400, { error: '주소가 올바르지 않습니다.' });
    }
    if (pathname.startsWith('/api/')) {
      handleApi(req, res, pathname).catch((e) => { console.error(e); send(res, 500, { error: '서버에서 문제가 생겼습니다.' }); });
      return;
    }
    handleStatic(req, res, pathname);
  }

  // 하루 한 번 자동 백업 (시작할 때와 매시간 확인)
  function dailyBackup() {
    try { backups.daily(localDate(now())); } catch (e) { console.error('자동 백업 실패:', e); }
    try { const d = now(); points.runWeeklyBonus(localDate(d), localTime(d)); } catch (e) { console.error('출석 보너스 계산 실패:', e); }
    try { auth.sweep(); } catch (e) { console.error(e); }
  }

  function smsTick() { return sms.tick().catch((e) => console.error('문자 처리 실패:', e)); }

  return { handler, store, auth, backups, points, sms, db, dailyBackup, smsTick, close: () => db.close() };
}

module.exports = { createApp, SERVER_VERSION };
