// 이벤트 관리 — 럭키 드로우 (설계서 7절)
// 원장님이 설정 화면에서 진행 날짜·당첨 인원·상품·제외 학생·재인쇄 기한을 정한다.
// 흐름 (지금과 같음):
//   진행일 0시 — NAS가 몰래 당첨자를 뽑아 둔다 (누구에게도 보이지 않음. 원장님 화면에도 이름은 안 나온다)
//   그날 당첨 학생이 등원하면 처음 공개 → 화면 팡파레 + 등원 팝업 안내
//   원장님이 상품을 준 뒤 '수여 완료' 표시 → 저녁에 명단 인쇄 (재인쇄 기한까지)
//   그날 등원하지 않은 당첨자는 공개되지 않는다 (무효)
// 추첨 대상: 진행일이 속한 달에, 진행일 전까지 한 번 이상 등원한 학생 중 제외 학생을 뺀 전원
import crypto from 'node:crypto';
import { kvGet, kvSet } from './db.js';
import { today, nowHM, isDate } from './time.js';
import { HttpError } from './http.js';

const DEF = { enabled: false, date: '', count: 5, prize: '', exclude: [], reprintUntil: '' };

export function createEvents(db, { changed = () => {}, log = console.log } = {}) {
  function config() {
    const c = Object.assign({}, DEF, kvGet(db, 'luckyConfig', {}));
    c.exclude = Array.isArray(c.exclude) ? c.exclude.map(Number).filter(Number.isFinite) : [];
    return c;
  }
  function saveConfig(b) {
    b = b || {};
    const c = config();
    const enabled = !!b.enabled;
    const date = String(b.date || '');
    const count = Math.round(Number(b.count));
    const prize = String(b.prize || '').trim().slice(0, 40);
    const reprintUntil = String(b.reprintUntil || '');
    if (enabled || date) {
      if (!isDate(date)) throw new HttpError(400, '진행 날짜를 골라 주세요.');
      if (!Number.isFinite(count) || count < 1 || count > 50) throw new HttpError(400, '당첨 인원은 1~50명으로 정해 주세요.');
      if (!prize) throw new HttpError(400, '상품을 적어 주세요.');
      if (reprintUntil && (!isDate(reprintUntil) || reprintUntil < date)) throw new HttpError(400, '명단 재인쇄 기한은 진행 날짜와 같거나 뒤여야 합니다.');
    }
    const ids = new Set(db.prepare('SELECT id FROM students').all().map((r) => r.id));
    const exclude = (Array.isArray(b.exclude) ? b.exclude : []).map(Number).filter((id) => ids.has(id));
    const st = drawState(c.date);
    // 이미 뽑은 뒤에는 그날의 인원·제외 학생을 바꿔도 다시 뽑지 않는다 (공정성). 날짜를 바꾸면 새 이벤트다.
    const next = { enabled, date, count: Number.isFinite(count) && count > 0 ? count : DEF.count, prize, exclude: [...new Set(exclude)], reprintUntil: reprintUntil || date };
    kvSet(db, 'luckyConfig', next);
    log('이벤트 설정 저장: ' + (enabled ? date + ' ' + next.count + '명' : '꺼짐'));
    changed();
    draw();
    return { ok: true, alreadyDrawn: !!(st && st.winners && date === c.date) };
  }

  const all = () => { const v = kvGet(db, 'lucky', {}); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; };
  function drawState(date) { return date ? (all()[date] || null) : null; }
  function saveState(date, st) { const a = all(); a[date] = st; kvSet(db, 'lucky', a); }

  const isToday = () => { const c = config(); return !!(c.enabled && c.date && c.date === today()); };

  function eligible(c) {
    const month = c.date.slice(0, 7);
    const ex = new Set(c.exclude);
    return db.prepare(`SELECT DISTINCT a.student_id id FROM attendance a JOIN students s ON s.id = a.student_id
      WHERE a.date >= ? AND a.date < ? AND a.in_time IS NOT NULL ORDER BY a.student_id`)
      .all(month + '-01', c.date).map((r) => r.id).filter((id) => !ex.has(id));
  }

  // 공정한 무작위 (암호 난수, Fisher–Yates)
  function pick(list, k) {
    const a = list.slice();
    for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
    return a.slice(0, k);
  }

  // 진행일에 아직 안 뽑았으면 몰래 뽑는다 (1분마다·등원 때 부른다)
  function draw() {
    if (!isToday()) return false;
    const c = config();
    const st = drawState(c.date) || {};
    if (st.winners) return false;
    const pool = eligible(c);
    if (!pool.length) return false;
    saveState(c.date, { winners: pick(pool, c.count).map((id) => ({ id, revealedAt: null, given: false })), drawnAt: today() + ' ' + nowHM(), poolSize: pool.length });
    log('이벤트 추첨 완료 (대상 ' + pool.length + '명 중 ' + Math.min(c.count, pool.length) + '명, 비공개)');
    return true;
  }

  // 등원 때. 공개 안 된 당첨자면 지금 공개하고 화면에 띄울 내용을 돌려준다
  function onCheckIn(sid) {
    if (!isToday()) return null;
    draw();
    const c = config(), st = drawState(c.date);
    const w = st && st.winners && st.winners.find((x) => x.id === sid);
    if (!w || w.revealedAt) return null;
    const s = db.prepare('SELECT no, name FROM students WHERE id = ?').get(sid);
    if (!s) return null;
    Object.assign(w, { revealedAt: nowHM(), no: s.no, name: s.name, given: false });   // 게시용 명단을 위해 그 순간의 번호·이름을 남긴다
    saveState(c.date, st);
    return { prize: c.prize, label: monthLabel(c.date) };
  }
  // 잘못 누른 등원을 취소하면 공개도 되돌린다
  function onCheckInRemoved(sid, date) {
    const c = config();
    if (!c.date || date !== c.date) return;
    const st = drawState(c.date);
    const w = st && st.winners && st.winners.find((x) => x.id === sid);
    if (!w || !w.revealedAt) return;
    w.revealedAt = null; w.given = false; delete w.no; delete w.name;
    saveState(c.date, st);
  }
  function setGiven(sid, given) {
    const c = config(), st = drawState(c.date);
    const w = st && st.winners && st.winners.find((x) => x.id === Number(sid));
    if (!w || !w.revealedAt) throw new HttpError(404, '공개된 당첨자가 아닙니다.');
    w.given = !!given;
    saveState(c.date, st);
    changed();
    return { ok: true };
  }

  const monthLabel = (d) => (d ? Number(d.slice(5, 7)) + '월' : '');

  // 화면용. 당첨자는 공개된 사람만 내려간다 (누구의 화면에도 미리 보이지 않게)
  function stateOut(role) {
    const c = config(), st = drawState(c.date) || {};
    const revealed = (st.winners || []).filter((w) => w.revealedAt)
      .sort((a, b) => (a.revealedAt < b.revealedAt ? -1 : 1))
      .map((w) => ({ id: w.id, no: w.no, name: w.name, given: !!w.given, revealedAt: w.revealedAt }));
    const td = today();
    const out = {
      enabled: c.enabled, date: c.date, count: c.count, prize: c.prize, reprintUntil: c.reprintUntil,
      label: monthLabel(c.date), today: isToday(),
      total: (st.winners || []).length || c.count,
      revealed,
      canPrint: !!(revealed.length && c.date && td >= c.date && td <= (c.reprintUntil || c.date)),
    };
    if (role === 'admin') {
      out.exclude = c.exclude;
      out.drawn = !!st.winners;
      out.drawnAt = st.drawnAt || null;
      out.poolSize = st.poolSize || null;
      out.eligibleNow = c.date ? eligible(c).length : 0;
    }
    return out;
  }

  function exportAll() { return { lucky: all(), luckyConfig: config() }; }
  function importAll(obj) {
    kvSet(db, 'lucky', obj.lucky && typeof obj.lucky === 'object' && !Array.isArray(obj.lucky) ? obj.lucky : {});
    if (obj.luckyConfig && typeof obj.luckyConfig === 'object') {
      const c = Object.assign({}, DEF, obj.luckyConfig);
      kvSet(db, 'luckyConfig', { enabled: !!c.enabled, date: isDate(c.date) ? c.date : '', count: Math.max(1, Math.min(50, Math.round(Number(c.count)) || DEF.count)),
        prize: String(c.prize || '').slice(0, 40), exclude: Array.isArray(c.exclude) ? c.exclude.map(Number).filter(Number.isFinite) : [],
        reprintUntil: isDate(c.reprintUntil) ? c.reprintUntil : '' });
    }
  }

  let timer = null;
  function start() {
    if (timer) return;
    timer = setInterval(() => { try { if (draw()) changed(); } catch (e) { log('⚠️ 이벤트 추첨 오류: ' + e.message); } }, 60000);
    try { draw(); } catch {}
  }
  function stop() { if (timer) clearInterval(timer); timer = null; }

  return { config, saveConfig, draw, onCheckIn, onCheckInRemoved, setGiven, stateOut, isToday, exportAll, importAll, start, stop };
}
