// 등·하원 자동 문자 (설계서 5절, 9-6절)
//
// 흐름
//   1. 등원·하원 체크 → sms_events 에 'hold'(보류)로 적는다. due_at = 체크 + 10초
//   2. 10초가 지나면 출결 기록이 그대로인지 확인한다. 학생이 6초 안에 취소했거나 선생님이 지웠으면 'canceled' (문자 없음)
//   3. 그대로면 확정 → 받을 번호(엄마·아빠 중 '문자 받기')마다 sms_queue 에 'pending'으로 넣는다.
//      문자 내용(포인트 숫자 포함)은 이 순간의 값으로 만든다.
//   4. 발송기(원장님 폰의 발송 앱)로 하나씩 보낸다. 폰이 없으면(학원 밖) 쌓아 두었다가 돌아오면 보낸다.
//      문자에 실제 체크 시각이 적혀 있으므로 늦게 가도 괜찮다. 단, 너무 오래된 것(EXPIRE_MS)은 보내지 않는다.
//   - 정정 문자는 보내지 않는다. 결석 문자도 없다.
//
// 발송기: 오픈소스 "SMS Gateway for Android"의 로컬 서버 모드 (학원 와이파이 안에서만, 외부 서버 안 거침)
//   POST {주소}/messages  (Basic 인증)  {"textMessage": {"text": "..."}, "phoneNumbers": ["+821012345678"]}
//   ※ 원장님 폰에서 실제로 시험하며 확인한다 (설계서 5-3절). 다른 앱으로 바꾸면 sendViaGateway만 고치면 된다.
import { kvGet, kvSet, tx } from './db.js';
import { HttpError } from './http.js';
import { now, fmtDate, fmtHM } from './time.js';

export const SMS_SCHEMA = `
CREATE TABLE IF NOT EXISTS sms_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  kind       TEXT    NOT NULL,              -- in(등원) / out(하원)
  date       TEXT    NOT NULL,
  time       TEXT    NOT NULL,              -- 실제 체크 시각 (문자에 적는 시각)
  due_at     INTEGER NOT NULL,              -- 확정할 때 (ms)
  state      TEXT    NOT NULL DEFAULT 'hold' -- hold / queued / canceled / norecipient
);
CREATE INDEX IF NOT EXISTS sms_events_state ON sms_events(state, due_at);
CREATE TABLE IF NOT EXISTS sms_queue (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id    INTEGER REFERENCES sms_events(id) ON DELETE CASCADE,
  student_id  INTEGER REFERENCES students(id) ON DELETE CASCADE,
  who         TEXT    NOT NULL,             -- 엄마 / 아빠 / 시험
  to_phone    TEXT    NOT NULL,
  body        TEXT    NOT NULL,
  status      TEXT    NOT NULL DEFAULT 'pending',  -- pending / sent / failed(오래돼서 포기) / canceled
  tries       INTEGER NOT NULL DEFAULT 0,
  next_try_at INTEGER NOT NULL,
  last_error  TEXT,
  created_at  INTEGER NOT NULL,
  sent_at     INTEGER
);
CREATE INDEX IF NOT EXISTS sms_queue_status ON sms_queue(status, next_try_at);
`;

export const CONFIRM_MS = 10_000;               // 6초 취소 + 여유
export const EXPIRE_MS = 12 * 60 * 60 * 1000;   // 12시간 넘게 못 보낸 문자는 보내지 않는다 (다음 날 아침에 어제 하원 문자가 가지 않게)
const BACKOFF_MS = [30_000, 60_000, 120_000, 300_000];   // 실패하면 30초, 1분, 2분, 이후 5분마다 다시

const DEF_CONFIG = { enabled: false, url: '', username: '', password: '' };

export function digits(p) { return String(p || '').replace(/\D/g, ''); }
const won = (n) => (n < 0 ? '−' : '') + Math.abs(n).toLocaleString('ko-KR');
const signed = (n) => (n > 0 ? '+' : n < 0 ? '−' : '') + Math.abs(n).toLocaleString('ko-KR');

// ----- 문자 내용 (5-1절 예시와 같은 모양) -----
export function buildBody({ academy, name, kind, date, time, balance, attendAdd, bonuses, todayMerit, todayDemerit }) {
  const [, m, d] = date.split('-').map(Number);
  const lines = ['[' + academy + '] ' + name + ' 학생이 ' + m + '월 ' + d + '일 ' + time + '에 ' + (kind === 'in' ? '등원' : '하원') + '했습니다.'];
  if (kind === 'in') {
    const extra = [];
    if (attendAdd) extra.push('출석 ' + signed(attendAdd));
    for (const b of bonuses || []) extra.push(b.reason + ' ' + signed(b.amount));
    lines.push('포인트 ' + won(balance) + '점' + (extra.length ? ' (' + extra.join(', ') + ')' : ''));
  } else {
    if (todayMerit && todayMerit.total) lines.push('오늘 상점 ' + signed(todayMerit.total) + ' (' + todayMerit.reasons.join(', ') + ')');
    if (todayDemerit && todayDemerit.total) lines.push('오늘 벌점 ' + signed(todayDemerit.total) + ' (' + todayDemerit.reasons.join(', ') + ')');
    lines.push('포인트 ' + won(balance) + '점');
  }
  return lines.join('\n');
}

