// 비밀번호 2종 (선생님 공용 / 원장님) — 설계서 3절
//
// 역할(role): 'public'(비밀번호 없음) < 'teacher' < 'admin'
//   - 원장님: 매번 비밀번호. 5분 동안 조작이 없으면 풀린다.
//   - 선생님 폰: 처음 한 번 비밀번호 → 그 기기에서 계속 기억 (쿠키 sbcp_t).
//   - 출결 데스크(학원 PC): 기억하지 않는다. 매번 비밀번호, 5분 뒤 다시 잠김.
// 비밀번호 원문은 어디에도 저장하지 않는다 (scrypt 해시).
import crypto from 'node:crypto';
import { kvGet, kvSet, kvDelete } from './db.js';

export const IDLE_MS = 5 * 60 * 1000;          // 자동 잠금 5분 (설계서 13절: 운영 후 조정)
const REMEMBER_MAX_AGE = 5 * 365 * 24 * 3600;  // 선생님 폰 기억: 사실상 무기한 (비밀번호를 바꾸면 풀림)
const MIN_PW = 4;

export const COOKIE = { session: 'sbcp_s', teacher: 'sbcp_t', desk: 'sbcp_d' };

// ----- 해시 -----
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(String(pw), salt, 32);
  return 'scrypt$' + salt.toString('hex') + '$' + h.toString('hex');
}
function checkPassword(pw, stored) {
  if (typeof stored !== 'string') return false;
  const [kind, saltHex, hashHex] = stored.split('$');
  if (kind !== 'scrypt' || !saltHex || !hashHex) return false;
  const h = crypto.scryptSync(String(pw), Buffer.from(saltHex, 'hex'), 32);
  const want = Buffer.from(hashHex, 'hex');
  return want.length === h.length && crypto.timingSafeEqual(h, want);
}
const tokenHash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const newToken = () => crypto.randomBytes(24).toString('base64url');

