// AI 주간 리포트 (설계서 6절) — Claude 호출은 NAS 서버만 한다.
//   · API 키는 NAS 데이터(kv 'aiKey')에만 있다. 화면·백업 파일 어디에도 내려가지 않는다.
//   · 평소 Claude Haiku 5.5. 거절(refusal)·과부하(529)면 Claude Sonnet 5.5로 한 번 더 시도하고,
//     이때는 서버 측 자동 대체(fallbacks)도 켠다. (Haiku 요청에는 서버 측 대체가 없어 여기서 넘긴다)
//   · 지난주 리포트(보드용)는 평일 13:30에 만들고, 14:00에 빠진 것만 다시 시도한다.
//     NAS가 늘 켜져 있으므로 학원 PC 화면이 꺼져 있어도 만든다.
//   · 리포트 문장은 문자로 보내지 않는다.
import { kvGet, kvSet } from './db.js';
import { createWeekStats, buildReportData, isWeekendDate } from './weekstats.js';
import { today, nowHM } from './time.js';

export const CLAUDE = {
  url: 'https://api.anthropic.com/v1/messages',
  version: '2026-10-21',
  model: 'claude-haiku-5-5',          // 짧은 리포트 문장용, 가장 저렴
  backupModel: 'claude-sonnet-5-5',
  fallbackBeta: 'server-side-fallback-2026-07-01',
  effort: 'low',                      // 짧은 문장이라 깊게 생각할 필요가 없다
  maxTokens: 4000,                    // 생각 + 3~5문장에 넉넉한 값
  timeoutMs: 60000,
};
export const AUTO_SLOTS = ['13:30', '14:00'];
const KEEP_WEEKS = 8;
const HISTORY_MAX = 1000;
export const TONE_LABEL = { parent: '학부모 발송용', student: '학생 열람용', peer: '지난주 보드(자동)' };

