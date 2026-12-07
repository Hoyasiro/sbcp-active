'use strict';
// 비밀번호 2개(선생님 공용 / 원장님)와 접속 유지
// - 비밀번호는 원문이 아니라 scrypt 해시로만 저장한다.
// - 선생님 접속은 폰에서는 오래 기억하고, 출결 데스크(학원 PC)에서는 5분 동안 조작이 없으면 풀린다.
// - 원장님 접속은 어느 기기든 5분 동안 조작이 없으면 풀린다 (관리 메뉴는 "매번" 비밀번호).
// - 비밀번호를 바꾸면 그 역할의 모든 접속이 풀린다.

const crypto = require('node:crypto');

const ROLES = ['teacher', 'owner'];
const MIN_PASSWORD = 4;

const DEFAULTS = {
  idleMs: 5 * 60 * 1000,                       // 원장님, 출결 데스크의 선생님
  rememberMs: 180 * 24 * 60 * 60 * 1000,       // 선생님 폰
  maxFails: 5,                                 // 연달아 틀리면
  lockMs: 60 * 1000,                           // 이만큼 입력을 막는다
};

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 32);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function checkPassword(pw, stored) {
  const [kind, saltHex, hashHex] = String(stored).split('$');
  if (kind !== 'scrypt' || !saltHex || !hashHex) return false;
  const want = Buffer.from(hashHex, 'hex');
  const got = crypto.scryptSync(pw, Buffer.from(saltHex, 'hex'), want.length);
  return crypto.timingSafeEqual(want, got);
}

class Auth {
  constructor(db, opts = {}) {
    this.db = db;
    this.opts = { ...DEFAULTS, ...opts };
    this.now = opts.now || (() => Date.now());
    this.fails = new Map();   // 접속 주소 → { count, until }
  }

  needsSetup() {
    const n = this.db.prepare('SELECT COUNT(*) AS n FROM passwords').get().n;
    return n < ROLES.length;
  }

  setup(teacherPw, ownerPw) {
    if (!this.needsSetup()) throw new AuthError('이미 비밀번호가 정해져 있습니다.', 409);
    validateNew(teacherPw);
    validateNew(ownerPw);
    if (teacherPw === ownerPw) throw new AuthError('두 비밀번호는 서로 달라야 합니다.', 400);
    const ins = this.db.prepare('INSERT OR REPLACE INTO passwords(role, hash, generation) VALUES (?, ?, 1)');
    ins.run('teacher', hashPassword(teacherPw));
    ins.run('owner', hashPassword(ownerPw));
  }

  changePassword(role, pw) {
    if (!ROLES.includes(role)) throw new AuthError('알 수 없는 역할입니다.', 400);
    validateNew(pw);
    const other = this.db.prepare('SELECT hash FROM passwords WHERE role = ?').get(role === 'owner' ? 'teacher' : 'owner');
    if (other && checkPassword(pw, other.hash)) throw new AuthError('두 비밀번호는 서로 달라야 합니다.', 400);
    this.db.prepare('UPDATE passwords SET hash = ?, generation = generation + 1 WHERE role = ?').run(hashPassword(pw), role);
    this.db.prepare('DELETE FROM sessions WHERE role = ?').run(role);
  }

  // 맞으면 새 접속 토큰을 돌려준다
  login(role, pw, ip) {
    if (!ROLES.includes(role)) throw new AuthError('알 수 없는 역할입니다.', 400);
    const now = this.now();
    const f = this.fails.get(ip);
    if (f && f.until > now) {
      const sec = Math.ceil((f.until - now) / 1000);
      throw new AuthError(`비밀번호를 여러 번 틀려 잠시 막혔습니다. ${sec}초 뒤에 다시 해 주세요.`, 429);
    }
    const row = this.db.prepare('SELECT hash, generation FROM passwords WHERE role = ?').get(role);
    if (!row || !checkPassword(String(pw || ''), row.hash)) {
      const count = (f && f.until <= now && f.count >= this.opts.maxFails ? 0 : (f ? f.count : 0)) + 1;
      this.fails.set(ip, { count, until: count >= this.opts.maxFails ? now + this.opts.lockMs : 0 });
      throw new AuthError('비밀번호가 맞지 않습니다.', 401);
    }
    this.fails.delete(ip);
    const token = crypto.randomBytes(32).toString('hex');
    this.db.prepare('INSERT INTO sessions(token, role, generation, created_at, last_seen) VALUES (?, ?, ?, ?, ?)')
      .run(token, role, row.generation, now, now);
    return token;
  }

  logout(token) {
    if (token) this.db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
  }

  // 토큰이 살아 있으면 마지막 사용 시각을 갱신하고 true
  touch(token, role, { desk = false } = {}) {
    if (!token) return false;
    const s = this.db.prepare(
      'SELECT s.*, p.generation AS cur FROM sessions s JOIN passwords p ON p.role = s.role WHERE s.token = ? AND s.role = ?',
    ).get(token, role);
    if (!s) return false;
    const now = this.now();
    const limit = role === 'teacher' && !desk ? this.opts.rememberMs : this.opts.idleMs;
    if (s.generation !== s.cur || now - s.last_seen > limit) {
      this.logout(token);
      return false;
    }
    this.db.prepare('UPDATE sessions SET last_seen = ? WHERE token = ?').run(now, token);
    return true;
  }

  // 오래된 접속 기록 정리
  sweep() {
    const cutoff = this.now() - this.opts.rememberMs;
    this.db.prepare('DELETE FROM sessions WHERE last_seen < ?').run(cutoff);
  }
}

class AuthError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

function validateNew(pw) {
  if (typeof pw !== 'string' || pw.length < MIN_PASSWORD) {
    throw new AuthError(`비밀번호는 ${MIN_PASSWORD}자 이상이어야 합니다.`, 400);
  }
  if (pw.length > 100) throw new AuthError('비밀번호가 너무 깁니다.', 400);
}

module.exports = { Auth, AuthError, ROLES, hashPassword, checkPassword };
