'use strict';
// 자동 문자 (설계서 5절, 9-6절)
// - 등원·하원이 확정되면(학생 본인 취소 시간이 지나면) "문자 받기"에 체크된 학부모 번호마다 한 건씩 대기열에 넣는다.
// - 대기열은 원장님 안드로이드 폰의 문자 발송 앱(SMS Gateway for Android, 로컬 서버 모드)으로 보낸다.
//     POST http://폰주소:8080/messages  (기본 인증)  { textMessage: { text }, phoneNumbers: ["+8210..."] }
//     GET  http://폰주소:8080/messages/{id}  → 상태 (Pending/Processed/Sent/Delivered/Failed)
//     GET  http://폰주소:8080/health  (인증 없음) → { status, version }
// - 폰이 와이파이에 없으면 쌓아 두었다가 돌아오면 보낸다. 폰 주소가 바뀌면 와이파이 안에서 다시 찾는다.
// - 발송 앱의 웹훅(폰 → NAS)은 정식판이 https만 허용해 쓰지 않는다. NAS가 폰을 찾아간다.

const { tx } = require('./db');
const { UserError } = require('./store');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sms_queue (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at  INTEGER NOT NULL,          -- ms
  student_id  INTEGER,
  kind        TEXT NOT NULL,             -- in / out / test
  attend_date TEXT,
  attend_time TEXT,
  phone       TEXT NOT NULL,             -- 01012345678
  who         TEXT NOT NULL DEFAULT '',  -- 엄마 / 아빠
  body        TEXT,                      -- 확정할 때 만든다
  status      TEXT NOT NULL,             -- hold / pending / sent / delivered / failed / canceled
  hold_until  INTEGER,
  tries       INTEGER NOT NULL DEFAULT 0,
  next_try    INTEGER,
  last_error  TEXT,
  gateway_id  TEXT,
  sent_at     INTEGER,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sms_queue_status ON sms_queue(status);
`;

const HOLD_MS = 12 * 1000;                 // 학생 본인 취소(화면 6초, 서버 10초)가 끝난 뒤 확정
const EXPIRE_MS = 24 * 60 * 60 * 1000;     // 하루가 지나도 못 보낸 문자는 실패로 둔다
const POLL_MS = 60 * 1000;                 // 보낸 문자의 전달 상태 확인 간격
const REQ_TIMEOUT = 10 * 1000;
const DEFAULT_CONFIG = { enabled: false, address: '', port: 8080, username: '', password: '' };

function p2(n) { return String(n).padStart(2, '0'); }
function num(n) { return Number(n).toLocaleString('ko-KR'); }
function e164(phone) { return `+82${String(phone).replace(/\D/g, '').replace(/^0/, '')}`; }

class Sms {
  constructor(db, store, points, { now = () => Date.now(), fetchImpl = fetch } = {}) {
    this.db = db;
    this.store = store;
    this.points = points;
    this.now = now;
    this.fetch = fetchImpl;
    this.running = null;
    this.lastPoll = 0;
    this.clients = new Map();   // 최근 접속한 기기 주소 → 시각 (폰 찾기에 쓸 와이파이 대역)
    this.status = { lastOk: null, lastError: null, lastErrorAt: null, discovering: false };
    db.exec(SCHEMA);
  }

  // ----- 설정 -----

  config() {
    const row = this.db.prepare("SELECT value FROM kv WHERE key = 'sms'").get();
    return { ...DEFAULT_CONFIG, ...(row ? JSON.parse(row.value) : {}) };
  }

  saveConfig(cfg) {
    this.db.prepare("INSERT INTO kv(key, value) VALUES ('sms', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(JSON.stringify(cfg));
  }

  // 화면에 보낼 설정: 비밀번호는 내보내지 않는다
  publicConfig() {
    const c = this.config();
    return { enabled: c.enabled, address: c.address, port: c.port, username: c.username, hasPassword: !!c.password };
  }

  setConfig(input) {
    const c = this.config();
    const port = Number(input.port || 8080);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UserError('포트 번호가 올바르지 않습니다.');
    const address = String(input.address || '').trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (address && !/^[A-Za-z0-9.-]+(:\d+)?$/.test(address)) throw new UserError('폰 주소는 192.168.0.23 같은 형식으로 써 주세요.');
    const next = {
      enabled: !!input.enabled,
      address,
      port,
      username: String(input.username || '').trim().slice(0, 100),
      // 비밀번호 칸을 비워 두면 기존 값을 쓴다
      password: input.password ? String(input.password).slice(0, 200) : c.password,
    };
    this.saveConfig(next);
    return this.publicConfig();
  }

  base(cfg = this.config()) {
    if (!cfg.address) return null;
    return `http://${cfg.address.includes(':') ? cfg.address : `${cfg.address}:${cfg.port}`}`;
  }

  // ----- 등·하원에 따라 대기열 넣기·빼기 -----

  recipients(sid) {
    const s = this.store.q.studentById.get(sid);
    if (!s) return [];
    const out = [];
    if (s.mom_sms && s.mom_phone) out.push(['엄마', s.mom_phone]);
    if (s.dad_sms && s.dad_phone && s.dad_phone !== s.mom_phone) out.push(['아빠', s.dad_phone]);
    return out;
  }

  onAttend(kind, sid, date, time) {
    if (!this.config().enabled) return 0;
    const now = this.now();
    const list = this.recipients(sid);
    const ins = this.db.prepare(
      "INSERT INTO sms_queue(created_at, student_id, kind, attend_date, attend_time, phone, who, status, hold_until, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'hold', ?, ?)",
    );
    for (const [who, phone] of list) ins.run(now, sid, kind, date, time, phone, who, now + HOLD_MS, now);
    return list.length;
  }

  // 확정 전(대기 중)인 문자만 취소한다. 이미 나간 문자는 정정하지 않는다 (설계서 5-2).
  cancelHold(sid, date, kinds) {
    const q = this.db.prepare(
      `UPDATE sms_queue SET status = 'canceled', updated_at = ? WHERE status = 'hold' AND student_id = ? AND attend_date = ? AND kind IN (${kinds.map(() => '?').join(',')})`,
    );
    return q.run(this.now(), sid, date, ...kinds).changes;
  }

  // ----- 문자 내용 (설계서 5-1, 9-6) -----

  buildBody(row) {
    const s = this.store.q.studentById.get(row.student_id);
    const academy = (this.store.blob('settings').academyName || '학원').trim();
    const name = s ? s.name : '학생';
    const [, m, d] = row.attend_date.split('-').map(Number);
    const head = `[${academy}] ${name} 학생이 ${m}월 ${d}일 ${row.attend_time}에 ${row.kind === 'in' ? '등원' : '하원'}했습니다.`;
    if (!this.points) return head;
    const lines = [head];
    const bal = this.points.balanceOf(row.student_id);
    if (row.kind === 'in') {
      const added = this.db.prepare(
        "SELECT reason, amount FROM point_records WHERE student_id = ? AND date = ? AND source IN ('attend', 'improve', 'keep') AND canceled_at IS NULL ORDER BY id",
      ).all(row.student_id, row.attend_date).map((a) => `${a.reason.replace(/ \(.*\)$/, '')} +${num(a.amount)}`);
      lines.push(`포인트 ${num(bal)}점${added.length ? ` (${added.join(', ')})` : ''}`);
    } else {
      // 오늘 직접 받은 상점·벌점. 출석·보너스는 등원 문자에서 알렸으므로 뺀다. 매점 교환은 적지 않는다.
      const recs = this.db.prepare(
        "SELECT kind, reason, amount FROM point_records WHERE student_id = ? AND date = ? AND source = 'manual' AND kind IN ('plus', 'minus') AND canceled_at IS NULL ORDER BY id",
      ).all(row.student_id, row.attend_date);
      for (const [k, label] of [['plus', '상점'], ['minus', '벌점']]) {
        const rs = recs.filter((r) => r.kind === k);
        if (!rs.length) continue;
        const sum = rs.reduce((a, r) => a + r.amount, 0);
        const reasons = [...new Set(rs.map((r) => r.reason))].join(', ');
        lines.push(`오늘 ${label} ${sum >= 0 ? '+' : '-'}${num(Math.abs(sum))} (${reasons})`);
      }
      lines.push(`포인트 ${num(bal)}점`);
    }
    return lines.join('\n');
  }

  // ----- 발송기와 통신 -----

  async call(method, url, body, cfg, timeout = REQ_TIMEOUT) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeout);
    try {
      const headers = { Accept: 'application/json' };
      if (cfg && (cfg.username || cfg.password)) {
        headers.Authorization = `Basic ${Buffer.from(`${cfg.username}:${cfg.password}`).toString('base64')}`;
      }
      if (body) headers['Content-Type'] = 'application/json';
      const res = await this.fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: ctl.signal });
      let data = null;
      try { data = await res.json(); } catch { /* 본문 없음 */ }
      return { status: res.status, data };
    } catch (e) {
      const err = new Error('폰에 연결하지 못했습니다');
      err.network = true;
      throw err;
    } finally {
      clearTimeout(t);
    }
  }

  async sendOne(row, cfg) {
    const base = this.base(cfg);
    if (!base) { const e = new Error('폰 주소가 아직 없습니다'); e.network = true; throw e; }
    const payload = { textMessage: { text: row.body }, phoneNumbers: [e164(row.phone)], withDeliveryReport: true };
    let r = await this.call('POST', `${base}/messages`, payload, cfg);
    // 옛 버전 앱은 /message 주소를 쓴다
    if (r.status === 404) r = await this.call('POST', `${base}/message`, payload, cfg);
    if (r.status === 401 || r.status === 403) {
      const e = new Error('발송 앱의 아이디·비밀번호가 맞지 않습니다');
      e.retry = true;
      throw e;
    }
    if (r.status >= 200 && r.status < 300) return r.data && r.data.id ? String(r.data.id) : '';
    const e = new Error(`발송 앱이 거절했습니다 (${r.status}${r.data && r.data.message ? `: ${r.data.message}` : ''})`);
    e.retry = r.status >= 500 || r.status === 429;
    throw e;
  }

  // 연결 확인: 폰이 응답하는지, 아이디·비밀번호가 맞는지
  async check(cfg = this.config(), timeout = REQ_TIMEOUT) {
    const base = this.base(cfg);
    if (!base) return { ok: false, error: '폰 주소를 넣거나 "자동으로 찾기"를 눌러 주세요.' };
    try {
      const h = await this.call('GET', `${base}/health`, null, null, timeout);
      if (!h.data || !h.data.status) return { ok: false, error: '그 주소에 문자 발송 앱이 없습니다.' };
      const a = await this.call('GET', `${base}/messages?limit=1`, null, cfg);
      if (a.status === 401 || a.status === 403) return { ok: false, error: '발송 앱은 찾았지만 아이디·비밀번호가 맞지 않습니다.' };
      if (a.status >= 400) return { ok: false, error: `발송 앱 응답 오류 (${a.status})` };
      return { ok: true, version: h.data.version || '', health: h.data.status };
    } catch (e) {
      return { ok: false, error: '폰에 연결하지 못했습니다. 폰이 학원 와이파이에 연결돼 있고 앱의 로컬 서버가 켜져 있는지 확인해 주세요.' };
    }
  }

  // ----- 폰 찾기 (설계서 2-1: 주소가 바뀌어도 사람이 손대지 않게) -----

  noteClient(ip) {
    const v4 = String(ip || '').replace(/^::ffff:/, '');
    if (!/^(10|127|172\.(1[6-9]|2\d|3[01])|192\.168)\./.test(v4)) return;
    this.clients.set(v4, this.now());
    if (this.clients.size > 50) this.clients.delete(this.clients.keys().next().value);
  }

  candidates(cfg) {
    const nets = new Set();
    const add = (ip) => { const m = /^(\d+\.\d+\.\d+)\.\d+$/.exec(ip || ''); if (m) nets.add(m[1]); };
    add(String(cfg.address || '').split(':')[0]);
    for (const ip of [...this.clients.keys()].reverse()) add(ip);
    const out = [];
    for (const net of nets) for (let i = 1; i < 255; i++) out.push(`${net}.${i}`);
    return out;
  }

  async discover() {
    if (this.status.discovering) return { ok: false, error: '이미 찾는 중입니다.' };
    this.status.discovering = true;
    try {
      const cfg = this.config();
      const hosts = this.candidates(cfg);
      if (!hosts.length) return { ok: false, error: '와이파이 대역을 아직 모릅니다. 폰 주소를 직접 넣어 주세요.' };
      let found = null;
      for (let i = 0; i < hosts.length && !found; i += 32) {
        const batch = hosts.slice(i, i + 32);
        // eslint-disable-next-line no-await-in-loop
        const res = await Promise.all(batch.map(async (h) => {
          const c = { ...cfg, address: `${h}:${cfg.port}` };
          const r = await this.check(c, 1500).catch(() => ({ ok: false }));   // 없는 주소는 빨리 넘긴다
          return r.ok ? c.address : null;
        }));
        found = res.find(Boolean) || null;
      }
      if (!found) return { ok: false, error: '와이파이 안에서 문자 발송 앱을 찾지 못했습니다.' };
      this.saveConfig({ ...cfg, address: found });
      return { ok: true, address: found };
    } finally {
      this.status.discovering = false;
    }
  }

  // ----- 대기열 처리 (2초마다) -----

  // 이미 처리 중이면 그 처리가 끝나기를 기다린다 (두 번 겹쳐 보내지 않게)
  tick() {
    if (!this.running) this.running = this.runTick().finally(() => { this.running = null; });
    return this.running;
  }

  async runTick() {
    try {
      const now = this.now();
      // 1) 취소 시간이 지난 문자를 확정: 이때의 포인트로 내용을 만든다
      const held = this.db.prepare("SELECT * FROM sms_queue WHERE status = 'hold' AND hold_until <= ?").all(now);
      if (held.length) {
        tx(this.db, () => {
          const up = this.db.prepare("UPDATE sms_queue SET status = 'pending', body = ?, next_try = ?, updated_at = ? WHERE id = ?");
          for (const row of held) up.run(this.buildBody(row), now, now, row.id);
        });
      }
      // 2) 너무 오래된 문자는 실패로
      this.db.prepare("UPDATE sms_queue SET status = 'failed', last_error = '하루 동안 보내지 못했습니다', updated_at = ? WHERE status = 'pending' AND created_at < ?")
        .run(now, now - EXPIRE_MS);
      // 3) 보내기 (한 번에 하나씩, 순서대로)
      const cfg = this.config();
      if (cfg.enabled) {
        const due = this.db.prepare("SELECT * FROM sms_queue WHERE status = 'pending' AND next_try <= ? ORDER BY id LIMIT 20").all(now);
        for (const row of due) {
          try {
            // eslint-disable-next-line no-await-in-loop
            const gid = await this.sendOne(row, this.config());
            this.db.prepare("UPDATE sms_queue SET status = 'sent', gateway_id = ?, sent_at = ?, tries = tries + 1, last_error = NULL, updated_at = ? WHERE id = ?")
              .run(gid, this.now(), this.now(), row.id);
            this.status.lastOk = this.now();
          } catch (e) {
            this.status.lastError = e.message;
            this.status.lastErrorAt = this.now();
            if (e.network || e.retry) {
              const wait = Math.min(5 * 60 * 1000, 15 * 1000 * 2 ** Math.min(row.tries, 5));
              this.db.prepare('UPDATE sms_queue SET tries = tries + 1, next_try = ?, last_error = ?, updated_at = ? WHERE id = ?')
                .run(this.now() + wait, e.message, this.now(), row.id);
              // 폰이 안 보이면 주소가 바뀌었을 수 있다 → 와이파이 안에서 찾아본다 (뒤에서)
              if (e.network && !this.status.discovering) this.discover().catch(() => {});
              break;   // 폰이 안 되면 나머지도 다음에
            }
            this.db.prepare("UPDATE sms_queue SET status = 'failed', tries = tries + 1, last_error = ?, updated_at = ? WHERE id = ?")
              .run(e.message, this.now(), row.id);
          }
        }
        // 4) 보낸 문자의 전달 상태 확인
        if (now - this.lastPoll >= POLL_MS) {
          this.lastPoll = now;
          await this.pollStates(cfg);
        }
      }
    } finally {
      /* 다음 tick에서 이어서 */
    }
  }

  async pollStates(cfg) {
    const base = this.base(cfg);
    if (!base) return;
    const rows = this.db.prepare("SELECT * FROM sms_queue WHERE status = 'sent' AND gateway_id IS NOT NULL AND gateway_id <> '' AND sent_at > ? LIMIT 50")
      .all(this.now() - 2 * 24 * 60 * 60 * 1000);
    for (const row of rows) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const r = await this.call('GET', `${base}/messages/${encodeURIComponent(row.gateway_id)}`, null, cfg);
        const st = r.data && r.data.state;
        if (st === 'Delivered') {
          this.db.prepare("UPDATE sms_queue SET status = 'delivered', updated_at = ? WHERE id = ?").run(this.now(), row.id);
        } else if (st === 'Failed') {
          const rec = (r.data.recipients || [])[0];
          this.db.prepare("UPDATE sms_queue SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?")
            .run(`통신사 전송 실패${rec && rec.error ? `: ${rec.error}` : ''}`, this.now(), row.id);
        }
      } catch { return; }
    }
  }

  // ----- 원장님 화면 -----

  enqueueTest(phone) {
    const digits = String(phone || '').replace(/\D/g, '');
    if (!/^0\d{8,10}$/.test(digits)) throw new UserError('받을 번호를 확인해 주세요.');
    const now = this.now();
    const academy = (this.store.blob('settings').academyName || '학원').trim();
    this.db.prepare(
      "INSERT INTO sms_queue(created_at, kind, phone, who, body, status, next_try, updated_at) VALUES (?, 'test', ?, '시험', ?, 'pending', ?, ?)",
    ).run(now, digits, `[${academy}] 출결 문자 시험 발송입니다.`, now, now);
  }

  retryFailed() {
    const now = this.now();
    return this.db.prepare("UPDATE sms_queue SET status = 'pending', next_try = ?, tries = 0, created_at = ?, updated_at = ? WHERE status = 'failed' AND updated_at > ?")
      .run(now, now, now, now - EXPIRE_MS).changes;
  }

  summary() {
    const now = this.now();
    const count = (sql, ...a) => this.db.prepare(sql).get(...a).n;
    const names = {};
    for (const s of this.store.students()) names[s.id] = s.name;
    const recent = this.db.prepare("SELECT * FROM sms_queue WHERE status <> 'canceled' ORDER BY id DESC LIMIT 30").all().map((r) => ({
      id: r.id, at: r.created_at, kind: r.kind, who: r.who, name: names[r.student_id] || (r.kind === 'test' ? '시험' : ''),
      phone: r.phone.replace(/^(\d{3})\d+(\d{4})$/, '$1-****-$2'), status: r.status, error: r.last_error, body: r.body,
    }));
    return {
      config: this.publicConfig(),
      waiting: count("SELECT COUNT(*) AS n FROM sms_queue WHERE status IN ('hold', 'pending')"),
      failed24h: count("SELECT COUNT(*) AS n FROM sms_queue WHERE status = 'failed' AND updated_at > ?", now - EXPIRE_MS),
      sentToday: count("SELECT COUNT(*) AS n FROM sms_queue WHERE status IN ('sent', 'delivered') AND sent_at > ?", now - 24 * 60 * 60 * 1000),
      lastOk: this.status.lastOk, lastError: this.status.lastError, lastErrorAt: this.status.lastErrorAt,
      discovering: this.status.discovering,
      recent,
    };
  }

  deleteForStudents(ids) {
    const del = this.db.prepare('DELETE FROM sms_queue WHERE student_id = ?');
    for (const id of ids) del.run(id);
  }
}

module.exports = { Sms, HOLD_MS, e164 };