// 실제 발송 (원장님 폰의 발송 앱 "SMS Gateway for Android", 로컬 서버 모드)
// 앱의 공개 API 명세(app/src/main/assets/api/swagger.json)대로 보낸다:
//   POST {주소}/messages  Basic 인증  { textMessage: { text }, phoneNumbers: ["+8210…"] }  → 202 { id, state }
// 옛 버전 앱이라 /messages가 없으면(404) 옛 주소 /message 로 한 번 더 보낸다.
export function gatewayBase(url) {
  let u = String(url || '').trim().replace(/\/+$/, '');
  if (u && !/^https?:\/\//i.test(u)) u = 'http://' + u;          // "172.30.1.23:8080"처럼 넣어도 된다
  if (u && !/:\d+$/.test(u.replace(/^https?:\/\//i, ''))) u += ':8080';   // 포트를 빼먹으면 앱 기본값 8080
  return u;
}
export function toE164(phone) { return '+82' + digits(phone).replace(/^0/, ''); }

export async function sendViaGateway(cfg, to, body) {
  const base = gatewayBase(cfg.url);
  if (!base) throw new Error('발송 앱 주소가 비어 있습니다.');
  const headers = {
    'Content-Type': 'application/json',
    Authorization: 'Basic ' + Buffer.from(cfg.username + ':' + cfg.password).toString('base64'),
  };
  const post = (path, payload) => fetch(base + path, { method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(10_000) });
  let res = await post('/messages', { textMessage: { text: body }, phoneNumbers: [toE164(to)] });
  if (res.status === 404) res = await post('/message', { message: body, phoneNumbers: [toE164(to)] });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(res.status === 401 || res.status === 403 ? '발송 앱 아이디·비밀번호가 맞지 않습니다.' : '발송 앱 응답 ' + res.status + (t ? ': ' + t.slice(0, 100) : ''));
  }
  return true;
}

export function createSms(db, { points, changed = () => {}, log = () => {}, send = sendViaGateway, academyName = () => (kvGet(db, 'settings', {}).academyName || '학원') } = {}) {
  db.exec(SMS_SCHEMA);
  const health = { lastOkAt: null, lastError: null, lastErrorAt: null };

  function config() { return Object.assign({}, DEF_CONFIG, kvGet(db, 'smsConfig', {})); }
  function configOut() {
    const c = config();
    return { enabled: c.enabled, url: c.url, username: c.username, hasPassword: !!c.password };
  }
  function saveConfig(b) {
    const cur = config();
    // "172.30.1.27:8080"처럼 http:// 없이 넣어도 받아서 정리해 둔다
    const url = gatewayBase(b.url);
    if (url && !/^https?:\/\/[^\s/]+:\d+$/.test(url)) throw new HttpError(400, '발송 앱 주소는 http://172.30.1.○○:8080 처럼 넣어 주세요.');
    const c = {
      enabled: !!b.enabled, url,
      username: String(b.username || '').trim().slice(0, 60),
      // 비밀번호 칸을 비워 두면 예전 비밀번호를 그대로 쓴다
      password: b.password ? String(b.password).slice(0, 120) : cur.password,
    };
    kvSet(db, 'smsConfig', c);
    changed();
    return { ok: true, config: configOut() };
  }
  const ready = (c) => c.enabled && c.url && c.username && c.password;

  // ----- 1. 체크할 때 -----
  function onAttend(sid, kind, date, time) {
    if (!config().enabled) return;
    db.prepare('INSERT INTO sms_events (student_id, kind, date, time, due_at) VALUES (?, ?, ?, ?, ?)')
      .run(sid, kind, date, time, now().getTime() + CONFIRM_MS);
  }

  // ----- 2~3. 10초 뒤 확정 -----
  function todaysPointsLine(sid, date) {
    const merit = { total: 0, reasons: [] }, demerit = { total: 0, reasons: [] };
    for (const r of points.todaysFor(sid, date)) {
      if (r.source !== 'manual' || r.kind === 'spend') continue;   // 출석 상점(등원 문자에서 이미 알림)·자동 보너스·매점은 빼고
      const t = r.kind === 'merit' ? merit : demerit;
      t.total += r.amount;
      if (!t.reasons.includes(r.reason)) t.reasons.push(r.reason);
    }
    return { merit, demerit };
  }
  function weekBonusesIfFirst(sid, date) {
    // 이번 주 첫 등원이면 지난주 향상·유지 보너스도 함께 알린다
    const d = new Date(date + 'T00:00:00');
    const mon = new Date(d); mon.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    const monday = fmtDate(mon);
    const earlier = db.prepare('SELECT 1 FROM attendance WHERE student_id = ? AND date >= ? AND date < ?').get(sid, monday, date);
    if (earlier) return [];
    return db.prepare(`SELECT reason, amount FROM points WHERE student_id = ? AND source IN ('improve','keep') AND canceled_at IS NULL
      AND date >= ? AND date <= ? ORDER BY source`).all(sid, monday, date).map((r) => ({ reason: r.reason, amount: Number(r.amount) }));
  }
  function confirmDue() {
    const t = now().getTime();
    const due = db.prepare("SELECT * FROM sms_events WHERE state = 'hold' AND due_at <= ? ORDER BY id").all(t);
    if (!due.length) return 0;
    const academy = String(academyName()).trim();
    let queued = 0;
    for (const ev of due) {
      tx(db, () => {
        const rec = db.prepare('SELECT in_time, out_time FROM attendance WHERE date = ? AND student_id = ?').get(ev.date, ev.student_id);
        const still = rec && (ev.kind === 'in' ? rec.in_time === ev.time : rec.out_time === ev.time);
        const s = db.prepare('SELECT * FROM students WHERE id = ?').get(ev.student_id);
        if (!still || !s) { db.prepare("UPDATE sms_events SET state = 'canceled' WHERE id = ?").run(ev.id); return; }
        const to = [];
        if (s.mom_sms && digits(s.mom_phone).length >= 9) to.push(['엄마', digits(s.mom_phone)]);
        if (s.dad_sms && digits(s.dad_phone).length >= 9 && digits(s.dad_phone) !== digits(s.mom_phone)) to.push(['아빠', digits(s.dad_phone)]);
        if (!to.length) { db.prepare("UPDATE sms_events SET state = 'norecipient' WHERE id = ?").run(ev.id); return; }
        const { balance } = points.balanceOf(s.id);
        let body;
        if (ev.kind === 'in') {
          const att = db.prepare(`SELECT amount FROM points WHERE student_id = ? AND source = 'attend' AND attend_date = ? AND canceled_at IS NULL`).get(s.id, ev.date);
          body = buildBody({ academy, name: s.name, kind: 'in', date: ev.date, time: ev.time, balance, attendAdd: att ? Number(att.amount) : 0, bonuses: weekBonusesIfFirst(s.id, ev.date) });
        } else {
          const tp = todaysPointsLine(s.id, ev.date);
          body = buildBody({ academy, name: s.name, kind: 'out', date: ev.date, time: ev.time, balance, todayMerit: tp.merit, todayDemerit: tp.demerit });
        }
        const ins = db.prepare('INSERT INTO sms_queue (event_id, student_id, who, to_phone, body, next_try_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
        for (const [who, phone] of to) { ins.run(ev.id, s.id, who, phone, body, t, t); queued++; }
        db.prepare("UPDATE sms_events SET state = 'queued' WHERE id = ?").run(ev.id);
      });
    }
    if (queued) changed();
    return queued;
  }

  // ----- 4. 보내기 -----
  let sending = false;
  async function sendPending() {
    if (sending) return 0;
    const c = config();
    if (!ready(c)) return 0;
    sending = true;
    let sent = 0;
    try {
      const t0 = now().getTime();
      // 너무 오래된 것은 포기
      const exp = db.prepare("UPDATE sms_queue SET status = 'failed', last_error = '12시간 안에 보내지 못해 보내지 않았습니다' WHERE status = 'pending' AND created_at < ?").run(t0 - EXPIRE_MS);
      if (exp.changes) changed();
      const rows = db.prepare("SELECT * FROM sms_queue WHERE status = 'pending' AND next_try_at <= ? ORDER BY id LIMIT 30").all(t0);
      for (const r of rows) {
        try {
          await send(c, r.to_phone, r.body);
          db.prepare("UPDATE sms_queue SET status = 'sent', sent_at = ?, tries = tries + 1, last_error = NULL WHERE id = ? AND status = 'pending'").run(now().getTime(), r.id);
          health.lastOkAt = now().getTime();
          sent++;
        } catch (e) {
          const msg = e && e.name === 'TimeoutError' ? '발송 앱이 응답하지 않습니다 (원장님 폰이 학원 와이파이에 없을 수 있음)'
            : e && e.cause && /ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT/.test(String(e.cause.code)) ? '원장님 폰에 연결할 수 없습니다 (학원 와이파이·발송 앱 확인)'
            : (e && e.message) || '알 수 없는 오류';
          const wait = BACKOFF_MS[Math.min(r.tries, BACKOFF_MS.length - 1)];
          db.prepare('UPDATE sms_queue SET tries = tries + 1, next_try_at = ?, last_error = ? WHERE id = ?').run(now().getTime() + wait, msg, r.id);
          health.lastError = msg; health.lastErrorAt = now().getTime();
          break;   // 폰이 없으면 나머지도 실패하므로 다음 차례에 다시
        }
      }
      if (sent) { changed(); log('문자 ' + sent + '건 보냄'); }
    } finally {
      sending = false;
    }
    return sent;
  }

  async function testSend(b) {
    const c = config();
    const to = digits(b.to);
    if (to.length < 9) throw new HttpError(400, '시험 문자를 받을 번호를 넣어 주세요.');
    if (!c.url || !c.username || !c.password) throw new HttpError(400, '발송 앱 주소·아이디·비밀번호를 먼저 저장해 주세요.');
    const academy = String(academyName()).trim();
    const n = now();
    const body = '[' + academy + '] 자동 문자 시험입니다. (' + fmtDate(n) + ' ' + fmtHM(n) + ')';
    try {
      await send(c, to, body);
      health.lastOkAt = now().getTime();
    } catch (e) {
      health.lastError = e.message; health.lastErrorAt = now().getTime();
      throw new HttpError(502, '시험 발송 실패: ' + (e.name === 'TimeoutError' || (e.cause && e.cause.code) ? '원장님 폰에 연결할 수 없습니다. 주소와 와이파이를 확인해 주세요.' : e.message));
    }
    const t = now().getTime();
    db.prepare("INSERT INTO sms_queue (who, to_phone, body, status, tries, next_try_at, created_at, sent_at) VALUES ('시험', ?, ?, 'sent', 1, ?, ?, ?)").run(to, body, t, t, t);
    changed();
    return { ok: true };
  }

  function retryFailed() {
    const r = db.prepare("UPDATE sms_queue SET status = 'pending', tries = 0, next_try_at = ?, created_at = ? WHERE status = 'failed'").run(now().getTime(), now().getTime());
    changed();
    return { ok: true, count: r.changes };
  }
  function cancelOne(id) {
    const r = db.prepare("UPDATE sms_queue SET status = 'canceled' WHERE id = ? AND status = 'pending'").run(id);
    if (!r.changes) throw new HttpError(409, '대기 중인 문자만 취소할 수 있습니다.');
    changed();
    return { ok: true };
  }

  function status() {
    const t = now().getTime();
    const dayStart = new Date(fmtDate(now()) + 'T00:00:00').getTime();
    const cnt = (sql, ...a) => Number(db.prepare(sql).get(...a).c);
    return {
      config: configOut(),
      counts: {
        hold: cnt("SELECT COUNT(*) c FROM sms_events WHERE state = 'hold'"),
        pending: cnt("SELECT COUNT(*) c FROM sms_queue WHERE status = 'pending'"),
        retrying: cnt("SELECT COUNT(*) c FROM sms_queue WHERE status = 'pending' AND tries > 0"),
        sentToday: cnt("SELECT COUNT(*) c FROM sms_queue WHERE status = 'sent' AND sent_at >= ?", dayStart),
        failed: cnt("SELECT COUNT(*) c FROM sms_queue WHERE status = 'failed'"),
      },
      health: { ...health },
      recent: db.prepare(`SELECT q.*, s.no, s.name FROM sms_queue q LEFT JOIN students s ON s.id = q.student_id ORDER BY q.id DESC LIMIT 40`).all()
        .map((r) => ({ id: r.id, no: r.no, name: r.name, who: r.who, to: r.to_phone, body: r.body, status: r.status, tries: r.tries,
          error: r.last_error, createdAt: r.created_at, sentAt: r.sent_at })),
      serverNow: t,
    };
  }

  // 주기 작업: 2초마다 확정 + 보내기
  let timer = null;
  function start() {
    if (timer) return;
    timer = setInterval(() => { try { confirmDue(); } catch (e) { log('⚠️ 문자 확정 오류: ' + e.message); } sendPending().catch((e) => log('⚠️ 문자 발송 오류: ' + e.message)); }, 2000);
    timer.unref?.();
  }
  function stop() { clearInterval(timer); timer = null; }

  return { config, configOut, saveConfig, onAttend, confirmDue, sendPending, testSend, retryFailed, cancelOne, status, start, stop };
}
