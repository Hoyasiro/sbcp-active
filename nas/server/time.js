// 날짜·시각은 모두 NAS(서버) 시계 기준이다. 기기마다 시계가 달라도 기록이 어긋나지 않게 한다.
// 시간대는 Docker 설정의 TZ=Asia/Seoul 을 따른다.
const p2 = (n) => String(n).padStart(2, '0');

export function fmtDate(d) { return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()); }
export function fmtHM(d) { return p2(d.getHours()) + ':' + p2(d.getMinutes()); }

// 시험용: SBCP_FAKE_NOW=2026-12-08T15:02:00 처럼 주면 그 시각을 "지금"으로 쓴다
let offsetMs = 0;
if (process.env.SBCP_FAKE_NOW) {
  const t = new Date(process.env.SBCP_FAKE_NOW).getTime();
  if (!Number.isNaN(t)) offsetMs = t - Date.now();
}
export function setNowForTest(dateOrNull) {
  offsetMs = dateOrNull ? new Date(dateOrNull).getTime() - Date.now() : 0;
}

export function now() { return new Date(Date.now() + offsetMs); }
export function today() { return fmtDate(now()); }
export function nowHM() { return fmtHM(now()); }
export function isDate(s) { return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(new Date(s + 'T00:00:00').getTime()); }
export function isHM(s) { return typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s); }