export function createAuth(db, { log = console.log, dataDir = null, fs = null } = {}) {
  const sessions = new Map();     // 토큰 → { role, exp }  (메모리. NAS를 다시 켜면 모두 잠김 — 의도)
  const fails = new Map();        // IP → { n, until }    (연달아 틀리면 잠시 막기)

  const auth = () => kvGet(db, 'auth', null);
  const needsSetup = () => { const a = auth(); return !(a && a.teacherHash && a.adminHash); };

  // ----- 처음 설치: 설치 코드 -----
  // 아무나 와이파이에 붙어 먼저 비밀번호를 정해 버리지 못하게, NAS 안에서만 볼 수 있는 코드를 요구한다.
  function setupCode() {
    if (process.env.SBCP_SETUP_CODE) return String(process.env.SBCP_SETUP_CODE);
    let code = kvGet(db, 'setupCode', null);
    if (!code) {
      code = String(crypto.randomInt(100000, 1000000));
      kvSet(db, 'setupCode', code);
    }
    return code;
  }
  function announceSetup() {
    if (!needsSetup()) return;
    const code = setupCode();
    log('==============================================');
    log(' 처음 설치: 비밀번호를 정해야 합니다.');
    log(' 브라우저로 접속하면 나오는 화면에 아래 설치 코드를 넣으세요.');
    log(' 설치 코드: ' + code);
    log('==============================================');
    if (dataDir && fs) {
      try { fs.writeFileSync(dataDir + '/setup-code.txt', '설치 코드: ' + code + '\n(비밀번호를 정하면 이 파일은 자동으로 지워집니다)\n'); } catch {}
    }
  }
  function setup({ code, teacherPassword, adminPassword }) {
    if (!needsSetup()) return { ok: false, status: 409, error: '이미 설치가 끝났습니다.' };
    if (String(code || '').trim() !== setupCode()) return { ok: false, status: 403, error: '설치 코드가 맞지 않습니다.' };
    const bad = pwProblem(teacherPassword) || pwProblem(adminPassword);
    if (bad) return { ok: false, status: 400, error: bad };
    if (teacherPassword === adminPassword) return { ok: false, status: 400, error: '선생님 비밀번호와 원장님 비밀번호는 서로 달라야 합니다.' };
    kvSet(db, 'auth', { teacherHash: hashPassword(teacherPassword), adminHash: hashPassword(adminPassword), teacherVersion: 1 });
    kvDelete(db, 'setupCode');
    if (dataDir && fs) { try { fs.unlinkSync(dataDir + '/setup-code.txt'); } catch {} }
    return { ok: true };
  }
  function pwProblem(pw) {
    if (typeof pw !== 'string' || pw.length < MIN_PW) return '비밀번호는 ' + MIN_PW + '자 이상이어야 합니다.';
    if (pw.length > 100) return '비밀번호가 너무 깁니다.';
    return null;
  }

  // 원장님 비밀번호를 잊었을 때 두 비밀번호를 지우고 설치 화면으로 돌아간다. 출결·포인트 데이터는 그대로다.
  //  ① 데이터 폴더에 RESET_PASSWORDS 라는 빈 파일을 만들고 다시 시작 (권장: 한 번만 처리하고 파일 이름을 바꿔 둔다)
  //  ② SBCP_RESET_PASSWORDS=1 로 한 번 켜기 (끄는 것을 잊으면 다시 시작할 때마다 지워지므로 주의)
  function resetIfRequested() {
    const flag = dataDir && fs ? dataDir + '/RESET_PASSWORDS' : null;
    const byFile = !!(flag && fs.existsSync(flag));
    if (process.env.SBCP_RESET_PASSWORDS !== '1' && !byFile) return false;
    kvDelete(db, 'auth');
    db.prepare('DELETE FROM teacher_devices').run();
    if (byFile) {
      try { fs.renameSync(flag, flag + '.done-' + Date.now()); } catch {}
      log('⚠️ RESET_PASSWORDS 파일 → 비밀번호를 지웠습니다. 설치 화면에서 새로 정해 주세요. (새 설치 코드는 setup-code.txt)');
    } else {
      log('⚠️ SBCP_RESET_PASSWORDS=1 → 비밀번호를 지웠습니다. 설치 화면에서 새로 정한 뒤, 이 설정을 꼭 지우고 다시 켜 주세요.');
    }
    return true;
  }

  // ----- 기기 확인 -----
  function isDesk(cookies) {
    const t = cookies[COOKIE.desk];
    return !!(t && db.prepare('SELECT 1 FROM desk_devices WHERE token_hash = ?').get(tokenHash(t)));
  }
  function rememberedTeacher(cookies) {
    const t = cookies[COOKIE.teacher];
    const a = auth();
    if (!t || !a) return false;
    const h = tokenHash(t);
    const row = db.prepare('SELECT teacher_version FROM teacher_devices WHERE token_hash = ?').get(h);
    if (!row || row.teacher_version !== a.teacherVersion) return false;
    db.prepare('UPDATE teacher_devices SET last_seen = ? WHERE token_hash = ?').run(new Date().toISOString(), h);
    return true;
  }
  function sessionRole(cookies, touch = true) {
    const t = cookies[COOKIE.session];
    const s = t && sessions.get(t);
    if (!s) return null;
    if (s.exp < Date.now()) { sessions.delete(t); return null; }
    if (touch) s.exp = Date.now() + IDLE_MS;     // 조작이 있으면 5분 연장
    return s.role;
  }

  // 요청 하나의 권한을 정한다
  function identify(cookies) {
    const desk = isDesk(cookies);
    const sr = sessionRole(cookies);
    let role = 'public';
    if (sr === 'admin') role = 'admin';
    else if (sr === 'teacher') role = 'teacher';
    else if (!desk && rememberedTeacher(cookies)) role = 'teacher';
    return { role, desk };
  }

  // ----- 잠금 풀기 -----
  function tooMany(ip) {
    const f = fails.get(ip);
    return f && f.until > Date.now() ? Math.ceil((f.until - Date.now()) / 1000) : 0;
  }
  function noteFail(ip) {
    const f = fails.get(ip) || { n: 0, until: 0 };
    f.n += 1;
    if (f.n >= 5) f.until = Date.now() + Math.min(600, 30 * 2 ** (f.n - 5)) * 1000;   // 30초, 60초, ... 최대 10분
    fails.set(ip, f);
  }

  // 반환: { ok, status, error, setCookies: [...] }
  function unlock({ role, password, remember }, cookies, ip) {
    if (needsSetup()) return { ok: false, status: 409, error: '먼저 처음 설치(비밀번호 정하기)를 해 주세요.' };
    const wait = tooMany(ip);
    if (wait) return { ok: false, status: 429, error: '비밀번호를 여러 번 틀렸습니다. ' + wait + '초 뒤에 다시 시도해 주세요.' };
    const a = auth();
    const want = role === 'admin' ? a.adminHash : role === 'teacher' ? a.teacherHash : null;
    if (!want) return { ok: false, status: 400, error: '잘못된 요청입니다.' };
    // 선생님 화면은 원장님 비밀번호로도 열린다
    const good = checkPassword(password, want) || (role === 'teacher' && checkPassword(password, a.adminHash));
    if (!good) { noteFail(ip); return { ok: false, status: 401, error: '비밀번호가 맞지 않습니다.' }; }
    fails.delete(ip);

    const setCookies = [];
    const desk = isDesk(cookies);
    if (role === 'teacher' && remember && !desk) {
      const t = newToken();
      const nowIso = new Date().toISOString();
      db.prepare('INSERT INTO teacher_devices (token_hash, teacher_version, created_at, last_seen) VALUES (?, ?, ?, ?)')
        .run(tokenHash(t), a.teacherVersion, nowIso, nowIso);
      setCookies.push(cookie(COOKIE.teacher, t, REMEMBER_MAX_AGE));
    } else {
      // 원장님, 또는 기억하지 않는 선생님(학원 PC): 5분짜리 세션
      const prev = sessionRole(cookies, false);
      const finalRole = prev === 'admin' ? 'admin' : role;   // 원장님으로 열려 있으면 그대로 둔다
      const t = newToken();
      sessions.set(t, { role: finalRole, exp: Date.now() + IDLE_MS });
      const old = cookies[COOKIE.session];
      if (old) sessions.delete(old);
      setCookies.push(cookie(COOKIE.session, t, null));
    }
    return { ok: true, setCookies };
  }

  // 화면을 닫거나 출결 화면으로 돌아갈 때: 5분짜리 세션을 끝낸다 (선생님 폰의 기억은 그대로)
  function lock(cookies) {
    const t = cookies[COOKIE.session];
    if (t) sessions.delete(t);
    return [cookie(COOKIE.session, '', 0)];
  }

  // 이 기기의 선생님 기억을 지운다 (폰에서 "이 기기에서 잠그기")
  function forget(cookies) {
    const t = cookies[COOKIE.teacher];
    if (t) db.prepare('DELETE FROM teacher_devices WHERE token_hash = ?').run(tokenHash(t));
    return [cookie(COOKIE.teacher, '', 0), ...lock(cookies)];
  }

  function changePassword({ which, password }) {
    const bad = pwProblem(password);
    if (bad) return { ok: false, status: 400, error: bad };
    const a = auth();
    if (which === 'teacher') {
      if (checkPassword(password, a.adminHash)) return { ok: false, status: 400, error: '원장님 비밀번호와 다르게 정해 주세요.' };
      a.teacherHash = hashPassword(password);
      a.teacherVersion = (a.teacherVersion || 1) + 1;        // 모든 선생님 폰의 기억이 풀린다
      db.prepare('DELETE FROM teacher_devices').run();
      for (const [t, s] of sessions) if (s.role === 'teacher') sessions.delete(t);
    } else if (which === 'admin') {
      if (checkPassword(password, a.teacherHash)) return { ok: false, status: 400, error: '선생님 비밀번호와 다르게 정해 주세요.' };
      a.adminHash = hashPassword(password);
    } else return { ok: false, status: 400, error: '잘못된 요청입니다.' };
    kvSet(db, 'auth', a);
    return { ok: true };
  }

  function setDesk(on, cookies) {
    const out = [];
    const cur = cookies[COOKIE.desk];
    if (cur) db.prepare('DELETE FROM desk_devices WHERE token_hash = ?').run(tokenHash(cur));
    if (on) {
      const t = newToken();
      db.prepare('INSERT INTO desk_devices (token_hash, created_at) VALUES (?, ?)').run(tokenHash(t), new Date().toISOString());
      out.push(cookie(COOKIE.desk, t, REMEMBER_MAX_AGE));
      out.push(...forget(cookies).filter((c) => c.startsWith(COOKIE.teacher + '=')));   // 데스크에는 선생님 기억을 남기지 않는다
    } else {
      out.push(cookie(COOKIE.desk, '', 0));
    }
    return out;
  }

  return { needsSetup, setup, announceSetup, resetIfRequested, identify, unlock, lock, forget, changePassword, setDesk };
}

function cookie(name, value, maxAge) {
  let c = name + '=' + encodeURIComponent(value) + '; Path=/; HttpOnly; SameSite=Strict';
  if (maxAge !== null && maxAge !== undefined) c += '; Max-Age=' + maxAge;
  return c;
}