// 판정은 코드가 끝냈다. AI는 문장만 쓴다.
export const REPORT_PROMPTS = {
  parent: [
    '너는 학원 원장을 돕는 주간 리포트 작성 조수다.',
    '주어진 출결 데이터를 3~5문장의 한국어 리포트로 작성한다.',
    '규칙:',
    '- 등급은 이미 정해져 있다. 절대 다시 판단하지 마라.',
    '- 숫자를 지어내지 마라. 주어진 값만 사용한다.',
    '- 학부모에게 보낼 글이므로 정중하고 따뜻한 톤으로 쓴다.',
    '- 질책하지 말고, 개선이 필요하면 격려로 마무리한다.',
    '- 주어진 정보에 없는 이름·사실을 지어내지 마라. 학생 이름은 입력된 값만 그대로 쓴다.',
  ].join('\n'),
  student: [
    '너는 학원 학생에게 이번 주 출결을 알려주는 조수다.',
    '주어진 출결 데이터를 3~5문장의 한국어 글로 작성한다.',
    '규칙:',
    '- 등급은 이미 정해져 있다. 절대 다시 판단하지 마라.',
    '- 숫자를 지어내지 마라. 주어진 값만 사용한다.',
    '- 학생 본인이 읽는 글이므로 친근한 말투로 쓴다.',
    '- 잘한 점을 먼저 말하고, 아쉬운 점은 짧게 덧붙인다.',
    '- 주어진 정보에 없는 이름·사실을 지어내지 마라. 학생 이름은 입력된 값만 그대로 쓴다.',
  ].join('\n'),
  peer: [
    "너는 학원 출결 게시판에 올라갈 '지난주 출결 한마디'를 쓰는 조수다.",
    '이 글은 학원 친구들이 서로 돌려 보는 공개 게시물이다.',
    '주어진 출결 데이터를 2~3문장의 한국어 글로 작성한다.',
    '규칙:',
    '- 등급은 이미 정해져 있다. 절대 다시 판단하지 마라.',
    '- 숫자를 지어내지 마라. 주어진 값만 사용한다.',
    '- 친구들이 함께 읽으므로 친근한 존댓말(~요)로 쓴다.',
    '- 잘한 점을 숫자로 구체적으로 칭찬하고, 이번 주 목표를 한 가지 응원으로 제시한다.',
    '- 다른 학생과 비교하거나 질책·망신을 주는 표현은 절대 쓰지 마라.',
    '- 주어진 정보에 없는 이름·사실을 지어내지 마라. 학생 이름은 입력된 값만 그대로 쓴다.',
  ].join('\n'),
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createAi(db, { changed = () => {}, log = console.log, fetchImpl = (...a) => fetch(...a), gapMs = 7000, rateWaitMs = 60000 } = {}) {
  const ws = createWeekStats(db);
  let running = false, timer = null, lastError = '';

  const key = () => String(kvGet(db, 'aiKey', '') || '');
  const weekly = () => {
    const w = kvGet(db, 'weekly', null);
    const out = w && typeof w === 'object' ? w : {};
    if (!out.reports || typeof out.reports !== 'object') out.reports = {};
    if (!out.tries || typeof out.tries !== 'object') out.tries = {};
    return out;
  };

  // ----- Claude 호출 -----
  // 한 모델에 한 번. 반환: { result: {ok, text|error, rateLimited}, retryWithBackup, reason }
  async function requestOnce(k, model, system, data, serverFallback) {
    const headers = { 'Content-Type': 'application/json', 'x-api-key': k, 'anthropic-version': CLAUDE.version };
    const body = {
      model, max_tokens: CLAUDE.maxTokens, output_config: { effort: CLAUDE.effort },
      system, messages: [{ role: 'user', content: data }],
    };
    if (serverFallback) { headers['anthropic-beta'] = CLAUDE.fallbackBeta; body.fallbacks = 'default'; }
    let res;
    try {
      res = await fetchImpl(CLAUDE.url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(CLAUDE.timeoutMs) });
    } catch (e) {
      if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) return { result: { ok: false, error: 'AI 응답이 늦어 중단했습니다. 잠시 후 다시 시도해 주세요.' } };
      return { result: { ok: false, offline: true, error: 'NAS가 인터넷(Claude)에 연결하지 못했습니다.' } };
    }
    // 외부 API의 원문 오류는 화면에 보이지 않는다 (키 일부가 섞일 수 있음). 상태 코드만 기록한다
    if (!res.ok) {
      log('⚠️ Claude HTTP 오류: ' + model + ' ' + res.status);
      if (res.status === 401 || res.status === 403) return { result: { ok: false, error: 'AI 키가 올바르지 않거나 사용할 수 없습니다. 설정 → AI 연결에서 키를 확인해 주세요.' } };
      if (res.status === 400) return { result: { ok: false, error: 'AI 요청이 거절되었습니다. 키의 크레딧(잔액)이 남아 있는지 확인해 주세요.' } };
      if (res.status === 429) return { result: { ok: false, rateLimited: true, error: 'AI 사용량이 많아 잠시 막혔습니다. 잠시 후 다시 시도해 주세요.' } };
      return { result: { ok: false, error: 'AI 서버가 혼잡합니다. 잠시 후 다시 시도해 주세요.' }, retryWithBackup: res.status === 529, reason: 'HTTP ' + res.status };
    }
    let json = null;
    try { json = await res.json(); } catch {}
    if (json && json.stop_reason === 'refusal') {
      log('⚠️ Claude 거절: ' + model + ' ' + ((json.stop_details && json.stop_details.category) || ''));
      return { result: { ok: false, error: 'AI가 이 문장 작성을 거절했습니다. 다시 시도해 주세요.' }, retryWithBackup: true, reason: 'refusal' };
    }
    const text = ((json && json.content) || []).filter((b) => b && b.type === 'text').map((b) => b.text || '').join('').trim();
    if (!text) return { result: { ok: false, error: '리포트를 생성하지 못했습니다.' } };
    return { result: { ok: true, text } };
  }

  async function callReport(data, tone, keyOverride) {
    const k = keyOverride || key();
    if (!k) return { ok: false, error: 'AI 키가 등록되지 않았습니다. 설정 → AI 연결에서 Claude API 키를 등록해 주세요.' };
    const system = REPORT_PROMPTS[tone] || REPORT_PROMPTS.parent;
    let r = await requestOnce(k, CLAUDE.model, system, data, false);
    if (r.retryWithBackup) {
      log('Claude 백업 모델로 다시 시도: ' + r.reason);
      r = await requestOnce(k, CLAUDE.backupModel, system, data, true);
    }
    return r.result;
  }

  // ----- 기록 (누적, 최근 1000건) · 재사용 (같은 조건이면 다시 부르지 않는다) -----
  function addHistory(st, tone, text) {
    const list = kvGet(db, 'reportHistory', []);
    list.unshift({
      at: today() + ' ' + nowHM(), no: st.student.no, name: st.student.name, tone,
      grade: st.grade, rate: st.rate, present: st.present, totalDays: st.totalDays,
      period: st.monday + ' ~ ' + st.lastDay, text,
    });
    kvSet(db, 'reportHistory', list.slice(0, HISTORY_MAX));
  }
  const cacheKey = (st, tone) => [st.student.id, st.monday, st.present, st.totalDays, st.streak, st.avgMinutes, st.grade, tone].join('|');
  function cacheGet(k) { return kvGet(db, 'reportCache', {})[k] || null; }
  function cachePut(k, text) {
    const c = kvGet(db, 'reportCache', {});
    const [sid] = k.split('|'), tone = k.split('|').pop();
    for (const old of Object.keys(c)) { const p = old.split('|'); if (p[0] === sid && p[p.length - 1] === tone) delete c[old]; }
    c[k] = text;
    kvSet(db, 'reportCache', c);
  }

  // ----- 리포트 화면: 이번 주 리포트 (선생님) -----
  async function generate({ sid, tone }) {
    tone = tone === 'student' ? 'student' : 'parent';
    const st = ws.stats(Number(sid), ws.thisWeekMonday());
    if (!st) return { ok: false, error: '학생을 찾을 수 없습니다.' };
    if (st.totalDays === 0) return { ok: false, info: true, error: '이번 주는 전체 휴원(운영일 0일)이라 리포트를 만들 출결이 없습니다.' };
    if (st.present === 0) return { ok: false, error: '이번 주 출결 기록이 없습니다. 출결 현황 기록을 확인해주세요.' };
    const ck = cacheKey(st, tone);
    const hit = cacheGet(ck);
    if (hit) return { ok: true, text: hit, cached: true };
    const r = await callReport(buildReportData(st), tone);
    if (!r.ok) return { ok: false, error: r.error };
    cachePut(ck, r.text);
    addHistory(st, tone, r.text);
    return { ok: true, text: r.text };
  }

  // ----- 지난주 리포트 자동 생성 -----
  function targets() {
    const mon = ws.lastWeekMonday();
    const made = weekly().reports[mon] || {};
    return db.prepare('SELECT id FROM students ORDER BY no').all().map((r) => r.id).filter((id) => {
      if (made[id]) return false;
      const st = ws.stats(id, mon);
      return st && st.totalDays > 0 && st.present > 0;
    });
  }
  function prune(w) {
    for (const k of ['reports', 'tries']) {
      const weeks = Object.keys(w[k]).sort();
      while (weeks.length > KEEP_WEEKS) delete w[k][weeks.shift()];
    }
  }

  async function runWeekly() {
    if (running) return { ok: false, error: '이미 만들고 있습니다.' };
    if (!key()) return { ok: false, error: 'AI 키가 등록되지 않았습니다.' };
    running = true; lastError = '';
    changed();
    const mon = ws.lastWeekMonday();
    let made = 0, failed = 0;
    try {
      const list = targets();
      for (let i = 0; i < list.length; i++) {
        if (i > 0) await sleep(gapMs);   // 분당 호출 수 제한(429)을 피해 간격을 둔다
        const st = ws.stats(list[i], mon);
        if (!st) continue;
        let r = await callReport(buildReportData(st), 'peer');
        if (r.rateLimited) { await sleep(rateWaitMs); r = await callReport(buildReportData(st), 'peer'); }
        if (r.ok) {
          const w = weekly();
          (w.reports[mon] ||= {})[st.student.id] = { text: r.text, at: today() + ' ' + nowHM() };
          kvSet(db, 'weekly', w);
          addHistory(st, 'peer', r.text);
          made++;
          changed();
        } else {
          failed++; lastError = r.error;
          if (r.offline) break;   // 인터넷이 안 되면 나머지도 실패한다. 다음 시도에 맡긴다
        }
      }
      const w = weekly(); prune(w); kvSet(db, 'weekly', w);
      log('지난주 리포트 생성: ' + made + '건' + (failed ? ', 실패 ' + failed + '건 (' + lastError + ')' : ''));
    } finally {
      running = false;
      changed();
    }
    return { ok: true, made, failed };
  }

  // 30초마다: 평일, 키가 있을 때, 지난 시각의 슬롯 중 아직 안 한 것을 하나 실행
  function tick() {
    if (running || !key()) return null;
    const td = today();
    if (isWeekendDate(td)) return null;
    const w = weekly(), mon = ws.thisWeekMonday(), t = nowHM();
    const tries = (w.tries[mon] ||= {});
    for (const slot of AUTO_SLOTS) {
      if (t >= slot && !tries[slot]) {
        tries[slot] = td + ' ' + t;   // 먼저 표시해 두어 중복 실행을 막는다
        kvSet(db, 'weekly', w);
        return runWeekly();
      }
    }
    return null;
  }

  // ----- 설정 (원장님) -----
  function status() {
    const k = key(), mon = ws.lastWeekMonday(), days = ws.weekDays(mon);
    const w = weekly();
    return {
      hasKey: !!k, keyTail: k ? k.slice(-4) : '', running, lastError,
      monday: mon, lastDay: days.length ? days[days.length - 1] : mon, operatingDays: days.length,
      made: Object.keys(w.reports[mon] || {}).length, remain: targets().length,
      slots: AUTO_SLOTS.map((s) => ({ slot: s, triedAt: (w.tries[ws.thisWeekMonday()] || {})[s] || null })),
    };
  }
  function saveKey(b) {
    const k = String((b && b.key) || '').trim().replace(/^["']|["']$/g, '');
    if (!k) { kvSet(db, 'aiKey', ''); lastError = ''; changed(); return { ok: true, hasKey: false }; }
    if (k.length < 20 || k.length > 300 || /\s/.test(k)) return { ok: false, error: '키 모양이 올바르지 않습니다. Claude 콘솔에서 복사한 키를 그대로 붙여 넣어 주세요.' };
    kvSet(db, 'aiKey', k); lastError = '';
    changed();
    if (timer) setTimeout(() => { try { const p = tick(); if (p && p.catch) p.catch(() => {}); } catch {} }, 500);   // 오늘 시각이 지났다면 바로 시작
    return { ok: true, hasKey: true };
  }
  async function testKey() {
    const r = await callReport('학생 이름: 테스트\n기간: 연결 테스트\n등급: 양호\n(연결 확인용입니다. 한 문장만 쓰세요.)', 'peer');
    if (r.ok) lastError = '';
    return r.ok ? { ok: true, text: r.text } : { ok: false, error: r.error };
  }

  function history() { return kvGet(db, 'reportHistory', []); }
  function clearHistory() { kvSet(db, 'reportHistory', []); return { ok: true }; }

  function start() {
    if (timer) return;
    timer = setInterval(() => { try { const p = tick(); if (p && p.catch) p.catch((e) => log('⚠️ 리포트 자동 생성 오류: ' + e.message)); } catch (e) { log('⚠️ 리포트 자동 생성 오류: ' + e.message); } }, 30000);
    setTimeout(() => { try { const p = tick(); if (p && p.catch) p.catch(() => {}); } catch {} }, 3000);
  }
  function stop() { if (timer) clearInterval(timer); timer = null; }

  return { callReport, generate, runWeekly, tick, status, saveKey, testKey, history, clearHistory, start, stop, isRunning: () => running };
}
