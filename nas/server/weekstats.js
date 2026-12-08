// 주간 출결 집계 — 화면(main.js)의 weeklyStats와 같은 규칙을 서버에서 계산한다.
// AI 리포트는 NAS가 만들므로, AI에게 넘길 숫자도 NAS가 직접 센다 (기기가 보낸 숫자를 믿지 않는다).
//   운영일 = 월~금 중 휴원일이 아닌 날
//   등급   = 출석률 100 최고 / 80 양호 / 60 보통 / 그 아래 주의
import { fmtDate, today } from './time.js';

const addDays = (ds, n) => { const d = new Date(ds + 'T00:00:00'); d.setDate(d.getDate() + n); return fmtDate(d); };
const dow = (ds) => new Date(ds + 'T00:00:00').getDay();

export function isWeekendDate(ds) { const d = dow(ds); return d === 0 || d === 6; }

export function weekStartOf(ds) {
  const d = dow(ds);
  return addDays(ds, d === 0 ? -6 : 1 - d);
}

export function gradeOf(rate) {
  if (rate >= 100) return '최고';
  if (rate >= 80) return '양호';
  if (rate >= 60) return '보통';
  return '주의';
}

function minutesBetween(a, b) {
  if (!a || !b) return 0;
  const [ah, am] = a.split(':').map(Number), [bh, bm] = b.split(':').map(Number);
  return Math.max(0, bh * 60 + bm - (ah * 60 + am));
}

export function createWeekStats(db) {
  function calendar() {
    const hol = new Set(db.prepare('SELECT date FROM holidays').all().map((r) => r.date));
    const isOp = (ds) => !isWeekendDate(ds) && !hol.has(ds);
    const prevOp = (ds) => {
      let d = ds;
      for (let i = 0; i < 60; i++) { d = addDays(d, -1); if (isOp(d)) return d; }
      return d;
    };
    const weekDays = (mon) => { const out = []; for (let i = 0; i < 5; i++) { const d = addDays(mon, i); if (isOp(d)) out.push(d); } return out; };
    return { isOp, prevOp, weekDays };
  }

  // monday: 그 주의 월요일. 지난주면 "그 주가 끝났을 때"의 연속 기록, 이번 주면 지금의 연속 기록
  function stats(sid, monday) {
    const cal = calendar();
    const s = db.prepare('SELECT id, no, name, level FROM students WHERE id = ?').get(sid);
    if (!s) return null;
    const rows = db.prepare('SELECT date, in_time, out_time FROM attendance WHERE student_id = ? ORDER BY date').all(sid);
    const byDate = new Map(rows.map((r) => [r.date, r]));
    const days = cal.weekDays(monday);
    let present = 0, noCheckout = 0;
    const mins = [];
    for (const d of days) {
      const r = byDate.get(d);
      if (r && r.in_time) {
        present++;
        if (r.out_time) mins.push(minutesBetween(r.in_time, r.out_time));
        else { mins.push(0); noCheckout++; }
      }
    }
    // 연속 기록 (화면의 recalcStatsForStudent와 같은 방식)
    let cur = 0, best = 0, last = null;
    for (const r of rows) {
      if (!r.in_time) continue;
      cur = byDate.has(cal.prevOp(r.date)) ? cur + 1 : 1;
      if (cur > best) best = cur;
      last = r.date;
    }
    const td = today();
    let streak;
    if (monday < weekStartOf(td)) {
      const end = days.length ? days[days.length - 1] : monday;
      let d = cal.isOp(end) ? end : cal.prevOp(end);
      streak = 0;
      for (let i = 0; i < 400 && byDate.has(d); i++) { streak++; d = cal.prevOp(d); }
    } else {
      streak = !last ? 0 : (last === td || last >= cal.prevOp(td)) ? cur : 0;
    }
    const total = days.length;
    const rate = total ? Math.round(present / total * 100) : 0;
    return {
      student: s, monday, lastDay: days.length ? days[days.length - 1] : monday,
      totalDays: total, present, rate, grade: gradeOf(rate), streak, bestStreak: best,
      avgMinutes: mins.length ? Math.round(mins.reduce((a, b) => a + b, 0) / mins.length) : 0,
      noCheckout,
    };
  }

  return { stats, lastWeekMonday: () => addDays(weekStartOf(today()), -7), thisWeekMonday: () => weekStartOf(today()), weekDays: (m) => calendar().weekDays(m) };
}

// AI에게 넘길 글 (판정은 이미 끝났다. AI는 문장만 쓴다)
export function buildReportData(st) {
  const lines = [
    '학생 이름: ' + st.student.name,
    '레벨: ' + (st.student.level || '미지정'),
    '기간: ' + st.monday + ' ~ ' + st.lastDay + ' (운영 ' + st.totalDays + '일)',
    '출석: ' + st.present + '일 / ' + st.totalDays + '일 (' + st.rate + '%)',
    '연속 출석: ' + st.streak + '일 (최장 기록 ' + st.bestStreak + '일)',
    '평균 체류 시간: ' + st.avgMinutes + '분',
    '등급: ' + st.grade,
  ];
  if (st.noCheckout > 0) lines.push('하원 체크 누락: ' + st.noCheckout + '회');
  return lines.join('\n');
}
