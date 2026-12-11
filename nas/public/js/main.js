// 삼복출프 NAS 버전 — 화면 코드
// 데스크톱판(js/main.js)을 바탕으로, 데이터를 이 브라우저가 아니라 NAS 서버에 저장하도록 바꿨다.
//   - 읽기: GET /api/state 로 전체를 받아 DB에 넣고, 다른 기기가 바꾸면 /api/events 알림을 받아 다시 받는다.
//   - 쓰기: 동작마다 해당 API를 부른다 (예: 등원 체크 → POST /api/attend). 저장은 서버가 한다.
//   - 날짜·시각은 NAS 시계를 따른다 (SERVER_OFFSET).
var APP_VERSION = 'SBCP NAS';

var DEF_SETTINGS = { academyName:'삼성영어 셀레나', phone:'' };
var DB = {students:[], attendance:{}, stats:{}, holidays:[], settings: Object.assign({}, DEF_SETTINGS), weekly:{reports:{}, tries:{}}, lucky:{}};
var META = { role:'public', desk:false, needsSetup:false, version:0 };
var SERVER_OFFSET = 0;   // NAS 시계 - 이 기기 시계 (ms)
var ROLE_RANK = { public:0, teacher:1, admin:2 };

function srvNow(){ return new Date(Date.now() + SERVER_OFFSET); }

// ----- 서버 호출 -----
// 실패하면 서버가 준 한국어 안내 문구로 Error를 던진다 (status 포함)
function api(method, path, body, _retried){
  return fetch(path, {
    method: method,
    headers: { 'Content-Type':'application/json', 'X-SBCP':'1' },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin', cache: 'no-store'
  }).then(function(r){
    return r.json().catch(function(){ return null; }).then(function(j){
      if(!r.ok){
        var err = new Error((j && j.error) || ('서버 오류 (' + r.status + ')'));
        err.status = r.status;
        // 화면은 열려 있는데 NAS 쪽 5분 잠금이 먼저 걸린 경우: 비밀번호를 물어보고 같은 요청을 한 번 더 보낸다
        if(r.status === 401 && j && j.need && !_retried && path.indexOf('/api/auth/') !== 0 && typeof requireRole === 'function'){
          if(ROLE_RANK[META.role] >= ROLE_RANK[j.need]) META.role = j.need === 'admin' ? 'teacher' : 'public';
          return requireRole(j.need).then(function(ok){
            if(!ok) throw err;
            return api(method, path, body, true);
          });
        }
        throw err;
      }
      return j;
    });
  }, function(){
    var err = new Error('NAS에 연결할 수 없습니다. 학원 와이파이에 연결돼 있는지 확인해 주세요.');
    err.status = 0;
    throw err;
  });
}
function apiFail(e){ showToast('⚠️ ' + (e && e.message || '요청에 실패했습니다.')); }

function applyState(st){
  DB.students   = st.students || [];
  DB.attendance = st.attendance || {};
  DB.holidays   = st.holidays || [];
  DB.settings   = Object.assign({}, DEF_SETTINGS, st.settings || {});
  DB.weekly     = st.weekly || {};
  DB.lucky      = st.lucky || {};
  DB.points     = st.points || null;   // 선생님 이상일 때만 온다 {summary, config}
  DB.stats      = {};
  ensureWeekly();
  META = st.meta || META;
  if(META.serverNow) SERVER_OFFSET = META.serverNow - Date.now();
  recalcAllStats();
  renderLockBadge();
}
function loadState(){ return api('GET', '/api/state').then(applyState); }

// ===== 날짜/시간 유틸 =====
function today(){ return fmtDate(srvNow()); }
function fmtDate(d){ return d.getFullYear()+'-'+p2(d.getMonth()+1)+'-'+p2(d.getDate()); }
function nowT(){  var d=srvNow(); return p2(d.getHours())+':'+p2(d.getMinutes()); }
function p2(n){ return ('0'+n).slice(-2); }
function curYM(){ var d=srvNow(); return d.getFullYear()+'-'+p2(d.getMonth()+1); }
function fmtPhone(el){
  var v=el.value.replace(/\D/g,'');
  if(v.length<=3) el.value=v;
  else if(v.length<=7) el.value=v.slice(0,3)+'-'+v.slice(3);
  else el.value=v.slice(0,3)+'-'+v.slice(3,7)+'-'+v.slice(7,11);
}

// ===== 연속 출결 계산 (주말·휴원일 제외) =====
// 운영일 = 월~금 중 휴원일이 아닌 날. 연속은 "직전 운영일에도 출석했는가"로 판단한다.
// 금요일 다음 월요일, 휴원일 앞뒤 운영일은 연속으로 이어진다.
function isWeekend(dateStr){
  var d = new Date(dateStr + 'T00:00:00');
  return d.getDay() === 0 || d.getDay() === 6;
}
function isOperatingDay(dateStr){
  return !isWeekend(dateStr) && !isHoliday(dateStr);
}
function prevOperatingDay(dateStr){
  var d = new Date(dateStr + 'T00:00:00');
  // 긴 연휴를 감안해도 60일이면 충분하다 (휴원일이 잘못 대량 등록된 경우의 무한 루프 방지)
  for(var i = 0; i < 60; i++){
    d.setDate(d.getDate() - 1);
    var ds = fmtDate(d);
    if(isOperatingDay(ds)) return ds;
  }
  return fmtDate(d);
}
function attendedOn(sid, dateStr){
  var rec = DB.attendance[dateStr] && DB.attendance[dateStr][sid];
  return !!(rec && rec.inTime);
}

function ensureStat(sid){
  if(!DB.stats[sid]) DB.stats[sid] = {currentStreak:0, longestStreak:0, lastAttendDate:null, monthly:{}, monthlyMinutes:{}};
  if(!DB.stats[sid].monthly) DB.stats[sid].monthly = {};
  if(!DB.stats[sid].monthlyMinutes) DB.stats[sid].monthlyMinutes = {};
  return DB.stats[sid];
}

function timeDiffMinutes(inTime, outTime){
  if(!inTime || !outTime) return 0;
  var a = inTime.split(':'), b = outTime.split(':');
  var aMin = Number(a[0])*60 + Number(a[1]);
  var bMin = Number(b[0])*60 + Number(b[1]);
  var diff = bMin - aMin;
  return diff < 0 ? 0 : diff;
}

// 학생 한 명의 통계(월간 출석·체류 시간·연속 기록)를 원본 출결에서 다시 만든다.
// 등원·하원·취소·휴원일 변경 모두 이 함수 하나로 계산해, 규칙이 두 곳에 나뉘어 어긋나는 일이 없게 한다.
function recalcStatsForStudent(sid){
  var dates = Object.keys(DB.attendance).filter(function(d){ return DB.attendance[d][sid] && DB.attendance[d][sid].inTime; }).sort();
  DB.stats[sid] = {currentStreak:0, longestStreak:0, lastAttendDate:null, monthly:{}, monthlyMinutes:{}};
  var st = DB.stats[sid];
  dates.forEach(function(td){
    var ym = td.slice(0,7);
    st.monthly[ym] = (st.monthly[ym]||0) + 1;
    if(attendedOn(sid, prevOperatingDay(td))) st.currentStreak += 1;
    else st.currentStreak = 1;
    if(st.currentStreak > st.longestStreak) st.longestStreak = st.currentStreak;
    st.lastAttendDate = td;

    var rec = DB.attendance[td][sid];
    if(rec.outTime){
      var mins = timeDiffMinutes(rec.inTime, rec.outTime);
      if(mins > 0) st.monthlyMinutes[ym] = (st.monthlyMinutes[ym]||0) + mins;
    }
  });
}

function liveStreak(sid){
  var st = DB.stats[sid];
  if(!st || !st.lastAttendDate) return 0;
  var td = today();
  if(st.lastAttendDate === td) return st.currentStreak;
  // 오늘 아직 안 왔어도 직전 운영일까지 이어졌다면 연속은 살아 있다
  if(st.lastAttendDate >= prevOperatingDay(td)) return st.currentStreak;
  return 0;
}

// 특정 날짜(보통 지난주 마지막 운영일) 기준의 연속 출석.
// 지난주 리포트는 "지난주가 끝났을 때"의 연속 기록을 써야 하므로 liveStreak와 따로 둔다.
function streakEndingAt(sid, dateStr){
  var d = isOperatingDay(dateStr) ? dateStr : prevOperatingDay(dateStr);
  var cnt = 0;
  for(var i = 0; i < 400 && attendedOn(sid, d); i++){
    cnt++;
    d = prevOperatingDay(d);
  }
  return cnt;
}

// 휴원일이 바뀌면 과거 연속 기록도 달라지므로 전원 다시 계산한다
function recalcAllStats(){
  DB.students.forEach(function(s){ recalcStatsForStudent(s.id); });
}

// ===== 랭킹 계산 =====
function getMonthlyRanking(){
  var ym = curYM();
  return DB.students.map(function(s){
    var st = DB.stats[s.id];
    var cnt = (st && st.monthly[ym]) || 0;
    return {s:s, value:cnt};
  }).sort(function(a,b){ return b.value - a.value; });
}
function getStreakRanking(){
  return DB.students.map(function(s){
    return {s:s, value: liveStreak(s.id), best: (DB.stats[s.id]&&DB.stats[s.id].longestStreak)||0};
  }).sort(function(a,b){ return b.value - a.value || b.best - a.best; });
}
function getMinutesRanking(){
  var ym = curYM();
  return DB.students.map(function(s){
    var st = DB.stats[s.id];
    var minutes = (st && st.monthlyMinutes && st.monthlyMinutes[ym]) || 0;
    return {s:s, value:minutes};
  }).sort(function(a,b){ return b.value - a.value; });
}
function medalEmoji(i){
  if(i===0) return '🥇'; if(i===1) return '🥈'; if(i===2) return '🥉'; return (i+1);
}

// ===== 탭 이동 (사이드바) =====
// 화면별로 필요한 권한 (설계서 3-1절)
var TAB_ROLE = { home:'public', report:'teacher', students:'admin', data:'admin', settings:'admin' };

function goTab(n){
  document.body.classList.remove('sidebar-open');
  var need = TAB_ROLE[n] || 'public';
  if(n === 'home'){
    // 출결 화면으로 돌아오면 5분짜리 잠금 해제를 끝낸다 (선생님 폰의 기억은 그대로)
    if(_unlockedBySession) lockNow();
  } else if(ROLE_RANK[META.role] < ROLE_RANK[need]){
    requireRole(need).then(function(ok){ if(ok) showTab(n); });
    return;
  }
  showTab(n);
}

function showTab(n){   // 숨김 모드에서 펼친 메뉴는 고르는 즉시 닫는다
  document.querySelectorAll('.screen').forEach(function(s){s.classList.remove('active');});
  document.querySelectorAll('.side-item').forEach(function(t){t.classList.remove('active');});
  document.getElementById('screen-'+n).classList.add('active');
  document.getElementById('tab-'+n).classList.add('active');
  
  if(n==='home'){
    renderRecent(); renderRank3Group(); renderBoard(); renderRoster(); renderLuckyBoard();
    setTimeout(function(){document.getElementById('numInput').focus();},100);
  }
  if(n==='students') renderStudents();
  if(n==='settings'){ loadSettings(); renderKeyStatus(); renderUiSettings(); renderEventConfig(); }
  if(n==='data'){ renderReportHistory('dataHistoryList', 50); fetchReportHistory(); renderBackupInfo(); renderLuckyBoard(); }
  if(n==='report'){ fillStudentSelect(); renderReportHistory('reportHistoryList', 5); fetchReportHistory(); renderAutoStatus(); }
}

// ===== 출결 입력 처리 =====
function showResult(type, title, sub){
  var box=document.getElementById('resultBox');
  box.className='result-box show '+type;
  var icons={success:'✅', checkout:'🏠', error:'❌'};
  document.getElementById('resultIcon').textContent=icons[type]||'ℹ️';
  document.getElementById('resultText').textContent=title;
  document.getElementById('resultSub').textContent=sub||'';
  clearTimeout(box._t);
  box._t=setTimeout(function(){box.classList.remove('show');},3000);
}

document.addEventListener('DOMContentLoaded', function(){
  var d=srvNow();
  document.getElementById('dateChip').textContent = d.toLocaleDateString('ko-KR',{month:'long',day:'numeric',weekday:'short'});
  document.getElementById('rankMonthLabel').textContent = (d.getMonth()+1)+'월 기준';

  var input=document.getElementById('numInput');
  input.addEventListener('input', function(){
    this.value=this.value.replace(/\D/g,'').slice(0,2);
    if(this.value.length===2) setTimeout(function(){processAttend(input.value);},150);
  });
  input.addEventListener('keydown', function(e){
    if(e.key==='Enter' && this.value.length>0) processAttend(this.value.padStart(2,'0'));
  });
  
  // 최초 로드 시 포커스
  setTimeout(function(){input.focus();}, 100);
  
  // 화면 클릭 시 항상 입력창 포커스 복귀 (홈 화면일때만)
  document.addEventListener('click', function(e){
    var homeScreen = document.getElementById('screen-home');
    if(homeScreen && homeScreen.classList.contains('active') && e.target.tagName !== 'BUTTON' && e.target.tagName !== 'SELECT' && e.target.tagName !== 'OPTION' && !e.target.closest('.mov')) {
      input.focus();
    }
  });
});

var _attendBusy = false;
function processAttend(no){
  var input=document.getElementById('numInput');
  var padded=no.padStart(2,'0');
  if(_attendBusy) return;
  _attendBusy = true;
  input.value='';

  // 신기록 판정을 위해 체크 전 최장 기록을 기억해 둔다
  var before = DB.students.find(function(x){return x.no===padded;});
  var prevBest = before ? ensureStat(before.id).longestStreak : 0;

  api('POST', '/api/attend', { no: padded }).then(function(r){
    if(r.result === 'notfound'){
      showResult('error','등록번호 '+padded+' 없음','등록되지 않은 번호입니다.');
      return;
    }
    var s = r.student;
    if(r.result === 'done'){
      showResult('error', s.name+' 학생', '오늘 등/하원이 모두 완료되었습니다.');
      return;
    }
    // 서버 기록을 바로 반영해 화면을 그린다 (다른 기기에는 알림으로 전해진다)
    if(!DB.attendance[r.date]) DB.attendance[r.date] = {};
    DB.attendance[r.date][s.id] = { inTime: r.record.inTime, outTime: r.record.outTime };
    recalcStatsForStudent(s.id);
    var st = DB.stats[s.id];
    var isOut = r.result === 'out';
    var token = r.undoToken;
    var undoAction = function(){ undoAttend(token, s.id, r.date, r.result); };

    if(!isOut){
      var isNewBest = st.currentStreak > prevBest && st.currentStreak > 1;
      showResult('success', s.name+' 등원 처리됨', '🔥 연속 '+st.currentStreak+'일 출석 중' + (isNewBest ? ' (신기록!)' : ''));
      renderRecent(); renderRank3Group();
      showUndoToast(s.name+' 학생 등원 완료', undoAction);
      openRecordPopup(s.id, isNewBest, r.lucky || null);
      showRecordPoints(r.point);
    } else {
      var stayMin = timeDiffMinutes(r.record.inTime, r.record.outTime);
      showResult('checkout', s.name+' 하원 처리됨', '오늘 학습 시간: '+stayMin+'분');
      renderRecent(); renderRank3Group();
      showUndoToast(s.name+' 학생 하원 완료', undoAction);
    }
  }).catch(function(e){
    showResult('error', '처리하지 못했습니다', e.message);
  }).then(function(){
    _attendBusy = false;
    setTimeout(function(){input.focus();},100);
  });
}

// 학생이 6초 안에 직접 취소
function undoAttend(token, sid, date, kind){
  api('POST', '/api/attend/undo', { token: token }).then(function(){
    var rec = DB.attendance[date] && DB.attendance[date][sid];
    if(rec){
      if(kind === 'in') delete DB.attendance[date][sid];
      else rec.outTime = null;
    }
    recalcStatsForStudent(sid);
    renderRecent(); renderRank3Group();
    closeMov('recordMov');
    showToast('✅ 취소되었습니다.');
  }).catch(apiFail);
}

// ===== 빼빼로데이 (2026-11-11 하루만) =====
// 이 날짜에 등원 체크를 하면 등원 팝업 맨 위에 축하 문구를 보여 준다.
// PC 날짜가 바뀌면 저절로 꺼지므로 다음 날 따로 되돌릴 것이 없다. (다음 버전에서 이 구역을 지워도 됨)
var PEPERO_DAY = '2026-11-11';
function isPeperoDay(){ return today() === PEPERO_DAY; }

// ===== 출결 이벤트 (럭키 드로우) — 설계서 7절 =====
// 진행 날짜·인원·상품·제외 학생은 원장님이 설정 → 이벤트 관리에서 정한다.
// 추첨·공개는 NAS가 한다: 진행일 0시에 몰래 뽑아 두고, 당첨 학생이 그날 등원하면 그때 공개한다.
// 이 화면은 공개된 당첨자만 받는다 (DB.lucky = 서버가 보낸 이벤트 상태).
function luckyCfg(){ return (DB.lucky && typeof DB.lucky === 'object') ? DB.lucky : {}; }
function luckyToday(){ return !!luckyCfg().today; }
function luckyMonthLabel(){ return luckyCfg().label || ''; }
function luckyRevealed(){ return luckyCfg().revealed || []; }

// 출결 데스크 위쪽 — 오늘의 당첨자 (진행일 하루만)
function renderLuckyBoard(){
  var box = document.getElementById('luckyBoard');
  if(box){
    box.hidden = !luckyToday();
    if(!box.hidden){
      var total = luckyCfg().total || 0, rev = luckyRevealed();
      var html = rev.map(function(w){
        return '<button type="button" class="lb-chip' + (w.given ? ' given' : '') + '" onclick="toggleLuckyGiven(' + Number(w.id) + ')" title="' + (w.given ? '수여 완료 (누르면 취소)' : '상품을 준 뒤 누르세요') + '">'
          + '<span class="lb-no">' + escHtml(w.no) + '</span>' + escHtml(w.name)
          + '<span class="lb-state">' + (w.given ? '✅ 수여' : '수여 전') + '</span></button>';
      }).join('');
      for(var k = rev.length; k < total; k++) html += '<span class="lb-chip hidden-slot">?</span>';
      document.getElementById('luckyBoardSlots').innerHTML = html;
      document.getElementById('luckyBoardCount').textContent = rev.length + ' / ' + total + '명 공개';
      var t = document.getElementById('luckyBoardTitle');
      if(t) t.textContent = '🎁 오늘의 ' + (luckyCfg().prize || '이벤트') + ' 당첨자';
    }
  }
  var sec = document.getElementById('luckyDataSection');
  if(sec){
    sec.hidden = !luckyCfg().canPrint;
    var st = document.getElementById('luckyDataTitle');
    if(st) st.textContent = '🎁 ' + luckyMonthLabel() + ' 출결 이벤트 당첨자';
    var sd = document.getElementById('luckyDataDesc');
    if(sd && luckyCfg().date) sd.textContent = mmdd(luckyCfg().date) + ' 등원해서 공개된 당첨자 · 인쇄 창에서 PDF 저장도 가능 (' + mmdd(luckyCfg().reprintUntil || luckyCfg().date) + '까지)';
  }
}
// 수여 완료 표시 (선생님 이상 — 출결 데스크에서는 비밀번호를 묻는다)
function toggleLuckyGiven(sid){
  var w = luckyRevealed().find(function(x){ return x.id === sid; });
  if(!w) return;
  requireRole('teacher').then(function(ok){
    if(!ok) return;
    if(!confirm(w.given ? w.name + ' 학생의 수여 완료 표시를 취소할까요?' : w.name + ' 학생에게 ' + (luckyCfg().prize || '상품') + '을(를) 주셨나요?\n확인을 누르면 수여 완료로 표시됩니다.')) return;
    api('POST', '/api/lucky/given', { sid: sid, given: !w.given }).then(loadState).then(renderLuckyBoard).catch(apiFail);
  });
}

// 게시용 A4 명단 — 공개된 당첨자만. 인쇄 창에서 'PDF로 저장'도 가능
function printLuckyPoster(){
  var rev = luckyRevealed();
  if(!rev.length){ alert('아직 공개된 당첨자가 없습니다.\n당첨자가 등원하면 공개됩니다.'); return; }
  var d = (luckyCfg().date || today()).split('-');
  var academy = (DB.settings && DB.settings.academyName) || '';
  var names = rev.map(function(w){ return '<li><span class="no">' + escHtml(w.no) + '</span>' + escHtml(w.name) + '</li>'; }).join('');
  var doc = '<!DOCTYPE html><html lang="ko"><head><meta charset="UTF-8"><title>' + luckyMonthLabel() + ' 출결 이벤트 당첨자</title><style>'
    + '@page { size:A4 portrait; margin:0; }'
    + '* { box-sizing:border-box; -webkit-print-color-adjust:exact; print-color-adjust:exact; }'
    + 'body { margin:0; font-family:"Malgun Gothic","맑은 고딕","Noto Sans KR",sans-serif; }'
    + '.page { width:210mm; height:297mm; padding:22mm 18mm; display:flex; flex-direction:column; align-items:center; text-align:center; color:#fff;'
    + ' background:radial-gradient(circle at 15% 12%, rgba(255,255,255,.18), transparent 30%), radial-gradient(circle at 85% 88%, rgba(255,224,102,.25), transparent 35%), linear-gradient(160deg,#7b3fe4 0%,#eb3192 100%); }'
    + '.tag { font-size:16pt; font-weight:800; letter-spacing:3px; padding:6px 22px; border-radius:30px; background:rgba(255,255,255,.2); border:2px solid rgba(255,255,255,.5); }'
    + 'h1 { font-size:36pt; white-space:nowrap; font-weight:900; margin:14mm 0 4mm; line-height:1.15; text-shadow:0 4px 0 rgba(0,0,0,.15); }'
    + '.prize { font-size:24pt; font-weight:900; color:#ffe066; margin-bottom:12mm; }'
    + 'ul { list-style:none; margin:0; padding:0; width:100%; display:flex; flex-direction:column; gap:7mm; }'
    + 'li { background:#fff; color:#4b1fa8; border-radius:16px; padding:7mm 10mm; font-size:34pt; font-weight:900; box-shadow:0 6px 0 rgba(0,0,0,.12); }'
    + 'li .no { display:inline-block; font-size:20pt; color:#fff; background:#eb3192; border-radius:10px; padding:2px 12px; margin-right:16px; vertical-align:middle; }'
    + '.msg { margin-top:auto; font-size:20pt; font-weight:800; line-height:1.6; }'
    + '.foot { margin-top:6mm; font-size:13pt; opacity:.85; }'
    + '</style></head><body><div class="page">'
    + '<div class="tag">' + Number(d[1]) + '월 출결 이벤트</div>'
    + '<h1>🎉 당첨을 축하합니다! 🎉</h1>'
    + '<div class="prize">🎁 ' + escHtml(luckyCfg().prize || '') + '</div>'
    + '<ul>' + names + '</ul>'
    + '<div class="msg">꾸준히 출석한 여러분 모두 최고예요!<br>다음 이벤트도 기대해 주세요 😊</div>'
    + '<div class="foot">' + d[0] + '년 ' + Number(d[1]) + '월 ' + Number(d[2]) + '일 추첨' + (academy ? ' · ' + escHtml(academy) : '') + '</div>'
    + '</div></body></html>';
  var old = document.getElementById('luckyPrintFrame');
  if(old) old.remove();
  var f = document.createElement('iframe');
  f.id = 'luckyPrintFrame';
  f.style.cssText = 'position:fixed; right:0; bottom:0; width:0; height:0; border:0;';
  document.body.appendChild(f);
  f.contentDocument.open(); f.contentDocument.write(doc); f.contentDocument.close();
  setTimeout(function(){ f.contentWindow.focus(); f.contentWindow.print(); }, 300);
}

// ===== 팡파레 (화면 전체 꽃가루 + 큰 축하 문구 + 소리) =====
// 추첨 결과가 나올 때, 당첨자가 등원할 때 쓴다. 인터넷 없이 돌도록 라이브러리 없이 캔버스로 그린다.
// 화면 맞춤(html zoom) 아래에서도 실제 화면을 꽉 채우도록 캔버스는 실제 픽셀 기준으로 그린다.
var FX_COLORS = ['#eb3192','#ffe066','#7b3fe4','#22c3a6','#ff7a45','#4da3ff','#ffffff'];
var _fx = { parts:[], raf:0, bannerT:0 };
function fxCanvas(){
  var c = document.getElementById('fxCanvas');
  var z = Number(getComputedStyle(document.documentElement).getPropertyValue('--ui-zoom')) || 1;
  var dpr = window.devicePixelRatio || 1;
  var W = window.innerWidth, H = window.innerHeight;
  if(c.width !== Math.round(W * dpr) || c.height !== Math.round(H * dpr)){ c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); }
  c.style.width = (W / z) + 'px'; c.style.height = (H / z) + 'px';
  return { c:c, W:W, H:H, dpr:dpr };
}
// x,y(실제 화면 비율 0~1)에서 angle 방향으로 n개를 쏜다
function fxBurst(x, y, n, angle, spread, power){
  var W = window.innerWidth, H = window.innerHeight;
  for(var i = 0; i < n; i++){
    var a = angle + (Math.random() - .5) * spread, v = power * (.55 + Math.random() * .6);
    _fx.parts.push({ x:x*W, y:y*H, vx:Math.cos(a)*v, vy:Math.sin(a)*v, w:7+Math.random()*9, h:4+Math.random()*6,
      rot:Math.random()*6.28, vr:(Math.random()-.5)*.35, c:FX_COLORS[(Math.random()*FX_COLORS.length)|0],
      life:0, max:200+Math.random()*120, round:Math.random() < .25 });
  }
  if(!_fx.raf) _fx.raf = requestAnimationFrame(fxFrame);
}
function fxRain(n){
  var W = window.innerWidth;
  for(var i = 0; i < n; i++) _fx.parts.push({ x:Math.random()*W, y:-20-Math.random()*400, vx:(Math.random()-.5)*2, vy:2+Math.random()*3,
    w:7+Math.random()*8, h:4+Math.random()*6, rot:Math.random()*6.28, vr:(Math.random()-.5)*.3,
    c:FX_COLORS[(Math.random()*FX_COLORS.length)|0], life:0, max:320, round:Math.random() < .25 });
  if(!_fx.raf) _fx.raf = requestAnimationFrame(fxFrame);
}
function fxFrame(){
  var f = fxCanvas(), ctx = f.c.getContext('2d');
  ctx.setTransform(f.dpr, 0, 0, f.dpr, 0, 0);
  ctx.clearRect(0, 0, f.W, f.H);
  _fx.parts = _fx.parts.filter(function(p){ return p.life < p.max && p.y < f.H + 40; });
  _fx.parts.forEach(function(p){
    p.life++; p.vy += .18; p.vx *= .985; p.vy *= .985; p.x += p.vx; p.y += p.vy; p.rot += p.vr;
    ctx.save(); ctx.globalAlpha = Math.min(1, (p.max - p.life) / 40);
    ctx.translate(p.x, p.y); ctx.rotate(p.rot); ctx.fillStyle = p.c;
    if(p.round){ ctx.beginPath(); ctx.arc(0, 0, p.h * .8, 0, 6.28); ctx.fill(); }
    else ctx.fillRect(-p.w/2, -p.h/2, p.w, p.h * Math.abs(Math.cos(p.rot * 1.7)) + 1);   // 뒤집히며 반짝이는 느낌
    ctx.restore();
  });
  _fx.raf = _fx.parts.length ? requestAnimationFrame(fxFrame) : 0;
  if(!_fx.raf) ctx.clearRect(0, 0, f.W, f.H);
}

// 소리 — 첫 클릭·번호 입력 뒤에만 브라우저가 소리를 허락하므로, 실패해도 조용히 넘어간다
var _fxAudio = null;
function fxAudio(){
  try {
    if(!_fxAudio) _fxAudio = new (window.AudioContext || window.webkitAudioContext)();
    if(_fxAudio.state === 'suspended') _fxAudio.resume();
    return _fxAudio;
  } catch(e){ return null; }
}
function fxTone(ac, freq, start, dur, vol, type){
  var o = ac.createOscillator(), g = ac.createGain(), lp = ac.createBiquadFilter();
  o.type = type || 'sawtooth'; o.frequency.value = freq;
  lp.type = 'lowpass'; lp.frequency.value = 2600;
  g.gain.setValueAtTime(0.0001, start);
  g.gain.exponentialRampToValueAtTime(vol, start + .03);
  g.gain.setValueAtTime(vol, start + Math.max(.04, dur - .08));
  g.gain.exponentialRampToValueAtTime(0.0001, start + dur);
  o.connect(lp); lp.connect(g); g.connect(ac.destination);
  o.start(start); o.stop(start + dur + .05);
}
function fxPlayFanfare(){
  var ac = fxAudio(); if(!ac) return;
  var t = ac.currentTime + .05;
  // 빠빠빠 빠~암 (솔·도·미·솔 → 높은 도 화음)
  [[392,0,.13],[523,.15,.13],[659,.30,.13],[784,.45,.30],[659,.78,.13],[784,.93,.9]].forEach(function(n){ fxTone(ac, n[0], t+n[1], n[2], .14); });
  fxTone(ac, 1047, t+.93, .9, .08); fxTone(ac, 523, t+.93, .9, .07, 'triangle');
}
function fxPlayDing(i){
  var ac = fxAudio(); if(!ac) return;
  var t = ac.currentTime + .02, f = [659, 784, 880, 988, 1175][i % 5];
  fxTone(ac, f, t, .35, .12, 'triangle'); fxTone(ac, f * 2, t, .25, .04, 'sine');
}

// 크게 터뜨리기: 양쪽 아래에서 대포 + 위에서 꽃가루 비 + 가운데 큰 글자
function fanfare(title, sub, ms){
  fxPlayFanfare();
  fxBurst(0, 1, 160, -Math.PI/3, .9, 26);
  fxBurst(1, 1, 160, -Math.PI*2/3, .9, 26);
  setTimeout(function(){ fxBurst(.5, .35, 140, -Math.PI/2, 6.28, 16); }, 450);
  setTimeout(function(){ fxRain(220); }, 250);
  setTimeout(function(){ fxBurst(0, .9, 90, -Math.PI/4, .8, 22); fxBurst(1, .9, 90, -Math.PI*3/4, .8, 22); }, 1100);
  var b = document.getElementById('fxBanner');
  document.getElementById('fxTitle').innerHTML = title;
  document.getElementById('fxSub').innerHTML = sub || '';
  b.style.animationDuration = (ms || 3500) + 'ms';
  b.hidden = false; b.classList.remove('show'); void b.offsetWidth; b.classList.add('show');
  clearTimeout(_fx.bannerT);
  _fx.bannerT = setTimeout(hideFanfareBanner, ms || 3500);
}
function hideFanfareBanner(){
  clearTimeout(_fx.bannerT);
  document.getElementById('fxBanner').hidden = true;
}

// ===== 기록 팝업 =====
function openRecordPopup(sid, isNewBest, luckyWin){
  var s = DB.students.find(function(x){return x.id===sid;});
  if(!s) return;
  var st = ensureStat(sid);
  var ym = curYM();
  
  var monthRank = getMonthlyRanking().findIndex(function(r){return r.s.id===sid;}) + 1;
  var streakRank = getStreakRanking().findIndex(function(r){return r.s.id===sid;}) + 1;
  var streak = liveStreak(sid);

  document.getElementById('recEmoji').textContent = isNewBest ? '🏆' : (streak>=5 ? '🔥' : '🎉');
  document.getElementById('recName').textContent = s.name+' 학생';
  document.getElementById('recStatus').textContent = (s.level?('Lv: '+s.level):'') + ' · 등록번호 '+s.no;
  document.getElementById('recMonthCount').textContent = st.monthly[ym] || 0;
  document.getElementById('recStreak').innerHTML = streak + (isNewBest?'<span class="record-new">신기록</span>':'');
  document.getElementById('recBest').textContent = st.longestStreak;
  document.getElementById('recMinutes').textContent = st.monthlyMinutes[ym] || 0;
  document.getElementById('recMonthRank').textContent = monthRank ? (monthRank+'위 / '+DB.students.length+'명') : '-';
  document.getElementById('recStreakRank').textContent = streakRank ? (streakRank+'위 / '+DB.students.length+'명') : '-';
  document.getElementById('recLastWeek').innerHTML = lastWeekHtml(sid, true);

  var pepero = isPeperoDay();
  document.getElementById('peperoBanner').hidden = !pepero;
  var win = !!luckyWin;   // 방금 처음 공개된 당첨자일 때만
  // 축하 칸이 붙으면 기록 4칸을 한 줄로 줄여 1080 높이에서도 '확인' 버튼까지 보이게 한다 (빼빼로데이와 같은 배치)
  document.getElementById('recordCard').classList.toggle('pepero', pepero || !!win);
  document.getElementById('luckyWinBanner').hidden = !win;
  if(win){
    document.getElementById('luckyWinPrize').textContent = luckyWin.prize || '';
    document.getElementById('luckyWinMsg').innerHTML = escHtml(luckyWin.label || '') + ' 출결 이벤트에 당첨됐어요! <b>원장님께 받아가요~</b>';
    setTimeout(function(){ fanfare('🎁 ' + escHtml(s.name) + ' 당첨! 🎁', '<b>' + escHtml(luckyWin.prize || '') + '</b> — 원장님께 받아가요~', 4000); }, 150);
  }
  document.getElementById('recordCard').scrollTop = 0;

  document.getElementById('recordMov').classList.add('show');
  startRecordAutoClose(win ? RECORD_AUTO_CLOSE_WIN_SEC : RECORD_AUTO_CLOSE_SEC);
}

// 기록 팝업은 몇 초 뒤 저절로 닫혀 대기 화면(번호 입력)으로 돌아간다.
// 남은 시간은 '확인' 버튼에 보여 주고, 학생이 팝업을 누르거나 스크롤하면 처음부터 다시 센다.
var RECORD_AUTO_CLOSE_SEC = 10;
var RECORD_AUTO_CLOSE_WIN_SEC = 15;   // 이벤트 당첨 때는 조금 더 길게
var _recAuto = { t: null, left: 0, sec: 0 };
function startRecordAutoClose(sec){
  stopRecordAutoClose();
  _recAuto.sec = sec; _recAuto.left = sec;
  paintRecordAutoClose();
  _recAuto.t = setInterval(function(){
    _recAuto.left--;
    if(_recAuto.left <= 0){ closeMov('recordMov'); return; }
    paintRecordAutoClose();
  }, 1000);
}
function stopRecordAutoClose(){
  if(_recAuto.t){ clearInterval(_recAuto.t); _recAuto.t = null; }
  var b = document.getElementById('recordCloseBtn');
  if(b) b.textContent = '확인 (닫기)';
}
function paintRecordAutoClose(){
  var b = document.getElementById('recordCloseBtn');
  if(b) b.textContent = '확인 (닫기) · ' + _recAuto.left + '초 뒤 자동으로 닫혀요';
}
function bumpRecordAutoClose(){ if(_recAuto.t){ _recAuto.left = _recAuto.sec; paintRecordAutoClose(); } }

// ===== 출결 취소 =====
function cancelAttend(sid, field){
  requireRole('teacher').then(function(ok){
    if(!ok) return;
    if(!confirm('해당 기록을 취소하시겠습니까?')) return;
    api('POST', '/api/attendance/cancel', { sid: Number(sid), field: field }).then(function(){
      var td=today();
      if(DB.attendance[td] && DB.attendance[td][sid]){
        if(field==='all') delete DB.attendance[td][sid];
        else DB.attendance[td][sid].outTime = null;
      }
      recalcStatsForStudent(Number(sid));
      renderRecent(); renderRank3Group();
      hideUndoToast();
      showToast('✅ 출결 기록이 정상적으로 취소되었습니다.');
    }).catch(apiFail);
  });
}

// ===== UI 렌더링 =====
function renderRecent(){
  var td=today(), att=DB.attendance[td]||{};
  var keys=Object.keys(att);
  var inCnt=0, outCnt=0;
  keys.forEach(function(k){ var r=att[k]; if(r.inTime) inCnt++; if(r.outTime) outCnt++; });

  document.getElementById('statPills').innerHTML=
    '<span class="spill spill-in">🟢 등원 '+inCnt+'명</span>'+
    '<span class="spill spill-out">🟠 하원 '+outCnt+'명</span>'+
    '<span class="spill spill-total">전체 '+DB.students.length+'명</span>';

  var list=document.getElementById('recentList');
  if(!keys.length){
    list.innerHTML='<div class="empty-recent">아직 출석한 학생이 없습니다</div>';
    return;
  }

  var items=keys.map(function(k){
    var s=DB.students.find(function(x){return x.id==k;});
    return {s:s, r:att[k], sid:k};
  }).filter(function(x){return x.s;});
  items.sort(function(a,b){
    var ta=a.r.outTime||a.r.inTime||'';
    var tb=b.r.outTime||b.r.inTime||'';
    return tb.localeCompare(ta);
  });

  list.innerHTML=items.map(function(x){
    var s=x.s, r=x.r, sid=x.sid;
    var hasOut=!!r.outTime;
    var numCls=hasOut?'num-out':'num-in';
    var timeCls=hasOut?'time-out':'time-in';
    var badge=hasOut?'<span class="status-badge badge-out">하원</span>':'<span class="status-badge badge-in">등원</span>';
    var timeStr=hasOut?(r.inTime+' → '+r.outTime):r.inTime;
    var cancelField=hasOut?'outTime':'all';

    return '<div class="recent-item">'
      +'<div class="recent-num '+numCls+'">'+s.no+'</div>'
      +'<div class="recent-info"><div class="recent-name">'+s.name+'</div>'
      +'<div class="recent-cls">'+(s.level?('Lv: '+s.level):'')+'</div></div>'
      +'<div class="recent-right"><span class="recent-time '+timeCls+'">'+timeStr+'</span>'+badge+'</div>'
      +'<button class="cancel-btn" onclick="cancelAttend('+sid+',\''+cancelField+'\')" title="기록 취소">✕</button>'
      +'</div>';
  }).join('');
}

var RANK3_DEFS = [
  { key:'month',   icon:'📅', title:'월간 출결일수',   unit:'일',  getter:getMonthlyRanking },
  { key:'streak',  icon:'🔥', title:'최장 연속출결',    unit:'일째', getter:getStreakRanking  },
  { key:'minutes', icon:'⏱️', title:'당월 체류시간',     unit:'분',  getter:getMinutesRanking }
];

function buildTop3Rows(def){
  var data = def.getter().filter(function(r){ return r.value > 0; }).slice(0, 3);
  if(!data.length) return '<div class="rank3-empty">아직 랭킹 기록이 없습니다</div>';
  return data.map(function(r, i){
    return '<div class="rank3-row">'
      +'<span class="rank3-medal '+(i===0?'r1':i===1?'r2':i===2?'r3':'')+'">'+medalEmoji(i)+'</span>'
      +'<span class="rank3-name">'+r.s.name+'</span>'
      +'<span class="rank3-val">'+r.value+def.unit+'</span>'
      +'</div>';
  }).join('');
}

function renderRank3Group(){
  var wrap = document.getElementById('rank3Group');
  if(!wrap) return;
  wrap.innerHTML = RANK3_DEFS.map(function(def){
    return '<div class="rank3-card">'
      +'<div class="rank3-card-head"><span class="rank3-card-icon">'+def.icon+'</span><span class="rank3-card-title">'+def.title+'</span></div>'
      +buildTop3Rows(def)
      +'</div>';
  }).join('');
}

// ===== 원생 명단 (출결 데스크 오른쪽) =====
// 번호 + 이름을 번호순으로 늘 보여 준다. 학생을 추가·수정·삭제하면 그 자리에서 다시 그린다.
// 스크롤 없이 한눈에 보이도록 인원에 따라 열 수를 정하고, 줄 높이·글자 크기를 칸 높이에 맞춘다.
var ROSTER_ROW_MAX = 44, ROSTER_ROW_MIN = 22;   // 한 줄 높이(px) 범위
function escHtml(s){
  return String(s).replace(/[&<>"']/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; });
}
function rosterCols(n){ return n <= 14 ? 1 : (n <= 56 ? 2 : 3); }
function renderRoster(){
  var list = document.getElementById('rosterList');
  if(!list) return;
  var sorted = [].concat(DB.students).sort(function(a,b){ return a.no.localeCompare(b.no); });
  document.getElementById('rosterCount').textContent = sorted.length + '명';
  document.getElementById('rosterPanel').setAttribute('data-cols', rosterCols(sorted.length));
  if(!sorted.length){
    list.innerHTML = '<div class="roster-empty">등록된 원생이 없습니다</div>';
    return;
  }
  list.innerHTML = sorted.map(function(s){
    return '<div class="roster-item"><span class="roster-no">' + escHtml(s.no) + '</span>'
      + '<span class="roster-name">' + escHtml(s.name) + '</span></div>';
  }).join('');
  fitRoster();
}
function fitRoster(){
  var list = document.getElementById('rosterList');
  if(!list || !list.children.length || list.querySelector('.roster-empty')) return;
  var n = list.children.length, cols = rosterCols(n), rows = Math.ceil(n / cols);
  list.style.setProperty('--roster-cols', cols);
  list.style.setProperty('--roster-rows', rows);
  if(window.innerWidth <= 768){ list.style.removeProperty('--roster-row'); return; }
  if(!list.clientHeight) return;   // 다른 탭이 열려 있어 보이지 않는 동안에는 잴 수 없다 (출결 데스크로 돌아올 때 다시 맞춤)   // 모바일은 가로로 채우고 길이는 내용만큼
  var h = Math.max(ROSTER_ROW_MIN, Math.min(ROSTER_ROW_MAX, Math.floor(list.clientHeight / rows)));
  list.style.setProperty('--roster-row', h + 'px');
}
window.addEventListener('resize', function(){ setTimeout(fitRoster, 50); });

// ===== 학생 관리 =====
function renderStudents(){
  renderRoster();   // 학생 목록이 바뀌는 모든 경로(추가·수정·삭제)가 이 함수를 거친다
  var list=document.getElementById('stuList');
  var qEl = document.getElementById('stuSearch');
  var q = qEl ? qEl.value.trim() : '';
  if(!DB.students.length){document.getElementById('stuCount').textContent='0명';list.innerHTML='<div style="grid-column:1/-1; text-align:center; padding:40px; color:var(--text2);">등록된 학생이 없습니다.</div>';return;}
  var sorted=[].concat(DB.students).filter(function(s){ return studentMatches(s, q); }).sort(function(a,b){return a.no.localeCompare(b.no);});
  document.getElementById('stuCount').textContent = q ? (sorted.length+'명 / 전체 '+DB.students.length+'명') : (DB.students.length+'명');
  if(!sorted.length){list.innerHTML='<div style="grid-column:1/-1; text-align:center; padding:40px; color:var(--text2);">"'+escHtml(q)+'"에 맞는 학생이 없습니다.</div>';return;}
  list.innerHTML=sorted.map(function(s){
    var st = DB.stats[s.id];
    var monthCount = (st && st.monthly[curYM()]) || 0;
    return '<div class="stu-row">'
      +'<div class="stu-badge">'+s.no+'</div>'
      +'<div class="stu-info"><div class="stu-name">'+escHtml(s.name)+'</div>'
      +'<div class="stu-meta">'+(s.level?('Lv: '+escHtml(s.level)):'레벨 미지정')+' · 당월 '+monthCount+'일 출석 · 🔥'+liveStreak(s.id)+'일'
      +' · '+contactSummary(s)+'</div></div>'
      +'<div class="stu-actions">'
      +'<button class="stu-edit" onclick="openEdit('+s.id+')">✏️</button>'
      +'<button class="stu-del"  onclick="delStu('+s.id+')">✕</button>'
      +'</div></div>';
  }).join('');
}

// 학생 검색: 이름·등록번호·레벨·학부모 전화(숫자만, 뒷자리도 됨), 이름 초성(ㄱㅁㅅ)
var CHO = ['ㄱ','ㄲ','ㄴ','ㄷ','ㄸ','ㄹ','ㅁ','ㅂ','ㅃ','ㅅ','ㅆ','ㅇ','ㅈ','ㅉ','ㅊ','ㅋ','ㅌ','ㅍ','ㅎ'];
function choOf(str){
  return String(str||'').split('').map(function(ch){
    var c = ch.charCodeAt(0) - 0xAC00;
    return (c >= 0 && c < 11172) ? CHO[Math.floor(c / 588)] : ch;
  }).join('');
}
function studentMatches(s, q){
  if(!q) return true;
  var words = q.toLowerCase().split(/\s+/).filter(Boolean);
  var name = String(s.name||'').toLowerCase();
  var text = [s.no, name, s.level].join(' ').toLowerCase();
  var cho = choOf(s.name);
  var phones = String(s.momPhone||'').replace(/\D/g,'') + ' ' + String(s.dadPhone||'').replace(/\D/g,'');
  return words.every(function(w){
    if(text.indexOf(w) >= 0) return true;
    if(/^[ㄱ-ㅎ]+$/.test(w) && cho.indexOf(w) >= 0) return true;
    var d = w.replace(/\D/g,'');
    return d.length >= 3 && d === w.replace(/-/g,'') && phones.indexOf(d) >= 0;
  });
}

// 학생 목록에 보이는 연락처 요약 (예: 📱 엄마·아빠 / 연락처 없음)
function contactSummary(s){
  var who = [];
  if(s.momPhone) who.push('엄마' + (s.momSms ? '' : '(문자 끔)'));
  if(s.dadPhone) who.push('아빠' + (s.dadSms ? '' : '(문자 끔)'));
  return who.length ? '📱 ' + who.join('·') : '<span style="color:var(--text3, #999)">연락처 없음</span>';
}

function openAdd(){
  ['mNo','mName','mLevel','mMomPhone','mDadPhone'].forEach(function(i){document.getElementById(i).value='';});
  document.getElementById('mMomSms').checked = true;
  document.getElementById('mDadSms').checked = true;
  document.getElementById('addMov').classList.add('show');
}
function closeMov(id){
  document.getElementById(id).classList.remove('show');
  if(id === 'recordMov') stopRecordAutoClose();
  // 등원 팝업을 '확인'으로 닫으면 커서가 버튼에 남아 다음 학생의 번호 입력이 무시됐다 → 출결 데스크면 입력칸으로 돌려 둔다
  var home = document.getElementById('screen-home');
  if(home && home.classList.contains('active')) setTimeout(function(){ document.getElementById('numInput').focus(); }, 50);
}

function studentForm(prefix){
  var g = function(id){ return document.getElementById(prefix+id); };
  return {
    no: g('No').value.trim(), name: g('Name').value.trim(), level: g('Level').value.trim(),
    momPhone: g('MomPhone').value.trim(), momSms: g('MomSms').checked,
    dadPhone: g('DadPhone').value.trim(), dadSms: g('DadSms').checked
  };
}
function addStu(){
  var f = studentForm('m');
  if(!f.no||!f.name){showToast('등록번호, 이름은 필수입니다.');return;}
  api('POST', '/api/students', f).then(function(){
    return loadState();
  }).then(function(){
    closeMov('addMov'); renderStudents(); showToast('✅ '+f.name+' 학생이 등록되었습니다.');
  }).catch(apiFail);
}
function openEdit(id){
  var s=DB.students.find(function(x){return x.id===id;});if(!s)return;
  document.getElementById('eId').value=s.id;
  document.getElementById('eNo').value=s.no;
  document.getElementById('eName').value=s.name;
  document.getElementById('eLevel').value=s.level||'';
  document.getElementById('eMomPhone').value=s.momPhone||'';
  document.getElementById('eMomSms').checked=s.momSms!==false;
  document.getElementById('eDadPhone').value=s.dadPhone||'';
  document.getElementById('eDadSms').checked=s.dadSms!==false;
  document.getElementById('editMov').classList.add('show');
}
function saveEdit(){
  var id=Number(document.getElementById('eId').value);
  var f = studentForm('e');
  if(!f.no||!f.name){showToast('등록번호, 이름은 필수입니다.');return;}
  api('PUT', '/api/students/'+id, f).then(function(){
    return loadState();
  }).then(function(){
    closeMov('editMov'); renderStudents(); showToast('✅ 정보가 수정되었습니다.');
  }).catch(apiFail);
}
function delStu(id){
  if(!confirm('삭제하시겠습니까? 출결·랭킹 기록과 포인트 기록도 모두 삭제됩니다.'))return;
  api('DELETE', '/api/students/'+id).then(function(){
    return loadState();
  }).then(function(){
    renderStudents(); renderRank3Group();
  }).catch(apiFail);
}

// ===== 데이터 관리 (CSV 다운로드) =====
function csvDL(filename, rows){
  var csv=rows.map(function(r){
    return r.map(function(c){
      var v=c==null?'':String(c);
      if(v.indexOf(',')>-1||v.indexOf('"')>-1||v.indexOf('\n')>-1) v='"'+v.replace(/"/g,'""')+'"';
      return v;
    }).join(',');
  }).join('\n');
  var blob=new Blob([new Uint8Array([0xEF, 0xBB, 0xBF]), csv],{type:'text/csv;charset=utf-8;'});
  var url=URL.createObjectURL(blob);
  var a=document.createElement('a'); a.href=url; a.download=filename;
  document.body.appendChild(a); a.click(); document.body.removeChild(a); URL.revokeObjectURL(url);
}

function dlAttendance(){
  var ym=curYM();
  var rows=[['날짜','등록번호','이름','레벨','등원시간','하원시간']];
  var dates=Object.keys(DB.attendance).filter(function(d){return d.startsWith(ym);}).sort();
  dates.forEach(function(dt){
    var att=DB.attendance[dt];
    Object.keys(att).forEach(function(sid){
      var s=DB.students.find(function(x){return x.id==sid;});
      rows.push([dt, s?s.no:'', s?s.name:'(삭제됨)', s?s.level:'', att[sid].inTime||'', att[sid].outTime||'']);
    });
  });
  if(rows.length===1){showToast('이번 달 출결 기록이 없습니다.');return;}
  csvDL('출결기록_'+ym+'.csv', rows); showToast('📥 출결기록 다운로드 완료');
}

function dlStudents(){
  var rows=[['등록번호','이름','레벨','엄마 연락처','엄마 문자','아빠 연락처','아빠 문자']];
  var sorted=[].concat(DB.students).sort(function(a,b){return a.no.localeCompare(b.no);});
  sorted.forEach(function(s){ rows.push([s.no, s.name, s.level||'', s.momPhone||'', s.momSms===false?'X':'O', s.dadPhone||'', s.dadSms===false?'X':'O']); });
  if(rows.length===1){showToast('등록된 학생이 없습니다.');return;}
  csvDL('학생명단.csv', rows); showToast('📥 학생명단 다운로드 완료');
}

function dlRanking(){
  var ym=curYM();
  var rows=[['등록번호','이름','레벨','이번달 출결일수','이번달 체류시간(분)','현재 연속출석(주말·휴원일 제외)','최장 연속기록']];
  var sorted=[].concat(DB.students).sort(function(a,b){return a.no.localeCompare(b.no);});
  sorted.forEach(function(s){
    var st=DB.stats[s.id];
    var monthCount=(st&&st.monthly[ym])||0;
    var monthMinutes=(st&&st.monthlyMinutes&&st.monthlyMinutes[ym])||0;
    rows.push([s.no, s.name, s.level||'', monthCount, monthMinutes, liveStreak(s.id), (st&&st.longestStreak)||0]);
  });
  if(rows.length===1){showToast('데이터가 없습니다.');return;}
  csvDL('출결랭킹_'+ym+'.csv', rows); showToast('📥 출결랭킹 다운로드 완료');
}

// ===== 데이터 관리 (JSON 백업 / 복구) =====
function exportBackup() {
  // 서버가 만든 백업 파일(데스크톱판과 같은 모양 + 학부모 연락처)을 내려받는다
  var a = document.createElement('a');
  a.href = '/api/backup';
  a.download = 'acad_backup_' + today() + '.json';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  try { localStorage.setItem(LAST_BACKUP_KEY, String(Date.now())); } catch(e){}
  renderBackupInfo();
  showToast('💾 데이터 백업 파일이 다운로드되었습니다. (NAS도 매일 자동 백업합니다)');
}

// 복구 파일 검사. 문제가 있으면 원인을 한국어 문장으로, 없으면 null을 준다
function validateBackup(obj){
  if(!obj || typeof obj !== 'object' || Array.isArray(obj)) return '백업 파일의 내용이 비어 있거나 형식이 다릅니다.';
  if(!Array.isArray(obj.students)) return '학생 명단(students)이 없습니다. 이 프로그램에서 만든 백업 파일이 맞는지 확인해 주세요.';
  if(!obj.attendance || typeof obj.attendance !== 'object' || Array.isArray(obj.attendance)) return '출결 기록(attendance)이 없습니다. 이 프로그램에서 만든 백업 파일이 맞는지 확인해 주세요.';
  for(var i = 0; i < obj.students.length; i++){
    var st = obj.students[i];
    if(!st || st.id == null || !st.no || !st.name) return (i+1) + '번째 학생 정보가 손상되었습니다 (번호·이름 누락).';
  }
  return null;
}

function importBackup(event) {
  var inputEl = event.target;
  var file = inputEl.files[0];
  // 어떤 경우든 선택을 비워 둔다. 비우지 않으면 실패 후 같은 파일을 다시 골라도 반응하지 않는다
  var done = function(){ inputEl.value = ''; };
  if(!file){ done(); return; }

  if(!/\.json$/i.test(file.name)){
    alert('❌ JSON 백업 파일(.json)만 불러올 수 있습니다.\n선택한 파일: ' + file.name
      + '\n\n※ CSV(엑셀) 파일은 열람용이라 복구에 쓸 수 없습니다.');
    done(); return;
  }

  var reader = new FileReader();
  reader.onerror = function(){
    alert('❌ 파일을 읽지 못했습니다. 파일을 바탕화면 등으로 옮긴 뒤 다시 시도해 주세요.');
    done();
  };
  reader.onload = function(e) {
    var newDB;
    try {
      // 메모장 등으로 열었다 저장하면 맨 앞에 BOM 문자가 붙을 수 있어 제거한다
      newDB = JSON.parse(String(e.target.result).replace(/^﻿/, ''));
    } catch(err) {
      alert('❌ 백업 파일 내용이 손상되었습니다 (JSON 형식 오류).\n\n'
        + '• 백업 파일을 메모장·엑셀로 열어 수정·저장하지 않았는지 확인해 주세요.\n'
        + '• 다운로드가 중간에 끊긴 파일일 수 있습니다. 다른 백업 파일로 시도해 주세요.');
      done(); return;
    }

    var problem = validateBackup(newDB);
    if(problem){ alert('❌ 올바른 백업 파일이 아닙니다.\n\n' + problem); done(); return; }

    // 무엇으로 덮어쓰는지 보여 주고 확인받는다
    var days = Object.keys(newDB.attendance).sort();
    var summary = '불러올 백업 파일: ' + file.name
      + (newDB.backupAt ? '\n백업 시각: ' + newDB.backupAt : '')
      + '\n학생: ' + newDB.students.length + '명'
      + '\n출결 기록: ' + days.length + '일' + (days.length ? ' (' + days[0] + ' ~ ' + days[days.length-1] + ')' : '')
      + '\n\n현재 데이터(학생 ' + DB.students.length + '명, 출결 ' + Object.keys(DB.attendance).length + '일)는 '
      + '이 파일의 내용으로 모두 바뀝니다. 진행하시겠습니까?';
    if(!confirm(summary)){ done(); return; }

    // 서버가 덮어쓰기 직전 상태를 NAS에 따로 한 벌 남긴 뒤 바꾼다
    api('POST', '/api/import', newDB).then(function(r){
      done();
      alert('✅ 데이터 복구가 완료되었습니다. (학생 ' + r.students + '명, 출결 ' + r.days + '일)'
        + (r.skipped ? '\n삭제된 학생 등의 기록 ' + r.skipped + '건은 건너뛰었습니다.' : '')
        + '\n\n덮어쓰기 전 데이터는 NAS의 backups 폴더에 ' + r.beforeBackup + '(으)로 남겨 두었습니다.');
      location.reload();
    }).catch(function(err){
      done();
      alert('❌ 복구하지 못했습니다.\n\n' + err.message);
    });
  };
  reader.readAsText(file, 'utf-8');
}

// ===== 설정 =====
function loadSettings(){
  var s=DB.settings;
  document.getElementById('cfgName').value=s.academyName||'';
  document.getElementById('cfgPhone').value=s.phone||'';
  var vText = document.getElementById('appVersionText');
  if(vText) vText.textContent = APP_VERSION;
  renderHolidays();
}
function saveSettings(){
  api('PUT', '/api/settings', {
    academyName: document.getElementById('cfgName').value.trim() || '학원',
    phone: document.getElementById('cfgPhone').value.trim()
  }).then(loadState).then(function(){ showToast('✅ 설정이 저장되었습니다.'); }).catch(apiFail);
}

// ===== 화면 테마 (다크 모드) =====
// CSS 변수만 덮어쓰는 방식이라 JS는 body에 클래스를 붙였다 떼기만 한다.
// 선택은 localStorage에 저장해 다시 접속해도 유지된다.

var THEME_KEY = 'acad-theme';

function applyTheme(dark){
  document.body.classList.toggle('dark', dark);
  var btn = document.getElementById('themeBtn');
  if(btn) btn.textContent = dark ? '☀️ 라이트 모드로 전환' : '🌙 다크 모드로 전환';
}

function loadTheme(){
  var saved = null;
  try { saved = localStorage.getItem(THEME_KEY); } catch(e){}
  applyTheme(saved === 'dark');
}

function toggleTheme(){
  var dark = !document.body.classList.contains('dark');
  try { localStorage.setItem(THEME_KEY, dark ? 'dark' : 'light'); } catch(e){}
  applyTheme(dark);
  showToast(dark ? '🌙 다크 모드로 전환했습니다.' : '☀️ 라이트 모드로 전환했습니다.');
}

// 스크립트가 body 끝에서 실행되므로 여기서 바로 적용한다.
// DOMContentLoaded를 기다리면 밝은 화면이 잠깐 보였다가 어두워진다.
loadTheme();

document.addEventListener('DOMContentLoaded', function(){
  var tBtn = document.getElementById('themeBtn');
  if(tBtn) tBtn.addEventListener('click', toggleTheme);
});

// ===== 토스트 & Undo =====
var _tt;
function showToast(m){
  var el=document.getElementById('toast');
  el.textContent=m; el.classList.add('show');
  clearTimeout(_tt); _tt=setTimeout(function(){el.classList.remove('show');},3000);
}

var UNDO_WINDOW_MS = 6000;
var _undoTimer = null, _pendingUndoAction = null;

function showUndoToast(message, undoAction){
  _pendingUndoAction = undoAction;
  var el = document.getElementById('undoToast');
  var bar = document.getElementById('undoTimerBar');
  document.getElementById('undoText').innerHTML = '<b>'+message+'</b><br>잘못 입력했다면 지금 취소할 수 있습니다.';

  clearTimeout(_undoTimer);
  el.classList.add('show');

  bar.style.transition = 'none'; bar.style.width = '100%';
  requestAnimationFrame(function(){
    bar.style.transition = 'width '+UNDO_WINDOW_MS+'ms linear';
    bar.style.width = '0%';
  });

  _undoTimer = setTimeout(function(){ hideUndoToast(); }, UNDO_WINDOW_MS);
}
function hideUndoToast(){
  clearTimeout(_undoTimer);
  document.getElementById('undoToast').classList.remove('show');
  _pendingUndoAction = null;
}
function triggerUndo(){
  if(typeof _pendingUndoAction === 'function'){
    _pendingUndoAction();
  }
  hideUndoToast();
  var input = document.getElementById('numInput');   // 취소 후 바로 다시 입력할 수 있게
  if(input) setTimeout(function(){ input.focus(); }, 50);
}

// ===== 대한민국 양력 공휴일 =====
// 매년 날짜가 고정된 공휴일만 자동 생성한다.
// 설날·추석·부처님오신날은 음력이라 계산이 복잡하고,
// 대체공휴일·임시공휴일은 정부 발표 전에는 알 수 없으므로
// 원장이 직접 추가하도록 한다.

var FIXED_HOLIDAYS = [
  {md:'01-01', name:'신정'},
  {md:'03-01', name:'삼일절'},
  {md:'05-05', name:'어린이날'},
  {md:'06-06', name:'현충일'},
  {md:'08-15', name:'광복절'},
  {md:'10-03', name:'개천절'},
  {md:'10-09', name:'한글날'},
  {md:'12-25', name:'성탄절'}
];

function addFixedHolidays(){
  var year = srvNow().getFullYear();
  var dates = FIXED_HOLIDAYS.map(function(h){ return year + '-' + h.md; });
  api('POST', '/api/holidays', { dates: dates }).then(function(r){
    return loadState().then(function(){
      renderHolidays();
      if(r.added > 0) showToast('✅ ' + year + '년 공휴일 ' + r.added + '일이 추가되었습니다.');
      else showToast('이미 모두 등록되어 있습니다.');
    });
  }).catch(apiFail);
}

// ===== 휴원일 관리 =====
// 휴원일은 출석률 계산의 분모에서 제외된다.
// 주말은 isWeekend()로 판별하고, 공휴일·자체휴강은 원장이 직접 등록한다.

function isHoliday(dateStr){
  return DB.holidays.indexOf(dateStr) > -1;
}

function renderHolidays(){
  var box = document.getElementById('holidayList');
  if(!box) return;
  if(!DB.holidays.length){
    box.innerHTML = '<div class="holiday-empty">등록된 휴원일이 없습니다.</div>';
    return;
  }
  var sorted = [].concat(DB.holidays).sort();
  box.innerHTML = sorted.map(function(d){
    return '<span class="holiday-chip">' + d
      + '<button data-date="' + d + '">✕</button></span>';
  }).join('');
}

function addHoliday(){
  var input = document.getElementById('holidayInput');
  var d = input.value;
  if(!d){ showToast('날짜를 선택해 주세요.'); return; }
  if(isHoliday(d)){ showToast('이미 등록된 날짜입니다.'); return; }
  api('POST', '/api/holidays', { dates: [d] }).then(loadState).then(function(){
    renderHolidays();
    input.value = '';
    showToast('✅ ' + d + ' 휴원일로 등록되었습니다.');
  }).catch(apiFail);
}

function removeHoliday(dateStr){
  api('DELETE', '/api/holidays/' + dateStr).then(loadState).then(function(){
    renderHolidays();
    showToast('휴원일에서 제외되었습니다.');
  }).catch(apiFail);
}

// 이벤트 연결 (인라인 onclick 대신 addEventListener 사용)
document.addEventListener('DOMContentLoaded', function(){
  var addBtn = document.getElementById('holidayAddBtn');
  if(addBtn) addBtn.addEventListener('click', addHoliday);

  var fixedBtn = document.getElementById('holidayFixedBtn');
  if(fixedBtn) fixedBtn.addEventListener('click', addFixedHolidays);

  // 리포트 이력 버튼
  var histDl = document.getElementById('histDlBtn');
  if(histDl) histDl.addEventListener('click', dlReportHistory);

  var histClear = document.getElementById('histClearBtn');
  if(histClear) histClear.addEventListener('click', clearReportHistory);

  // 삭제 버튼은 목록이 다시 그려질 때마다 새로 생기므로
  // 부모 요소에 한 번만 걸고 클릭 대상을 확인하는 방식으로 처리한다
  var list = document.getElementById('holidayList');
  if(list){
    list.addEventListener('click', function(e){
      var d = e.target.getAttribute('data-date');
      if(d) removeHoliday(d);
    });
  }
});

// ===== 주간 출결 집계 =====
// 기획서 5절 판정 기준(A~F)을 코드로 옮긴 부분.
// 여기서 계산한 결과를 AI에게 재료로 넘긴다. 판정은 AI가 하지 않는다.

// 기준일이 속한 주의 월요일을 구한다
function weekStart(baseDate){
  var d = new Date((baseDate || today()) + 'T00:00:00');
  var day = d.getDay();              // 0=일 1=월 ... 6=토
  var diff = (day === 0) ? -6 : 1 - day;   // 일요일이면 지난 월요일로
  d.setDate(d.getDate() + diff);
  return fmtDate(d);
}

// 월~금 중 실제 운영하는 날짜만 배열로 반환 (주말·휴원일 제외)
function weekDays(monday){
  var days = [];
  var d = new Date(monday + 'T00:00:00');
  for(var i = 0; i < 5; i++){
    var ds = fmtDate(d);
    if(isOperatingDay(ds)) days.push(ds);
    d.setDate(d.getDate() + 1);
  }
  return days;
}

// 출석률로 등급을 판정한다 (기획서 5-B·E)
function gradeOf(rate){
  if(rate >= 100) return '최고';
  if(rate >= 80)  return '양호';
  if(rate >= 60)  return '보통';
  return '주의';
}

// 한 학생의 주간 출결을 집계한다
function weeklyStats(sid, baseDate){
  var monday = weekStart(baseDate);
  var days = weekDays(monday);
  var s = DB.students.find(function(x){ return x.id === sid; });

  var present = 0;      // 출석 일수
  var minutes = [];     // 날짜별 체류 시간(분)
  var noCheckout = 0;   // 하원 미체크 횟수

  days.forEach(function(d){
    var rec = DB.attendance[d] && DB.attendance[d][sid];
    if(rec && rec.inTime){
      present++;
      if(rec.outTime){
        minutes.push(timeDiffMinutes(rec.inTime, rec.outTime));
      } else {
        minutes.push(0);   // 하원 미체크는 0분 (기획서 5-D)
        noCheckout++;
      }
    }
  });

  var total = days.length;
  var rate = total ? Math.round(present / total * 100) : 0;
  var avgMin = minutes.length
    ? Math.round(minutes.reduce(function(a,b){ return a+b; }, 0) / minutes.length)
    : 0;

  var st = DB.stats[sid] || {};

  return {
    student: s,
    monday: monday,
    lastDay: days.length ? days[days.length-1] : monday,
    totalDays: total,      // 운영일 (분모)
    present: present,      // 출석일
    rate: rate,            // 출석률 %
    grade: gradeOf(rate),  // 등급
    // 이번 주는 실시간 연속, 지난 주는 그 주가 끝났을 때의 연속
    streak: monday < weekStart() ? streakEndingAt(sid, days.length ? days[days.length-1] : monday) : liveStreak(sid),
    bestStreak: st.longestStreak || 0,
    avgMinutes: avgMin,
    noCheckout: noCheckout
  };
}

// ===== 주간 리포트 화면 =====
// 역할을 나눠 둔다.
//   collectReportInput  입력 수집·검증
//   renderReportStats   집계 결과 렌더링
//   generateReport      NAS에 리포트 요청 (아래 'AI 리포트' 절)
//   renderReportText    AI 결과 렌더링

var reportTone = 'parent';   // 현재 선택된 톤

// ===== 리포트 기록 =====
// NAS 버전: 같은 조건의 재사용(캐시)과 생성 기록은 NAS가 맡는다. 어느 기기에서 만들어도 한곳에 쌓인다.
// 기록은 최근 1,000건까지 NAS에 남는다. 선생님 이상만 볼 수 있다.
var TONE_LABEL = { parent:'학부모 발송용', student:'학생 열람용', peer:'지난주 보드(자동)' };
var _reportHist = [];
function loadReportHistory(){ return _reportHist; }
function fetchReportHistory(){
  if(ROLE_RANK[META.role] < ROLE_RANK.teacher) return Promise.resolve(_reportHist);
  return api('GET', '/api/reports/history').then(function(r){ _reportHist = r.rows || []; renderReportHistoryAll(); return _reportHist; })
    .catch(function(){ return _reportHist; });
}

function clearReportHistory(){
  requireRole('admin').then(function(ok){
    if(!ok) return;
    if(!confirm('리포트 발송 이력을 모두 삭제하시겠습니까?\n생성된 리포트 기록이 사라집니다.')) return;
    api('DELETE', '/api/reports/history').then(function(){
      _reportHist = []; renderReportHistoryAll();
      showToast('리포트 이력이 삭제되었습니다.');
    }).catch(apiFail);
  });
}

// limit이 0이면 전체를 그린다
function renderReportHistory(boxId, limit){
  var box = document.getElementById(boxId);
  if(!box) return;

  var list = loadReportHistory();
  if(!list.length){
    box.innerHTML = '<div class="hist-empty">아직 생성한 리포트가 없습니다.</div>';
    return;
  }

  var shown = limit ? list.slice(0, limit) : list;
  box.innerHTML = shown.map(function(h){
    return '<div class="hist-item">'
      + '<div class="hist-head">'
      +   '<div class="hist-meta">'
      +     '<span class="hist-name">' + escHtml(h.no) + ' ' + escHtml(h.name) + '</span>'
      +     '<span class="hist-badge grade-' + escHtml(h.grade) + '">' + escHtml(h.grade) + '</span>'
      +     '<span class="hist-tone">' + escHtml(TONE_LABEL[h.tone] || h.tone) + '</span>'
      +   '</div>'
      +   '<span class="hist-at">' + escHtml(h.at) + '</span>'
      + '</div>'
      + '<div class="hist-body">' + escHtml(h.text) + '</div>'
      + '</div>';
  }).join('');

  // 항목이 다시 그려질 때마다 새로 생기므로 부모에 한 번만 건다
  box.onclick = function(e){
    var head = e.target.closest('.hist-head');
    if(head) head.parentNode.classList.toggle('open');
  };
}

// 두 화면에 같은 이력이 표시되므로 함께 갱신한다
function renderReportHistoryAll(){
  renderReportHistory('reportHistoryList', 5);    // 리포트 화면 — 최근 5건
  renderReportHistory('dataHistoryList', 50);     // 데이터 관리 — 최근 50건
}

// 이력을 CSV로 내보낸다 (화면 표시 제한과 무관하게 전부 내보냄)
function dlReportHistory(){
  fetchReportHistory().then(function(list){
    if(!list.length){ showToast('내보낼 리포트 이력이 없습니다.'); return; }
    var rows = [['생성일시','등록번호','이름','톤','기간','출석','운영일','출석률(%)','등급','리포트']];
    list.forEach(function(h){
      rows.push([h.at, h.no, h.name, TONE_LABEL[h.tone] || h.tone,
                 h.period, h.present, h.totalDays, h.rate, h.grade, h.text]);
    });
    csvDL('리포트이력.csv', rows);
    showToast('📥 리포트 이력 다운로드 완료');
  });
}

// 리포트 화면 진입 시 입력칸 초기화
function fillStudentSelect(){
  var input = document.getElementById('reportCode');
  if(!input) return;
  input.value = '';
  updateReportName();
  refreshReportStats();   // 탭에 다시 들어왔을 때 이전 학생의 카드·리포트를 지운다
  setTimeout(function(){ input.focus(); }, 100);
}

// 입력된 번호로 학생을 찾는다 (없으면 null)
function findStudentByCode(){
  var input = document.getElementById('reportCode');
  var no = (input.value || '').trim();
  if(no.length !== 2) return null;
  return DB.students.find(function(s){ return s.no === no; }) || null;
}

// 입력에 따라 학생 이름을 실시간 표시
function updateReportName(){
  var el = document.getElementById('reportName');
  var input = document.getElementById('reportCode');
  var no = (input.value || '').trim();

  if(!no){
    el.textContent = '번호를 입력하세요';
    el.className = 'rc-name';
    return;
  }
  var s = findStudentByCode();
  if(s){
    el.textContent = s.name + (s.level ? ' (' + s.level + ')' : '');
    el.className = 'rc-name found';
  } else if(no.length === 2){
    el.textContent = '등록되지 않은 번호입니다';
    el.className = 'rc-name notfound';
  } else {
    el.textContent = '두 자리를 입력하세요';
    el.className = 'rc-name';
  }
}

// 입력 수집 + 검증 (기획서 5-F)
function collectReportInput(){
  var input = document.getElementById('reportCode');
  var no = (input.value || '').trim();

  if(!no){
    showReportMessage('error', '학생 번호를 입력해 주세요.');
    return null;
  }
  var s = findStudentByCode();
  if(!s){
    showReportMessage('error', '등록되지 않은 번호입니다. 다시 한 번 확인해주세요.');
    return null;
  }
  return { sid: s.id, tone: reportTone };
}

// 집계 결과를 카드로 표시
function renderReportStats(st){
  var box = document.getElementById('reportStats');
  var period = st.monday + ' ~ ' + st.lastDay;

  box.innerHTML =
      '<div class="rs-card"><div class="rs-num">' + st.present + ' / ' + st.totalDays + '</div>'
    + '<div class="rs-label">출석 / 운영일</div></div>'
    + '<div class="rs-card"><div class="rs-num">' + st.rate + '%</div>'
    + '<div class="rs-label">출석률</div></div>'
    + '<div class="rs-card"><div class="rs-num">' + st.streak + '</div>'
    + '<div class="rs-label">연속 출석(일)</div></div>'
    + '<div class="rs-card"><div class="rs-num">' + st.avgMinutes + '</div>'
    + '<div class="rs-label">평균 체류(분)</div></div>'
    + '<div class="rs-grade grade-' + st.grade + '">'
    + '판정: ' + st.grade + ' <span style="font-weight:400;font-size:13px;">(' + period + ')</span>'
    + '</div>';
}

// 입력된 번호에 맞춰 카드를 다시 그린다.
// 규칙: 카드는 항상 "지금 입력창에 있는 번호"의 것이어야 한다.
// 유효하지 않은 번호면 카드도 리포트도 남기지 않는다.
function refreshReportStats(){
  var statsBox = document.getElementById('reportStats');
  var outBox   = document.getElementById('reportOutput');
  var btn      = document.getElementById('reportBtn');
  if(!statsBox || !outBox) return;

  // 번호가 바뀌는 순간 이전 학생의 결과는 무조건 지운다
  statsBox.innerHTML = '';
  outBox.innerHTML   = '';

  var s = findStudentByCode();
  if(!s){
    // 유효한 번호가 아니면 생성 버튼도 숨긴다.
    // 누를 수 없는 버튼을 보여 주는 것보다 안 보이는 편이 덜 헷갈린다.
    if(btn) btn.style.display = 'none';
    return;
  }

  if(btn) btn.style.display = '';   // 기본값으로 되돌려 다시 보이게 한다
  renderReportStats(weeklyStats(s.id));
}

// 출력 영역에 안내 메시지 표시
function showReportMessage(type, text){
  var box = document.getElementById('reportOutput');
  box.innerHTML = '<div class="ro-msg ' + type + '">' + text + '</div>';
}

// ===== AI 리포트 (NAS가 만든다, 설계서 6절) =====
// Claude 호출·API 키·같은 조건 재사용은 모두 NAS 서버에 있다. 이 화면은 학생 번호와 톤만 보낸다.
// (출결 숫자도 NAS가 직접 센다. 여기 카드의 숫자는 보여 주기용이다)

// AI 결과를 화면에 표시
function renderReportText(text){
  var box = document.getElementById('reportOutput');
  box.innerHTML = '<div class="ro-box">' + escHtml(text) + '</div>'
    + '<button class="ro-copy" id="reportCopyBtn">복사하기</button>';

  document.getElementById('reportCopyBtn').addEventListener('click', function(){
    navigator.clipboard.writeText(text).then(function(){
      showToast('✅ 리포트가 복사되었습니다.');
    });
  });
}

// 리포트 생성 버튼 클릭 시 실행
var _reportBusy = false;
async function generateReport(){
  if(_reportBusy) return;
  var input = collectReportInput();
  if(!input) return;                       // 검증 실패 시 여기서 중단

  var st = weeklyStats(input.sid);
  renderReportStats(st);                   // 카드는 항상 지금 입력된 번호의 것으로 맞춘다

  // 요청 중에는 버튼과 입력칸을 함께 잠근다 (연타로 인한 중복 호출·과금 방지 / 대기 중 번호 변경 방지)
  var btn  = document.getElementById('reportBtn');
  var code = document.getElementById('reportCode');
  _reportBusy = true;
  btn.disabled  = true;
  code.disabled = true;
  btn.textContent = '작성 중...';
  showReportMessage('info', 'AI가 리포트를 작성하고 있습니다. 잠시만 기다려 주세요.');

  try {
    var r = await api('POST', '/api/reports/generate', { sid: input.sid, tone: input.tone });
    if(r.ok){
      renderReportText(r.text);
      if(r.cached) showToast('이전에 생성한 리포트입니다.');
      else fetchReportHistory();
    } else {
      showReportMessage(r.info ? 'info' : 'error', r.error || '리포트를 생성하지 못했습니다.');
    }
  } catch (e) {
    showReportMessage('error', (e && e.message) || 'NAS에 연결하지 못했습니다. 학원 와이파이를 확인해 주세요.');
  } finally {
    // 성공하든 실패하든 버튼·입력칸은 반드시 원래대로 되돌린다
    _reportBusy = false;
    btn.disabled  = false;
    code.disabled = false;
    btn.textContent = '리포트 생성';
  }
}

document.addEventListener('DOMContentLoaded', function(){
  // 톤 선택 버튼
  var toneBtns = document.querySelectorAll('#screen-report .tone-btn');   // 설정 화면의 같은 모양 버튼과 섞이지 않게 범위를 좁힌다
  toneBtns.forEach(function(btn){
    btn.addEventListener('click', function(){
      toneBtns.forEach(function(b){ b.classList.remove('active'); });
      btn.classList.add('active');
      reportTone = btn.getAttribute('data-tone');
    });
  });

  // 생성 버튼
  var btn = document.getElementById('reportBtn');
  if(btn) btn.addEventListener('click', generateReport);

  // 번호 입력 — 숫자만 허용하고 이름·집계 카드를 실시간 갱신
  var codeInput = document.getElementById('reportCode');
  if(codeInput){
    codeInput.addEventListener('input', function(){
      this.value = this.value.replace(/\D/g, '').slice(0, 2);
      updateReportName();
      refreshReportStats();   // ← 카드도 이름과 같은 타이밍에 갱신
    });
    // Enter로도 생성 가능 (출결 데스크와 동일한 조작감)
    codeInput.addEventListener('keydown', function(e){
      if(e.key === 'Enter') generateReport();
    });
  }
});

// ===== 지난주 리포트 (자동 생성 + 친구 보드) =====
// 이번 주에 등원하는 학생이 "지난주 나의 리포트"를 보고,
// 출결 데스크의 보드에서 친구들의 지난주 리포트를 돌려 보며 서로 자극을 받게 한다.
//
//   자동 생성 — 원장이 버튼을 누르지 않는다. 데스크 PC가 켜져 있으면
//              평일 13:30에 1차 시도, 14:00에 실패·누락분만 다시 시도한다.
//              PC를 늦게 켰다면 켜진 직후 1차, 끝나는 대로 2차가 이어서 돈다.
//   노출 규칙 — 생성 전에 등원한 학생은 그날 팝업에서 통계만 본다.
//              AI 한마디는 생성이 끝난 뒤(보통 다음 날 등원 때)부터 보인다.
//   보드     — 4초마다 한 명씩 순환. 드롭다운으로 특정 친구를 고정해 볼 수 있고,
//              20초간 조작이 없으면 다시 순환으로 돌아간다(공용 PC라 고정된 채 방치되지 않도록).

var BOARD_INTERVAL_MS = 4000;
var BOARD_RESUME_MS   = 20000;
function ensureWeekly(){
  if(!DB.weekly || typeof DB.weekly !== 'object') DB.weekly = {};
  if(!DB.weekly.reports) DB.weekly.reports = {};   // { 지난주월요일: { 학생ID: {text, at} } }
  if(!DB.weekly.tries)   DB.weekly.tries   = {};   // { 이번주월요일: { '13:30': '시도시각', ... } }
  return DB.weekly;
}

function lastWeekMonday(){
  var d = new Date(weekStart() + 'T00:00:00');
  d.setDate(d.getDate() - 7);
  return fmtDate(d);
}

function lastWeekStats(sid){ return weeklyStats(sid, lastWeekMonday()); }

function lastWeekReport(sid){
  var bucket = ensureWeekly().reports[lastWeekMonday()];
  return (bucket && bucket[sid]) || null;
}

function mmdd(ds){ return Number(ds.slice(5,7)) + '/' + Number(ds.slice(8,10)); }

// ----- 자동 생성 현황 (생성은 NAS가 평일 13:30, 빠진 것은 14:00에 다시) -----
var _autoStatusTimer = null;
function renderAutoStatus(){
  clearTimeout(_autoStatusTimer);
  _autoStatusTimer = setTimeout(loadAutoStatus, 300);   // 생성 중에는 알림이 잦아 한 번으로 모은다
}
function loadAutoStatus(){
  var box = document.getElementById('autoStatus');
  if(!box || ROLE_RANK[META.role] < ROLE_RANK.teacher) return;
  api('GET', '/api/reports/status').then(function(a){
    var slotHtml = a.slots.map(function(sl){
      return '<span class="auto-slot' + (sl.triedAt ? ' done' : '') + '">' + sl.slot + ' ' + (sl.triedAt ? '시도함' : '대기') + '</span>';
    }).join('');
    var stateText;
    if(!a.operatingDays)    stateText = '지난주는 전체 휴원이라 생성할 리포트가 없습니다.';
    else if(!a.hasKey)      stateText = '⚠️ AI 키가 등록되지 않았습니다. 원장님이 설정 → AI 연결에서 등록하면 NAS가 자동으로 만듭니다.';
    else if(a.running)      stateText = '생성 중... (' + a.made + '건 완료, ' + a.remain + '건 남음)';
    else if(a.remain === 0) stateText = '대상 학생 리포트가 모두 준비되었습니다. (' + a.made + '건)';
    else                    stateText = a.made + '건 생성 · ' + a.remain + '건 미생성';
    if(a.lastError && !a.running && a.remain > 0) stateText += '<br><span class="auto-err">마지막 오류: ' + escHtml(a.lastError) + '</span>';
    box.innerHTML =
        '<div class="auto-head">'
      +   '<div><b>지난주 리포트 자동 생성</b> <span class="auto-period">' + mmdd(a.monday) + ' ~ ' + mmdd(a.lastDay) + '</span></div>'
      +   '<div class="auto-slots">' + slotHtml + '</div>'
      + '</div>'
      + '<div class="auto-state">' + stateText + '</div>'
      + '<div class="auto-note">NAS가 평일 13:30에 만들고, 빠진 학생은 14:00에 다시 시도합니다. 학원 PC가 꺼져 있어도 됩니다.</div>'
      + ((a.remain > 0 && !a.running && a.hasKey) ? '<button class="auto-now" id="autoNowBtn">미생성분 지금 생성</button>' : '');
    var btn = document.getElementById('autoNowBtn');
    if(btn) btn.addEventListener('click', function(){
      btn.disabled = true;
      api('POST', '/api/reports/weekly/run', {}).then(function(r){
        if(!r.ok) showToast('⚠️ ' + r.error); else showToast('NAS가 리포트를 만들기 시작했습니다.');
        renderAutoStatus();
      }).catch(apiFail);
    });
  }).catch(function(){});
}

// ----- 화면 조각: 지난주 리포트 카드 -----
// inPopup=true면 본인용(기록 팝업), false면 보드용
function lastWeekHtml(sid, inPopup){
  var s = DB.students.find(function(x){ return x.id === sid; });
  if(!s) return '';
  var st = lastWeekStats(sid);
  var rep = lastWeekReport(sid);
  var period = mmdd(st.monday) + ' ~ ' + mmdd(st.lastDay);

  var head = inPopup
    ? '<div class="lw-title">📋 지난주 나의 리포트 <span class="lw-period">' + period + '</span></div>'
    : '<div class="lw-who"><span class="lw-name">' + s.name + '</span>'
      + '<span class="lw-level">' + (s.level || '') + '</span>'
      + (inPopup || st.present === 0 || st.totalDays === 0 ? '' : '@@STATS@@')
      + '<span class="lw-period">' + period + '</span></div>';

  // 한 주 전체 휴원 (운영일 0일)
  if(st.totalDays === 0){
    return head + '<div class="lw-msg">지난주는 전체 휴원이었어요. 이번 주도 함께 힘내요! 💪</div>';
  }
  // 지난주 출석 0일 — 등급(주의)을 드러내지 않고 응원만 한다
  if(st.present === 0){
    return head + '<div class="lw-msg">지난주에는 출석 기록이 없어요. 이번 주에 새로 시작해 봐요! 🌱</div>';
  }

  var stats =
      '<div class="lw-stats">'
    +   '<span class="lw-grade grade-' + st.grade + '">' + st.grade + '</span>'
    +   '<span class="lw-stat"><b>' + st.present + '/' + st.totalDays + '</b>일 출석</span>'
    +   (st.streak > 0 ? '<span class="lw-stat">🔥 <b>' + st.streak + '</b>일 연속</span>' : '')   // 0일 연속은 굳이 드러내지 않는다
    +   '<span class="lw-stat">⏱️ 평균 <b>' + st.avgMinutes + '</b>분</span>'
    + '</div>';

  var text = rep
    ? '<div class="lw-text">' + rep.text + '</div>'
    : '<div class="lw-pending">AI 한마디는 준비 중이에요. '
      + (inPopup ? '다음 등원 때 확인할 수 있어요!' : '오후 1시 30분 이후 공개됩니다.') + '</div>';

  // 보드에서는 통계를 이름 줄에 붙여 한 줄로 만든다 (카드 높이를 AI 문장에 양보)
  if(!inPopup) return head.replace('@@STATS@@', stats) + text;
  return head + stats + text;
}

// ----- 친구 보드 (4초 순환 + 드롭다운 고정) -----
var _boardIdx = 0, _boardPinned = null, _boardTimer = null, _boardResumeTimer = null;

// 순환 대상: 지난주 한 번이라도 출석한 학생 (0일인 친구를 공개적으로 돌리지 않는다)
function boardRotation(){
  var mon = lastWeekMonday();
  return [].concat(DB.students)
    .sort(function(a,b){ return a.no.localeCompare(b.no); })
    .filter(function(s){ return weeklyStats(s.id, mon).present > 0; });
}

function fillBoardSelect(){
  var sel = document.getElementById('boardSelect');
  if(!sel) return;
  var sorted = [].concat(DB.students).sort(function(a,b){ return a.no.localeCompare(b.no); });
  // 4초마다 불리므로 명단이 바뀌었을 때만 다시 그린다 (열려 있는 드롭다운이 닫히지 않도록)
  var sig = sorted.map(function(s){ return s.id + ':' + s.no + ':' + s.name; }).join('|');
  if(sel._sig === sig) return;
  sel._sig = sig;
  var cur = sel.value;
  sel.innerHTML = '<option value="">🔄 전체 순환</option>'
    + sorted.map(function(s){
        return '<option value="' + s.id + '">' + s.no + ' ' + s.name + '</option>';
      }).join('');
  sel.value = cur;
  if(sel.value !== cur) sel.value = '';
}

var BOARD_SLOTS = 3;   // 한 번에 보여 주는 리포트 수 (1920×1080 기준 세 명이 한 칸에 꽉 차게)

// 카드 높이에 맞춰 AI 문장 글자 크기를 정한다 (1920×1080에서 세 장이 꽉 차 보이도록).
// 세 장 모두 들어가는 가장 큰 크기를 공통으로 쓰고, 최소 크기로도 넘치면 "…"로 줄인다.
// 화면 크기·문장 길이마다 달라서 CSS 고정값 대신 실제 높이로 계산한다.
var BOARD_FONT_MAX = 24, BOARD_FONT_MIN = 13;
function fitBoardText(){
  var els = Array.prototype.slice.call(document.querySelectorAll('#boardCard .board-card .lw-text'));
  if(!els.length || window.innerWidth <= 768) return;

  els.forEach(function(el){ el.style.webkitLineClamp = 'unset'; el.style.display = 'block'; });
  var size = BOARD_FONT_MAX;
  for(; size > BOARD_FONT_MIN; size -= 0.5){
    els.forEach(function(el){ el.style.fontSize = size + 'px'; });
    if(els.every(function(el){ return el.scrollHeight <= el.clientHeight + 1; })) break;
  }
  els.forEach(function(el){
    el.style.fontSize = size + 'px';
    el.style.display = '';
    var lh = parseFloat(getComputedStyle(el).lineHeight) || size * 1.65;
    el.style.webkitLineClamp = String(Math.max(1, Math.floor((el.clientHeight + 1) / lh)));
  });
}

function renderBoard(){
  var stack = document.getElementById('boardCard');
  var dots = document.getElementById('boardDots');
  if(!stack) return;
  fillBoardSelect();

  var list = boardRotation();
  var shown = [];

  if(_boardPinned){
    // 고른 친구를 맨 위에, 그 뒤로 순서상 다음 친구들을 채운다
    shown.push(_boardPinned);
    var start = list.findIndex(function(s){ return s.id === _boardPinned; });
    for(var k = 1; shown.length < BOARD_SLOTS && k <= list.length; k++){
      var nx = list[((start < 0 ? -1 : start) + k + list.length) % list.length];
      if(nx && shown.indexOf(nx.id) < 0) shown.push(nx.id);
    }
  } else {
    if(!list.length){
      var noDays = weekDays(lastWeekMonday()).length === 0;
      stack.innerHTML = '<div class="lw-msg">' + (noDays
        ? '지난주는 전체 휴원이었어요. 이번 주 기록이 다음 주 보드에 올라옵니다!'
        : '아직 보드에 올릴 지난주 기록이 없어요.') + '</div>';
      if(dots) dots.innerHTML = '';
      renderBoardControls();
      return;
    }
    _boardIdx = _boardIdx % list.length;
    for(var j = 0; j < Math.min(BOARD_SLOTS, list.length); j++){
      shown.push(list[(_boardIdx + j) % list.length].id);
    }
  }

  stack.innerHTML = shown.map(function(sid, i){
    return '<div class="board-card' + (_boardPinned && i === 0 ? ' pinned' : '') + '">' + lastWeekHtml(sid, false) + '</div>';
  }).join('');
  stack.classList.remove('slide'); void stack.offsetWidth; stack.classList.add('slide');
  fitBoardText();

  renderBoardControls();
  if(!dots) return;
  if(_boardPinned){
    dots.innerHTML = '<span class="board-pin">📌 선택한 친구 · 잠시 후 순환</span>';
  } else if(list.length <= BOARD_SLOTS){
    dots.innerHTML = '';
  } else if(list.length > 12){
    dots.innerHTML = '<span class="board-count">' + (_boardIdx + 1) + ' / ' + list.length + '</span>';
  } else {
    var on = shown.map(function(sid){ return list.findIndex(function(s){ return s.id === sid; }); });
    dots.innerHTML = list.map(function(_, i){ return '<i class="' + (on.indexOf(i) > -1 ? 'on' : '') + '"></i>'; }).join('');
  }
}

window.addEventListener('resize', function(){ clearTimeout(window._fitT); window._fitT = setTimeout(fitBoardText, 150); });

function boardNext(){
  if(_boardPinned || _boardPaused) return;
  var home = document.getElementById('screen-home');
  if(home && !home.classList.contains('active')) return;   // 다른 화면에서는 돌리지 않는다
  if(boardRotation().length <= BOARD_SLOTS) return;          // 모두 한 화면에 보이면 돌릴 필요 없음
  _boardIdx++;
  renderBoard();
}

// ----- 보드 조작: 이전·다음 화살표, 일시정지(❚❚)·재생(▶) -----
// 일시정지 후 재생을 누르지 않으면 10초 뒤 저절로 다시 돈다 (공용 PC에 멈춘 채 방치되지 않도록).
// 멈춘 동안 화살표를 누르면 "아직 읽는 중"으로 보고 10초를 다시 센다.
var BOARD_PAUSE_MS = 10000;
var _boardPaused = false, _boardPauseUntil = 0, _boardPauseTick = null;

function restartBoardTimer(){
  clearInterval(_boardTimer);
  _boardTimer = setInterval(boardNext, BOARD_INTERVAL_MS);   // 손으로 넘긴 직후 바로 또 넘어가지 않게 4초를 새로 센다
}

function boardStep(d){
  if(_boardPinned){                                          // 고정 중이면 풀고 순환 위치에서 이어 간다
    clearTimeout(_boardResumeTimer);
    var start = boardRotation().findIndex(function(s){ return s.id === _boardPinned; });
    if(start > -1) _boardIdx = start;
    _boardPinned = null;
    var sel = document.getElementById('boardSelect');
    if(sel) sel.value = '';
  }
  var n = boardRotation().length;
  if(n > BOARD_SLOTS) _boardIdx = ((_boardIdx + d) % n + n) % n;
  renderBoard();
  restartBoardTimer();
  if(_boardPaused) startPauseCountdown();
}

function pauseBoard(){
  _boardPaused = true;
  startPauseCountdown();
}

function startPauseCountdown(){
  _boardPauseUntil = Date.now() + BOARD_PAUSE_MS;
  clearInterval(_boardPauseTick);
  _boardPauseTick = setInterval(function(){
    if(Date.now() >= _boardPauseUntil) resumeBoard();
    else renderBoardControls();
  }, 250);
  renderBoardControls();
}

function resumeBoard(){
  _boardPaused = false;
  clearInterval(_boardPauseTick);
  restartBoardTimer();
  renderBoardControls();
}

function renderBoardControls(){
  var nav = document.getElementById('boardNav');
  var play = document.getElementById('boardPlayBtn');
  if(!nav || !play) return;
  // 세 명 이하라 순환하지 않을 때는 조작 버튼을 감춘다
  nav.classList.toggle('hidden', boardRotation().length <= BOARD_SLOTS);
  if(_boardPaused){
    var sec = Math.max(1, Math.ceil((_boardPauseUntil - Date.now()) / 1000));
    play.textContent = '▶ ' + sec;
    play.title = '다시 재생 (' + sec + '초 뒤 자동 재생)';
    play.classList.add('paused');
  } else {
    play.textContent = '❚❚';
    play.title = '잠시 멈춤';
    play.classList.remove('paused');
  }
}

function pinBoard(sidStr){
  clearTimeout(_boardResumeTimer);
  _boardPinned = sidStr ? Number(sidStr) : null;
  if(_boardPinned){
    _boardResumeTimer = setTimeout(function(){
      _boardPinned = null;
      var sel = document.getElementById('boardSelect');
      if(sel) sel.value = '';
      renderBoard();
    }, BOARD_RESUME_MS);
  }
  renderBoard();
}

document.addEventListener('DOMContentLoaded', function(){
  var sel = document.getElementById('boardSelect');
  if(sel){
    sel.addEventListener('change', function(){
      pinBoard(this.value);
      // 드롭다운을 쓴 뒤에도 다음 학생이 바로 번호를 입력할 수 있게 입력칸으로 돌려 둔다
      var input = document.getElementById('numInput');
      if(input) setTimeout(function(){ input.focus(); }, 50);
    });
  }
  renderBoard();
  restartBoardTimer();

  // 버튼을 누른 뒤에도 다음 학생이 바로 번호를 칠 수 있게 입력칸으로 커서를 돌려 둔다
  var backToInput = function(){ var input = document.getElementById('numInput'); if(input) setTimeout(function(){ input.focus(); }, 50); };
  var prev = document.getElementById('boardPrevBtn');  if(prev) prev.addEventListener('click', function(){ boardStep(-1); backToInput(); });
  var next = document.getElementById('boardNextBtn');  if(next) next.addEventListener('click', function(){ boardStep(1); backToInput(); });
  var play = document.getElementById('boardPlayBtn');  if(play) play.addEventListener('click', function(){ _boardPaused ? resumeBoard() : pauseBoard(); backToInput(); });

});


// ===== 설정: AI 연결 (Claude API 키, 원장님) =====
// 키는 NAS에만 저장된다. 화면에는 끝 4자리만 보인다. 이 기기에는 남지 않는다.
function renderKeyStatus(){
  var el = document.getElementById('keyStatus');
  if(!el || ROLE_RANK[META.role] < ROLE_RANK.admin) return;
  api('GET', '/api/reports/status').then(function(a){
    el.className = 'key-status ' + (a.hasKey ? 'on' : 'off');
    el.textContent = a.hasKey ? ('✅ 등록됨 (••••••••' + a.keyTail + ')') : '⚠️ 등록된 키가 없습니다. 지난주 보드에 AI 문장 없이 통계만 표시됩니다.';
    var del = document.getElementById('keyDelBtn'); if(del) del.hidden = !a.hasKey;
  }).catch(function(){});
}

function saveClaudeKey(){
  var input = document.getElementById('keyInput');
  var k = (input.value || '').trim().replace(/^["']|["']$/g, '');
  if(!k){ showToast('키를 붙여 넣어 주세요.'); return; }
  if(k.indexOf('sk-ant-') !== 0 && !confirm('Claude API 키는 보통 sk-ant- 로 시작합니다. 그래도 저장할까요?')) return;
  api('PUT', '/api/ai/key', { key: k }).then(function(){
    input.value = '';
    renderKeyStatus();
    showToast('✅ AI 키를 NAS에 저장했습니다. [연결 테스트]로 확인해 보세요.');
  }).catch(apiFail);
}

function deleteClaudeKey(){
  if(!confirm('등록된 AI 키를 NAS에서 삭제할까요?\n삭제하면 지난주 리포트가 자동으로 만들어지지 않습니다.')) return;
  api('PUT', '/api/ai/key', { key: '' }).then(function(){
    renderKeyStatus();
    showToast('AI 키를 삭제했습니다.');
  }).catch(apiFail);
}

async function testClaudeKey(){
  var btn = document.getElementById('keyTestBtn');
  if((document.getElementById('keyInput').value || '').trim()){ showToast('붙여 넣은 키를 먼저 [저장]해 주세요.'); return; }
  btn.disabled = true; btn.textContent = '확인 중...';
  try {
    var r = await api('POST', '/api/ai/test', {});
    if(r.ok) alert('✅ AI 연결 성공!\n\n받은 문장 예시:\n' + r.text);
    else alert('❌ AI 연결 실패\n\n' + r.error);
  } catch(e){
    alert('❌ ' + ((e && e.message) || 'NAS에 연결하지 못했습니다.'));
  } finally {
    btn.disabled = false; btn.textContent = '연결 테스트';
  }
}

// ===== 백업 알림 =====
// 모든 데이터가 이 PC의 브라우저 안에만 있으므로, 백업 파일이 유일한 안전장치다.
var LAST_BACKUP_KEY = 'acad-last-backup';
var BACKUP_REMIND_DAYS = 7;

function daysSinceBackup(){
  var t = 0;
  try { t = Number(localStorage.getItem(LAST_BACKUP_KEY)) || 0; } catch(e){}
  return t ? Math.floor((Date.now() - t) / 86400000) : null;   // null = 한 번도 안 함
}

function renderBackupInfo(){
  var el = document.getElementById('backupInfo');
  if(!el) return;
  var d = daysSinceBackup();
  var late = d === null || d >= BACKUP_REMIND_DAYS;
  el.className = 'backup-info' + (late ? ' late' : '');
  el.textContent = d === null ? '⚠️ 아직 백업한 적이 없습니다. 지금 한 번 백업해 두세요.'
    : d === 0 ? '✅ 마지막 백업: 오늘'
    : (late ? '⚠️ ' : '✅ ') + '마지막 백업: ' + d + '일 전' + (late ? ' — 백업을 권장합니다.' : '');
}

document.addEventListener('DOMContentLoaded', function(){
  var kSave = document.getElementById('keySaveBtn');   if(kSave) kSave.addEventListener('click', saveClaudeKey);
  var kTest = document.getElementById('keyTestBtn');   if(kTest) kTest.addEventListener('click', testClaudeKey);
  var kDel  = document.getElementById('keyDelBtn');    if(kDel)  kDel.addEventListener('click', deleteClaudeKey);
  renderBackupInfo();

  // 출결 기록이 있는데 백업이 오래됐으면 켤 때 한 번 알려 준다
  var d = daysSinceBackup();
  if(Object.keys(DB.attendance).length && (d === null || d >= BACKUP_REMIND_DAYS)){
    setTimeout(function(){
      showToast('💾 ' + (d === null ? '아직 백업한 적이 없습니다.' : '마지막 백업이 ' + d + '일 전입니다.') + ' 데이터 관리에서 백업해 주세요.');
    }, 1500);
  }
});


// ===== 업데이트 확인 알림 =====
// 업데이트 파일(SBCP_Update_*.exe)은 프로그램 파일만 바꾼다.
// 새 버전으로 처음 열렸을 때 한 번만 알려 주어, 업데이트가 적용됐는지 눈으로 확인할 수 있게 한다.
var LAST_VERSION_KEY = 'acad-last-version';
var WHATS_NEW = '이제 NAS에 저장됩니다. 모든 기기가 같은 출결을 봅니다.';

document.addEventListener('DOMContentLoaded', function(){
  var prev = null;
  try { prev = localStorage.getItem(LAST_VERSION_KEY); localStorage.setItem(LAST_VERSION_KEY, APP_VERSION); } catch(e){ return; }
  if(prev && prev !== APP_VERSION){
    setTimeout(function(){ showToast('✅ 업데이트가 적용되었습니다. ' + WHATS_NEW); }, 2500);
  }
});


// ===== 화면 설정: 사이드바 숨기기 · 화면 자동 맞춤 · 시작 시 전체 화면 =====
// 출결 데스크 PC 전용 화면 설정이라 출결 DB와 분리해 이 브라우저에만 저장한다 (백업 대상 아님).
var UI_KEY = 'acad-ui';
var UI_DEFAULT = { sidebar:'hidden', autoFull:'on', scale:'auto' };
var UI = (function(){
  try { return Object.assign({}, UI_DEFAULT, JSON.parse(localStorage.getItem(UI_KEY) || '{}')); }
  catch(e){ return Object.assign({}, UI_DEFAULT); }
})();
function saveUi(){ try { localStorage.setItem(UI_KEY, JSON.stringify(UI)); } catch(e){} }

// 자동 맞춤 기준 크기: 화면 전체를 이 크기에 맞춰 비율대로 줄이거나(작은 모니터) 키운다(큰 모니터, v1.8~)
// 예) 1600×900 → 약 83%, 1920×1080 → 100%, 3160×1680 → 약 156%
// 높이 1080은 출결 데스크(랭킹 3칸·리포트 3장)가 스크롤 없이 들어가는 높이(1920×1080 설계 기준),
// 폭은 사이드바를 숨기면 그만큼(260px) 덜 필요하다.
var FIT_BASE_H = 1080, FIT_BASE_W_SIDEBAR = 1920, FIT_BASE_W_NOSIDEBAR = 1660;
var FIT_MAX_ZOOM = 2;   // 자동 확대 상한 (4K 같은 아주 큰 화면에서 지나치게 커지지 않도록)

function currentZoom(){
  if(window.innerWidth <= 768) return 1;                  // 모바일 배치는 따로 있으므로 건드리지 않는다
  if(UI.scale !== 'auto') return Number(UI.scale) || 1;
  var baseW = UI.sidebar === 'shown' ? FIT_BASE_W_SIDEBAR : FIT_BASE_W_NOSIDEBAR;
  return Math.min(FIT_MAX_ZOOM, window.innerWidth / baseW, window.innerHeight / FIT_BASE_H);
}

function applyScale(){
  var z = Math.round(currentZoom() * 1000) / 1000;
  document.documentElement.style.zoom = (z === 1) ? '' : String(z);
  document.documentElement.style.setProperty('--ui-zoom', String(z));
  var info = document.getElementById('uiScaleInfo');
  if(info) info.textContent = '현재 화면 ' + window.innerWidth + '×' + window.innerHeight + ' → ' + Math.round(z * 100) + '% 로 표시 중';
}

function applySidebar(){
  document.body.classList.toggle('sidebar-hidden', UI.sidebar !== 'shown');
  document.body.classList.remove('sidebar-open');
}

function renderUiSettings(){
  document.querySelectorAll('[data-ui]').forEach(function(group){
    var key = group.getAttribute('data-ui');
    group.querySelectorAll('.tone-btn').forEach(function(b){
      b.classList.toggle('active', b.getAttribute('data-v') === String(UI[key]));
    });
  });
  var sel = document.getElementById('uiScaleSelect');
  if(sel) sel.value = String(UI.scale);
  applyScale();
}

// ----- 전체 화면 -----
// 브라우저는 사용자의 클릭·키 입력 없이 웹페이지가 스스로 전체 화면이 되는 것을 막는다.
// 그래서 (1) 설치 파일이 만든 바로가기가 브라우저를 --start-fullscreen 으로 켜고,
//         (2) 그렇게 켜지지 않았을 때는 첫 키 입력·클릭 순간에 전체 화면으로 바꾼다 (한 번만).
function isFullscreenLike(){
  return !!document.fullscreenElement
    || (Math.abs(window.innerWidth - screen.width) < 3 && Math.abs(window.innerHeight - screen.height) < 3);   // F11 상태
}
function enterFullscreen(){
  var el = document.documentElement;
  if(!isFullscreenLike() && el.requestFullscreen) el.requestFullscreen().catch(function(){});
}
var _autoFullTried = false;
function autoFullscreenOnce(){
  if(_autoFullTried) return;
  _autoFullTried = true;                                   // Esc로 나간 뒤에는 다시 강제하지 않는다
  if(UI.autoFull === 'on') enterFullscreen();
}

applySidebar();
applyScale();

window.addEventListener('resize', applyScale);
document.addEventListener('keydown', autoFullscreenOnce, true);
document.addEventListener('pointerdown', autoFullscreenOnce, true);

document.addEventListener('DOMContentLoaded', function(){
  var menu = document.getElementById('menuBtn');
  if(menu) menu.addEventListener('click', function(){ document.body.classList.toggle('sidebar-open'); });
  var backdrop = document.getElementById('sidebarBackdrop');
  if(backdrop) backdrop.addEventListener('click', function(){ document.body.classList.remove('sidebar-open'); });
  document.addEventListener('keydown', function(e){ if(e.key === 'Escape') document.body.classList.remove('sidebar-open'); });

  document.querySelectorAll('[data-ui] .tone-btn').forEach(function(b){
    b.addEventListener('click', function(){
      var key = b.parentNode.getAttribute('data-ui');
      UI[key] = b.getAttribute('data-v');
      saveUi();
      if(key === 'sidebar') applySidebar();
      renderUiSettings();
      setTimeout(function(){ fitBoardText(); fitRoster(); }, 300);
    });
  });
  var sel = document.getElementById('uiScaleSelect');
  if(sel) sel.addEventListener('change', function(){
    UI.scale = this.value; saveUi(); renderUiSettings(); setTimeout(function(){ fitBoardText(); fitRoster(); }, 300);
  });
  var full = document.getElementById('fullToggleBtn');
  if(full) full.addEventListener('click', function(){
    if(document.fullscreenElement) document.exitFullscreen(); else enterFullscreen();
  });
  renderUiSettings();
});


// ===== NAS 버전: 비밀번호 · 자동 잠금 · 다른 기기 변경 반영 =====
// 설계서 3절. 권한은 서버가 판단하고, 화면은 그 결과(META.role)를 보고 창을 띄울 뿐이다.

var _unlockedBySession = false;   // 이번에 5분짜리로 연 화면이 있는가 (원장님, 또는 데스크의 선생님)
var _lockResolve = null, _lockRole = null;
var IDLE_LOCK_MS = 5 * 60 * 1000;
var _lastActivity = Date.now();

function roleLabel(r){ return r === 'admin' ? '원장님' : r === 'teacher' ? '선생님' : ''; }

function renderLockBadge(){
  var b = document.getElementById('lockBadge');
  if(!b) return;
  var open = META.role !== 'public';
  b.classList.toggle('unlocked', open);
  b.textContent = (open ? '🔓 ' + roleLabel(META.role) + ' (잠그기)' : '🔒 잠김') + (META.desk ? ' · 데스크' : '');
}

function lockBadgeClick(){
  if(META.role === 'public'){ requireRole('teacher'); return; }
  if(!confirm('이 기기를 잠글까요?\n다시 쓰려면 비밀번호를 넣어야 합니다.')) return;
  api('POST', '/api/auth/forget').then(function(){
    _unlockedBySession = false;
    return loadState();
  }).then(function(){ enforceTabRole(); showToast('🔒 잠갔습니다.'); }).catch(apiFail);
}

// 필요한 권한이 없으면 비밀번호 창을 띄운다. 열리면 true, 취소하면 false
function requireRole(role){
  if(ROLE_RANK[META.role] >= ROLE_RANK[role]) return Promise.resolve(true);
  if(META.needsSetup){ openSetup(); return Promise.resolve(false); }
  return new Promise(function(resolve){
    if(_lockResolve) _lockResolve(false);
    _lockResolve = resolve; _lockRole = role;
    document.getElementById('lockTitle').textContent = role === 'admin' ? '🔑 원장님 비밀번호' : '🔑 선생님 비밀번호';
    document.getElementById('lockDesc').textContent = role === 'admin'
      ? '원장님만 쓰는 메뉴입니다. 5분 동안 쓰지 않으면 다시 잠깁니다.'
      : (META.desk ? '출결 데스크에서는 비밀번호를 기억하지 않습니다. 5분 동안 쓰지 않으면 다시 잠깁니다.'
                   : '선생님 공용 비밀번호를 넣어 주세요. 이 폰에서는 한 번만 넣으면 됩니다.');
    document.getElementById('lockRememberRow').hidden = !(role === 'teacher' && !META.desk);
    document.getElementById('lockRemember').checked = true;
    document.getElementById('lockErr').textContent = '';
    var pw = document.getElementById('lockPw');
    pw.value = '';
    document.getElementById('lockMov').classList.add('show');
    setTimeout(function(){ pw.focus(); }, 50);
  });
}

function submitLock(){
  var role = _lockRole;
  var pw = document.getElementById('lockPw');
  var remember = role === 'teacher' && !META.desk && document.getElementById('lockRemember').checked;
  var btn = document.getElementById('lockOkBtn');
  if(!pw.value){ document.getElementById('lockErr').textContent = '비밀번호를 넣어 주세요.'; return; }
  btn.disabled = true;
  api('POST', '/api/auth/unlock', { role: role, password: pw.value, remember: remember }).then(function(){
    if(!remember) _unlockedBySession = true;
    _lastActivity = Date.now();
    return loadState();
  }).then(function(){
    document.getElementById('lockMov').classList.remove('show');
    var r = _lockResolve; _lockResolve = null;
    renderAll(false);
    if(r) r(true);
  }).catch(function(e){
    document.getElementById('lockErr').textContent = e.message;
    pw.value = ''; pw.focus();
  }).then(function(){ btn.disabled = false; });
}

function cancelLock(){
  document.getElementById('lockMov').classList.remove('show');
  var r = _lockResolve; _lockResolve = null;
  if(r) r(false);
  var home = document.getElementById('screen-home');
  if(home && home.classList.contains('active')) setTimeout(function(){ document.getElementById('numInput').focus(); }, 50);
}

// 5분짜리 잠금 해제를 끝낸다 (출결 화면으로 돌아오거나 5분 동안 쓰지 않았을 때)
function lockNow(){
  _unlockedBySession = false;
  return api('POST', '/api/auth/lock').then(loadState).then(enforceTabRole).catch(function(){});
}

// 지금 보는 화면을 볼 권한이 없어졌으면 출결 화면으로 돌아간다
function enforceTabRole(){
  var active = document.querySelector('.screen.active');
  var id = active ? active.id.replace('screen-', '') : 'home';
  if(ROLE_RANK[META.role] < ROLE_RANK[TAB_ROLE[id] || 'public']) showTab('home');
}

['pointerdown', 'keydown', 'touchstart'].forEach(function(ev){
  document.addEventListener(ev, function(){ _lastActivity = Date.now(); }, true);
});
var _lastPing = Date.now();
setInterval(function(){
  // 입력 중(최근 1분 안에 조작)이면 NAS 쪽 5분 잠금도 함께 늘린다. 칸을 채우는 사이에 서버만 먼저 잠기지 않게
  if(_unlockedBySession && Date.now() - _lastActivity < 60000 && Date.now() - _lastPing > 60000){
    _lastPing = Date.now();
    api('GET', '/api/ping').catch(function(){});
  }
  if(_unlockedBySession && Date.now() - _lastActivity > IDLE_LOCK_MS){
    var active = document.querySelector('.screen.active');
    var away = active && active.id !== 'screen-home';
    lockNow().then(function(){
      if(away) showToast('🔒 5분 동안 쓰지 않아 다시 잠갔습니다.');
    });
  }
}, 15000);

document.addEventListener('keydown', function(e){
  var mov = document.getElementById('lockMov');
  if(mov && mov.classList.contains('show')){
    if(e.key === 'Enter'){ e.preventDefault(); submitLock(); }
    if(e.key === 'Escape') cancelLock();
  }
});

// ----- 처음 설치 -----
function openSetup(){
  document.getElementById('setupErr').textContent = '';
  document.getElementById('setupMov').classList.add('show');
  setTimeout(function(){ document.getElementById('setupCode').focus(); }, 50);
}
function submitSetup(){
  var v = function(id){ return document.getElementById(id).value; };
  var err = document.getElementById('setupErr');
  if(v('setupTeacher') !== v('setupTeacher2')){ err.textContent = '선생님 비밀번호 두 칸이 서로 다릅니다.'; return; }
  if(v('setupAdmin') !== v('setupAdmin2')){ err.textContent = '원장님 비밀번호 두 칸이 서로 다릅니다.'; return; }
  api('POST', '/api/setup', { code: v('setupCode').trim(), teacherPassword: v('setupTeacher'), adminPassword: v('setupAdmin') }).then(function(){
    document.getElementById('setupMov').classList.remove('show');
    ['setupCode','setupTeacher','setupTeacher2','setupAdmin','setupAdmin2'].forEach(function(id){ document.getElementById(id).value = ''; });
    return loadState();
  }).then(function(){
    alert('✅ 설치가 끝났습니다.\n\n다음 순서:\n1. 설정 → 데이터 관리에서 예전 프로그램의 백업 파일을 불러오거나, 학생 관리에서 원생을 등록하세요.\n2. 학원 PC라면 설정에서 "출결 데스크 모드"를 켜 주세요.');
  }).catch(function(e){ err.textContent = e.message; });
}

// ----- 설정: 출결 데스크 모드, 비밀번호 바꾸기 (원장님) -----
function renderSecurity(){
  var st = document.getElementById('deskStatus');
  if(!st) return;
  st.className = 'key-status ' + (META.desk ? 'on' : 'off');
  st.textContent = META.desk ? '✅ 이 기기는 출결 데스크(학원 PC)입니다.' : '이 기기는 출결 데스크가 아닙니다. (선생님 폰 등)';
  document.getElementById('deskToggleBtn').textContent = META.desk ? '출결 데스크 모드 끄기' : '이 기기를 출결 데스크로 지정';
}
function toggleDeskMode(){
  var on = !META.desk;
  if(on && !confirm('이 기기를 출결 데스크(복도의 학원 PC)로 지정할까요?\n\n이 기기에서는 선생님 비밀번호도 기억하지 않습니다.')) return;
  api('POST', '/api/auth/desk', { on: on }).then(loadState).then(function(){
    renderSecurity();
    showToast(on ? '✅ 출결 데스크로 지정했습니다.' : '출결 데스크 모드를 껐습니다.');
  }).catch(apiFail);
}
function changePassword(which){
  var input = document.getElementById(which === 'teacher' ? 'pwTeacherNew' : 'pwAdminNew');
  var pw = input.value;
  if(pw.length < 4){ showToast('비밀번호는 4자 이상으로 정해 주세요.'); return; }
  var msg = which === 'teacher'
    ? '선생님 공용 비밀번호를 바꿀까요?\n모든 선생님 폰에서 새 비밀번호를 다시 넣어야 합니다.'
    : '원장님 비밀번호를 바꿀까요?\n새 비밀번호를 꼭 기억해 두세요.';
  if(!confirm(msg)) return;
  api('POST', '/api/auth/password', { which: which, password: pw }).then(function(){
    input.value = '';
    showToast('✅ 비밀번호를 바꿨습니다.');
  }).catch(apiFail);
}

// ----- 화면 다시 그리기 -----
function renderAll(boardChanged){
  var active = document.querySelector('.screen.active');
  var id = active ? active.id.replace('screen-', '') : 'home';
  renderRecent(); renderRank3Group(); renderRoster(); renderLuckyBoard();
  if(boardChanged) renderBoard();
  if(id === 'students') renderStudents();
  if(id === 'settings'){ renderHolidays(); renderSecurity(); renderEventStatus(); }
  if(id === 'report') renderAutoStatus();
  renderLockBadge();
}

var _refreshTimer = null;
function refreshFromServer(){
  var oldWeekly = JSON.stringify(DB.weekly);
  return loadState().then(function(){
    renderAll(JSON.stringify(DB.weekly) !== oldWeekly);
    enforceTabRole();
    if(META.needsSetup) openSetup();
  }).catch(function(){});
}
function startEvents(){
  if(!window.EventSource) { setInterval(refreshFromServer, 30000); return; }
  var es = new EventSource('/api/events');
  es.onmessage = function(ev){
    var d = {}; try { d = JSON.parse(ev.data); } catch(e){}
    if(d.v !== META.version){ clearTimeout(_refreshTimer); _refreshTimer = setTimeout(refreshFromServer, 300); }
  };
}

// ----- 시작 -----
document.addEventListener('DOMContentLoaded', function(){
  var origShowTab = showTab;
  // 설정 화면을 열 때 보안 칸도 그린다
  showTab = function(n){ origShowTab(n); if(n === 'settings') renderSecurity(); };

  loadState().then(function(){
    var d = srvNow();
    document.getElementById('dateChip').textContent = d.toLocaleDateString('ko-KR',{month:'long',day:'numeric',weekday:'short'});
    document.getElementById('rankMonthLabel').textContent = (d.getMonth()+1)+'월 기준';
    renderAll(true);
    if(META.needsSetup) openSetup();
    startEvents();
  }).catch(function(e){
    showResult('error', 'NAS에 연결할 수 없습니다', e.message);
  });
});

// ===== 선생님 화면: 오늘 출결 + 학부모 연락 (설계서 3-1, 5-4절) =====
// 선생님 공용 비밀번호로 연다. 폰 세로 화면 기준.
TAB_ROLE.teacher = 'teacher';
var _tcFilter = 'all';

function tcDate(){
  var el = document.getElementById('tcDate');
  if(el && !el.value) el.value = today();
  return (el && el.value) || today();
}
function tcStatus(sid, date){
  var r = DB.attendance[date] && DB.attendance[date][sid];
  if(!r || !r.inTime) return { key:'none', label:'미등원', r:null };
  if(r.outTime) return { key:'out', label:'하원 ' + r.outTime, r:r };
  return { key:'in', label:'등원 ' + r.inTime, r:r };
}
function setTcFilter(f){ _tcFilter = f; renderTeacher(); }

function renderTeacher(){
  var list = document.getElementById('tcList');
  if(!list) return;
  var date = tcDate();
  var q = (document.getElementById('tcSearch').value || '').trim();
  var sorted = [].concat(DB.students).sort(function(a,b){ return a.no.localeCompare(b.no); });
  var cnt = { all:sorted.length, in:0, out:0, none:0 };
  sorted.forEach(function(s){ cnt[tcStatus(s.id, date).key]++; });
  var holiday = !isOperatingDay(date);
  var chips = [['all','전체'],['in','🟢 등원'],['out','🟠 하원'],['none','⚪ 미등원']];
  document.getElementById('tcChips').innerHTML = chips.map(function(c){
    return '<button class="tc-chip' + (_tcFilter===c[0] ? ' on' : '') + '" onclick="setTcFilter(\'' + c[0] + '\')">'
      + c[1] + ' ' + cnt[c[0]] + '</button>';
  }).join('') + (holiday ? '<span class="tc-holiday">휴원일·주말</span>' : '');

  var rows = sorted.filter(function(s){
    if(_tcFilter !== 'all' && tcStatus(s.id, date).key !== _tcFilter) return false;
    return !q || s.name.indexOf(q) >= 0 || s.no.indexOf(q) >= 0;
  });
  if(!rows.length){
    list.innerHTML = '<div class="tc-empty">' + (DB.students.length ? '해당하는 학생이 없습니다' : '등록된 학생이 없습니다') + '</div>';
    return;
  }
  list.innerHTML = rows.map(function(s){
    var st = tcStatus(s.id, date);
    var times = st.r ? (st.r.inTime + ' → ' + (st.r.outTime || '수업 중')) : '';
    var sel = _tcMulti && _tcSel[s.id];
    return '<button class="tc-row ' + st.key + (sel ? ' sel' : '') + '" onclick="tcRowClick(' + s.id + ')">'
      + (_tcMulti ? '<span class="tc-check">' + (sel ? '☑' : '☐') + '</span>' : '')
      + '<span class="stu-badge">' + escHtml(s.no) + '</span>'
      + '<span class="tc-name">' + escHtml(s.name) + '<small>' + (times || '&nbsp;') + '</small></span>'
      + (ptOn() ? '<span class="tc-pt' + (ptBal(s.id) < 0 ? ' neg' : '') + '">' + fmtPt(ptBal(s.id)) + '<small>P</small></span>' : '')
      + '<span class="tc-state">' + escHtml(st.key === 'none' ? '미등원' : (st.key === 'in' ? '등원' : '하원')) + '</span>'
      + '</button>';
  }).join('');
}

function telHref(phone){ return String(phone || '').replace(/[^0-9]/g, ''); }
function tcContactRow(label, phone, sms){
  if(!phone) return '<div class="tc-contact none"><b>' + label + '</b><span>번호 없음</span></div>';
  var n = telHref(phone);
  return '<div class="tc-contact"><b>' + label + '</b><span>' + escHtml(phone)
    + (sms ? '' : ' <em>자동문자 끔</em>') + '</span>'
    + '<a class="tc-btn call" href="tel:' + n + '">📞 전화</a>'
    + '<a class="tc-btn sms" href="sms:' + n + '">💬 문자</a></div>';
}

var _tcOpenId = null;
function openTcStudent(id){
  _tcOpenId = id;
  renderTcSheet();
  document.getElementById('tcMov').classList.add('show');
}
function renderTcSheet(){
  var s = DB.students.find(function(x){ return x.id === _tcOpenId; });
  var sheet = document.getElementById('tcSheet');
  if(!s){ document.getElementById('tcMov').classList.remove('show'); return; }
  var date = tcDate(), st = tcStatus(s.id, date), stat = DB.stats[s.id];
  var ym = date.slice(0,7);
  var dates = Object.keys(DB.attendance).filter(function(d){
    return DB.attendance[d][s.id] && DB.attendance[d][s.id].inTime;
  }).sort().reverse().slice(0, 10);
  var hist = dates.length ? dates.map(function(d){
    var r = DB.attendance[d][s.id];
    var w = ['일','월','화','수','목','금','토'][new Date(d + 'T00:00:00').getDay()];
    return '<div class="tc-hist"><span>' + d.slice(5).replace('-', '/') + ' (' + w + ')</span><span>'
      + r.inTime + ' → ' + (r.outTime || '—') + '</span></div>';
  }).join('') : '<div class="tc-empty">출결 기록이 없습니다</div>';
  sheet.innerHTML =
      '<div class="tc-head"><span class="stu-badge">' + escHtml(s.no) + '</span><div><div class="mtitle">' + escHtml(s.name) + '</div>'
    + '<div class="tc-sub">' + (s.level ? 'Lv ' + escHtml(s.level) + ' · ' : '') + (date === today() ? '오늘 ' : date.slice(5).replace('-','/') + ' ') + escHtml(st.label) + '</div></div></div>'
    + (ptOn() ? '<div class="pt-box"><div class="pt-bal"><span>현재 포인트</span><b class="' + (ptBal(s.id) < 0 ? 'neg' : '') + '">' + fmtPt(ptBal(s.id)) + '</b>'
        + '<small>누적 상점 ' + fmtPt(ptMerit(s.id)) + '</small></div>'
        + '<div class="pt-actions"><button class="tc-btn merit" onclick="openGive(\'merit\', [' + s.id + '])">⭐ 상점</button>'
        + '<button class="tc-btn demerit" onclick="openGive(\'demerit\', [' + s.id + '])">⚠️ 벌점</button>'
        + '<button class="tc-btn spend" onclick="openGive(\'spend\', [' + s.id + '])">🛒 매점</button></div></div>' : '')
    + '<div class="tc-sec">학부모 연락</div>'
    + tcContactRow('엄마', s.momPhone, s.momSms) + tcContactRow('아빠', s.dadPhone, s.dadSms)
    + '<div class="tc-note">전화·문자는 이 폰의 번호로 연결됩니다.</div>'
    + '<div class="tc-sec">출결 기록 · ' + Number(ym.slice(5)) + '월 출석 ' + ((stat && stat.monthly[ym]) || 0) + '일 · 🔥 연속 ' + liveStreak(s.id) + '일</div>'
    + hist
    + (ptOn() ? '<div class="tc-sec">포인트 기록</div><div id="tcPtHist" class="pt-hist"><div class="tc-empty">불러오는 중…</div></div>' : '')
    + '<div class="mbtns"><button class="mc" onclick="closeMov(\'tcMov\')">닫기</button></div>';
  if(ptOn()) loadPtHistory(s.id);
}

document.addEventListener('DOMContentLoaded', function(){
  var prevShow = showTab;
  showTab = function(n){
    if(n === 'teacher'){
      document.querySelectorAll('.screen').forEach(function(s){ s.classList.remove('active'); });
      document.querySelectorAll('.side-item').forEach(function(t){ t.classList.remove('active'); });
      document.getElementById('screen-teacher').classList.add('active');
      document.getElementById('tab-teacher').classList.add('active');
      document.getElementById('tcDate').value = today();
      renderTcWho();
      renderTeacher();
      return;
    }
    prevShow(n);
  };
  var prevRender = renderAll;
  var firstRender = true;
  renderAll = function(b){
    prevRender(b);
    // 선생님 폰(데스크가 아닌 좁은 화면)이 기억된 상태로 열리면 바로 '오늘 출결'을 보여 준다
    if(firstRender){
      firstRender = false;
      if(!META.desk && !META.needsSetup && ROLE_RANK[META.role] >= 1 && window.innerWidth <= 768){ showTab('teacher'); return; }
    }
    // 잠기면 연락처 창을 닫는다
    if(ROLE_RANK[META.role] < 1) document.getElementById('tcMov').classList.remove('show');
    var active = document.querySelector('.screen.active');
    if(active && active.id === 'screen-teacher'){ renderTcWho(); renderTeacher(); }
    if(document.getElementById('tcMov').classList.contains('show')) renderTcSheet();
  };
});

// ===== 포인트 (설계서 9절) =====
// 잔액은 서버가 기록에서 계산해 준다 (DB.points.summary). 학원 화면(비밀번호 없음)에는 오지 않는다.
var PT_TEACHER_KEY = 'sbcp-pt-teacher';
var KIND_KO = { merit:'상점', demerit:'벌점', spend:'매점' };
function ptOn(){ return !!(DB.points && DB.points.config); }
function ptCfg(){ return DB.points.config; }
function ptBal(sid){ var x = DB.points && DB.points.summary[sid]; return x ? x.balance : 0; }
function ptMerit(sid){ var x = DB.points && DB.points.summary[sid]; return x ? x.merit : 0; }
function fmtPt(n){ n = Number(n) || 0; return (n < 0 ? '−' : '') + Math.abs(n).toLocaleString('ko-KR'); }
function fmtSigned(n){ return (n > 0 ? '+' : '') + fmtPt(n); }
function ptTeachers(){ return ptCfg().teachers.filter(function(t){ return !t.hidden; }); }
// 선생님 폰은 고른 이름을 기억한다. 학원 PC(데스크)는 매번 고른다.
function ptMyTeacher(){
  if(META.desk || !ptOn()) return '';
  var n = localStorage.getItem(PT_TEACHER_KEY) || '';
  return ptTeachers().some(function(t){ return t.name === n; }) ? n : '';
}
function setMyTeacher(n){ if(!META.desk) localStorage.setItem(PT_TEACHER_KEY, n); renderTcWho(); }
function renderTcWho(){
  var b = document.getElementById('tcWho'), m = document.getElementById('tcMultiBtn');
  if(!b) return;
  b.hidden = !ptOn() || META.desk;
  m.hidden = !ptOn();
  if(ptOn()) b.textContent = '👤 ' + (ptMyTeacher() || '선생님 고르기') + ' ▾';
}

// 등원 팝업: 학생 본인이 자기 포인트를 잠깐 본다
function showRecordPoints(pt){
  var el = document.getElementById('recPoints');
  if(!el) return;
  if(!pt){ el.hidden = true; return; }
  el.hidden = false;
  el.innerHTML = (pt.added ? '<b>+' + fmtPt(pt.added) + '</b> · ' : '') + '현재 포인트 <b>' + fmtPt(pt.balance) + '</b>점';
}

// ----- 여러 명 고르기 -----
var _tcMulti = false, _tcSel = {};
function toggleTcMulti(on){
  _tcMulti = on === undefined ? !_tcMulti : on;
  _tcSel = {};
  document.getElementById('tcMultiBtn').classList.toggle('on', _tcMulti);
  renderTcBar(); renderTeacher();
}
function tcRowClick(id){
  if(!_tcMulti) return openTcStudent(id);
  if(_tcSel[id]) delete _tcSel[id]; else _tcSel[id] = true;
  renderTcBar(); renderTeacher();
}
function tcSelectedIds(){ return Object.keys(_tcSel).map(Number); }
function tcSelectAll(){
  // 지금 화면에 보이는 학생(거르기·검색 결과)만
  document.querySelectorAll('#tcList .tc-row').forEach(function(el){
    var m = /tcRowClick\((\d+)\)/.exec(el.getAttribute('onclick')); if(m) _tcSel[m[1]] = true;
  });
  renderTcBar(); renderTeacher();
}
function renderTcBar(){
  var bar = document.getElementById('tcBar');
  bar.hidden = !_tcMulti;
  document.getElementById('tcBarCount').textContent = tcSelectedIds().length + '명 선택';
}

// ----- 선생님 이름 고르기 -----
var _pickResolve = null;
function pickTeacher(force){
  return new Promise(function(resolve){
    var mine = ptMyTeacher();
    if(mine && !force){ resolve(mine); return; }
    _pickResolve = resolve;
    _give = null;
    document.getElementById('ptSheet').innerHTML = '<div class="mtitle">👤 누구신가요?</div>'
      + '<div class="pt-teachers">' + ptTeachers().map(function(t){
          return '<button class="pt-chip' + (t.name === mine ? ' on' : '') + '" data-t="' + escHtml(t.name) + '" onclick="pickTeacherDone(this.dataset.t)">' + escHtml(t.name) + '</button>';
        }).join('') + '</div>'
      + (META.desk ? '<div class="tc-note">학원 PC에서는 매번 고릅니다.</div>' : '<div class="tc-note">이 폰에서 기억합니다. 위쪽 이름을 눌러 바꿀 수 있어요.</div>')
      + '<div class="mbtns"><button class="mc" onclick="closeGive()">닫기</button></div>';
    document.getElementById('ptMov').classList.add('show');
  });
}
function pickTeacherDone(name){
  setMyTeacher(name);
  document.getElementById('ptMov').classList.remove('show');
  var r = _pickResolve; _pickResolve = null;
  if(r) r(name);
}

// ----- 상점·벌점·매점 창 -----
var _give = null;   // { kind, ids, teacher, reasonId, itemId }
function openGive(kind, ids){
  if(!ptOn()) return;
  if(!ids || !ids.length){ showToast('학생을 먼저 골라 주세요.'); return; }
  _give = { kind: kind, ids: ids, teacher: ptMyTeacher(), reasonId: null, itemId: null };
  renderGive();
  document.getElementById('ptMov').classList.add('show');
}
function closeGive(){
  document.getElementById('ptMov').classList.remove('show');
  _give = null;
  if(_pickResolve){ var r = _pickResolve; _pickResolve = null; r(''); }
}
function giveNames(){
  var names = _give.ids.map(function(id){ var s = DB.students.find(function(x){ return x.id === id; }); return s ? s.name : '?'; });
  return names.length <= 3 ? names.join(', ') : names.slice(0, 3).join(', ') + ' 외 ' + (names.length - 3) + '명';
}
function renderGive(){
  var g = _give, cfg = ptCfg();
  var title = { merit:'⭐ 상점 주기', demerit:'⚠️ 벌점', spend:'🛒 매점 교환' }[g.kind];
  var h = '<div class="mtitle">' + title + '</div><div class="tc-sub pt-who">' + escHtml(giveNames())
    + (g.kind === 'spend' ? ' · 현재 <b>' + fmtPt(ptBal(g.ids[0])) + '</b>점' : '') + '</div>';
  h += '<div class="tc-sec">선생님</div><div class="pt-teachers">' + ptTeachers().map(function(t){
    return '<button class="pt-chip' + (g.teacher === t.name ? ' on' : '') + '" data-t="' + escHtml(t.name) + '" onclick="giveTeacher(this.dataset.t)">' + escHtml(t.name) + '</button>';
  }).join('') + '</div>';
  if(g.kind === 'spend'){
    var bal = ptBal(g.ids[0]);
    var items = cfg.items.filter(function(i){ return !i.hidden; });
    h += '<div class="tc-sec">물건</div><div class="pt-grid">' + (items.length ? items.map(function(i){
      var no = i.price > bal;
      return '<button class="pt-opt' + (g.itemId === i.id ? ' on' : '') + '"' + (no ? ' disabled' : '') + ' onclick="giveItem(\'' + i.id + '\')">'
        + escHtml(i.name) + '<b>' + fmtPt(i.price) + '</b></button>';
    }).join('') : '<div class="tc-empty">매점 물건이 없습니다 (원장님 설정)</div>') + '</div>';
  } else {
    var rs = cfg.reasons.filter(function(r){ return r.kind === g.kind && !r.hidden; });
    var sign = g.kind === 'merit' ? '+' : '−';
    h += '<div class="tc-sec">이유</div><div class="pt-grid">' + rs.map(function(r){
      return '<button class="pt-opt ' + g.kind + (g.reasonId === r.id ? ' on' : '') + '" onclick="giveReason(\'' + r.id + '\')">'
        + escHtml(r.name) + '<b>' + sign + fmtPt(r.amount) + '</b>' + (r.exempt ? '<small>한도 제외</small>' : '') + '</button>';
    }).join('') + '</div>'
      + '<div class="tc-sec">직접 입력</div><div class="pt-custom">'
      + '<input type="text" id="ptReason" placeholder="이유" maxlength="30" oninput="giveCustom()">'
      + '<input type="number" id="ptAmount" placeholder="점수" min="1" inputmode="numeric" oninput="giveCustom()"></div>';
  }
  h += '<div class="lock-err" id="ptErr"></div>'
    + '<div class="mbtns"><button class="mc" onclick="closeGive()">취소</button><button class="mk" id="ptOkBtn" onclick="submitGive()">확인</button></div>';
  var keep = g.kind !== 'spend' && document.getElementById('ptReason') ? [document.getElementById('ptReason').value, document.getElementById('ptAmount').value] : null;
  document.getElementById('ptSheet').innerHTML = h;
  if(keep){ document.getElementById('ptReason').value = keep[0]; document.getElementById('ptAmount').value = keep[1]; }
}
function giveTeacher(n){ _give.teacher = n; setMyTeacher(n); renderGive(); }
function giveItem(id){ _give.itemId = id; renderGive(); }
function giveReason(id){
  _give.reasonId = id;
  var a = document.getElementById('ptReason'), b = document.getElementById('ptAmount');
  if(a){ a.value = ''; b.value = ''; }
  renderGive();
}
function giveCustom(){
  if(_give.reasonId){
    _give.reasonId = null;
    document.querySelectorAll('#ptSheet .pt-opt.on').forEach(function(el){ el.classList.remove('on'); });
  }
}
function submitGive(){
  var g = _give, err = document.getElementById('ptErr');
  err.textContent = '';
  if(!g.teacher){ err.textContent = '선생님 이름을 골라 주세요.'; return; }
  var req;
  if(g.kind === 'spend'){
    if(!g.itemId){ err.textContent = '물건을 골라 주세요.'; return; }
    req = api('POST', '/api/points/spend', { studentId: g.ids[0], itemId: g.itemId, teacher: g.teacher });
  } else {
    var body = { kind: g.kind, studentIds: g.ids, teacher: g.teacher };
    if(g.reasonId) body.reasonId = g.reasonId;
    else {
      body.reason = document.getElementById('ptReason').value.trim();
      body.amount = Number(document.getElementById('ptAmount').value);
      if(!body.reason || !(body.amount >= 1)){ err.textContent = '이유 버튼을 누르거나, 이유와 점수(1 이상)를 적어 주세요.'; return; }
    }
    req = api('POST', '/api/points', body);
  }
  var btn = document.getElementById('ptOkBtn'); btn.disabled = true;
  req.then(function(r){
    var msg = g.kind === 'spend' ? '🛒 교환했습니다. 남은 포인트 ' + fmtPt(r.balance) + '점'
      : '✅ ' + giveNames() + ' ' + fmtSigned(r.amount) + ' (' + r.reason + ')';
    document.getElementById('ptMov').classList.remove('show');
    _give = null;
    if(_tcMulti) toggleTcMulti(false);
    showToast(msg);
    return refreshFromServer();
  }).catch(function(e){
    btn.disabled = false;
    if(e.status === 401) return enforceTabRole();
    err.textContent = e.message;
  });
}

// ----- 학생별 기록 + 취소 -----
var SRC_KO = { attend:'출석', improve:'향상', keep:'유지' };
function ptRowHtml(r, withName){
  var canceled = !!r.canceledAt;
  var label = r.source === 'manual' ? KIND_KO[r.kind] : '자동';
  return '<div class="pt-rec' + (canceled ? ' canceled' : '') + '">'
    + '<span class="pt-rec-when">' + r.date.slice(5).replace('-', '/') + ' ' + r.time + '</span>'
    + '<span class="pt-rec-what">' + (withName ? '<b>' + escHtml(r.no + ' ' + r.name) + '</b> ' : '')
    + '<em class="k-' + r.kind + '">' + label + '</em> ' + escHtml(r.reason)
    + '<small>' + escHtml(r.teacher) + (canceled ? ' · 취소됨 (' + escHtml(r.canceledBy || '') + ')' : '') + '</small></span>'
    + '<span class="pt-rec-amt ' + (r.amount < 0 ? 'neg' : 'pos') + '">' + fmtSigned(r.amount) + '</span>'
    + (canceled ? '' : '<button class="pt-cancel" onclick="cancelPoint(' + r.id + ',\'' + r.date + '\',' + (withName ? 'true' : 'false') + ')">취소</button>')
    + '</div>';
}
function loadPtHistory(sid){
  api('GET', '/api/points/student/' + sid).then(function(r){
    var box = document.getElementById('tcPtHist');
    if(!box || _tcOpenId !== sid) return;
    box.innerHTML = r.history.length ? r.history.slice(0, 30).map(function(x){ return ptRowHtml(x, false); }).join('')
      : '<div class="tc-empty">포인트 기록이 없습니다</div>';
  }).catch(function(){});
}
function cancelPoint(id, date, fromLog){
  var past = date !== today();
  var go = past
    ? requireRole('admin').then(function(ok){ return ok ? '' : null; })
    : pickTeacher(false);
  go.then(function(teacher){
    if(teacher === null || (!past && !teacher)) return;
    if(!confirm((past ? '지난 날짜 기록입니다. ' : '') + '이 포인트 기록을 취소할까요?')) return;
    return api('POST', '/api/points/' + id + '/cancel', past ? {} : { teacher: teacher }).then(function(){
      showToast('✅ 취소했습니다.');
      if(fromLog) loadPtLog();
      return refreshFromServer();
    });
  }).catch(apiFail);
}

// ----- 데이터 관리: 전체 포인트 기록 (원장님) -----
function ptLogRange(){
  var f = document.getElementById('ptLogFrom'), t = document.getElementById('ptLogTo');
  if(!t.value) t.value = today();
  if(!f.value){ var d = srvNow(); d.setDate(d.getDate() - 30); f.value = fmtDate(d); }
  return { from: f.value, to: t.value };
}
function loadPtLog(){
  var r = ptLogRange(), box = document.getElementById('ptLog');
  box.innerHTML = '<div class="tc-empty">불러오는 중…</div>';
  api('GET', '/api/points/log?from=' + r.from + '&to=' + r.to).then(function(j){
    box.innerHTML = j.rows.length ? j.rows.map(function(x){ return ptRowHtml(x, true); }).join('')
      : '<div class="tc-empty">기간 안에 기록이 없습니다</div>';
  }).catch(function(e){ box.innerHTML = '<div class="tc-empty">' + escHtml(e.message) + '</div>'; });
}
function dlPtCsv(){
  var r = ptLogRange();
  location.href = '/api/points.csv?from=' + r.from + '&to=' + r.to;
}

// ----- 설정: 포인트 설정 (원장님) -----
var _ptDraft = null;
function renderPtCfgSummary(){
  var el = document.getElementById('ptCfgSummary');
  if(!el || !ptOn()) return;
  var c = ptCfg();
  el.innerHTML = '매점 물건 ' + c.items.filter(function(i){ return !i.hidden; }).length + '개 · 이유 버튼 ' + c.reasons.filter(function(r){ return !r.hidden; }).length + '개 · 선생님 '
    + ptTeachers().length + '명<br>출석 상점 ' + (c.auto.attendOn ? '+' + c.auto.attend : '끔') + ' · 하루 한도 '
    + (c.limit.mode === 'student' ? '학생 1명당 ' + fmtPt(c.limit.perStudent) : c.limit.mode === 'teacher' ? '선생님 1명당 ' + fmtPt(c.limit.perTeacher) : '없음');
}
function openPtConfig(){
  if(!ptOn()) return;
  _ptDraft = JSON.parse(JSON.stringify(ptCfg()));
  renderPtConfig();
  document.getElementById('ptCfgMov').classList.add('show');
}
function closePtConfig(){ document.getElementById('ptCfgMov').classList.remove('show'); _ptDraft = null; }
function ptCfgRow(list, i, fields){
  var x = _ptDraft[list][i];
  return '<div class="pc-row' + (x.hidden ? ' hidden-row' : '') + '">'
    + fields.map(function(f){
        if(f === 'name') return '<input class="pc-name" value="' + escHtml(x.name) + '" maxlength="30" onchange="ptSet(\'' + list + '\',' + i + ',\'name\',this.value)">';
        if(f === 'amount' || f === 'price') return '<input class="pc-num" type="number" min="1" value="' + x[f] + '" onchange="ptSet(\'' + list + '\',' + i + ',\'' + f + '\',Number(this.value))">';
        if(f === 'exempt') return '<label class="pc-chk"><input type="checkbox"' + (x.exempt ? ' checked' : '') + ' onchange="ptSet(\'' + list + '\',' + i + ',\'exempt\',this.checked)">한도 제외</label>';
        return '';
      }).join('')
    + '<label class="pc-chk"><input type="checkbox"' + (x.hidden ? ' checked' : '') + ' onchange="ptSet(\'' + list + '\',' + i + ',\'hidden\',this.checked)">숨김</label>'
    + '<button class="pc-mv" onclick="ptMove(\'' + list + '\',' + i + ',-1)">↑</button>'
    + '<button class="pc-mv" onclick="ptMove(\'' + list + '\',' + i + ',1)">↓</button>'
    + '</div>';
}
function renderPtConfig(){
  var d = _ptDraft;
  var idx = function(list, pred){ var out = []; d[list].forEach(function(x, i){ if(!pred || pred(x)) out.push(i); }); return out; };
  var sec = function(title, list, pred, fields, addArg){
    return '<div class="tc-sec">' + title + '</div>'
      + idx(list, pred).map(function(i){ return ptCfgRow(list, i, fields); }).join('')
      + '<button class="pc-add" onclick="ptAdd(\'' + list + '\',\'' + (addArg || '') + '\')">+ 추가</button>';
  };
  var a = d.auto, l = d.limit;
  var h = '<div class="mtitle">⭐ 포인트 설정</div>'
    + '<p class="holiday-desc">숨긴 항목은 선생님 화면에 나오지 않습니다. 이름이나 점수를 바꿔도 <b>지난 기록은 그대로</b>입니다.</p>'
    + sec('상점 이유 버튼 (이름 · 점수)', 'reasons', function(x){ return x.kind === 'merit'; }, ['name', 'amount', 'exempt'], 'merit')
    + sec('벌점 이유 버튼 (이름 · 점수)', 'reasons', function(x){ return x.kind === 'demerit'; }, ['name', 'amount'], 'demerit')
    + sec('매점 물건 (이름 · 가격)', 'items', null, ['name', 'price'])
    + sec('선생님 이름', 'teachers', null, ['name'])
    + '<div class="tc-sec">자동 상점</div>'
    + '<div class="pc-row"><label class="pc-chk"><input type="checkbox" id="pcAttendOn"' + (a.attendOn ? ' checked' : '') + '>출석 상점</label><input class="pc-num" type="number" min="0" id="pcAttend" value="' + a.attend + '">점 (등원할 때, 하루 1회)</div>'
    + '<div class="pc-row"><label class="pc-chk"><input type="checkbox" id="pcImproveOn"' + (a.improveOn ? ' checked' : '') + '>출석 향상 보너스</label>최대 <input class="pc-num" type="number" min="0" id="pcImproveMax" value="' + a.improveMax + '">점 (매주 월요일)</div>'
    + '<div class="pc-row"><label class="pc-chk"><input type="checkbox" id="pcKeepOn"' + (a.keepOn ? ' checked' : '') + '>출석 유지 보너스</label><input class="pc-num" type="number" min="0" id="pcKeep" value="' + a.keep + '">점 (매주 월요일)</div>'
    + '<div class="tc-sec">하루 상점 한도 (직접 준 상점만, 한도 제외 버튼은 빠짐)</div>'
    + '<div class="pc-row"><label class="pc-chk"><input type="radio" name="pcLimit" value="student"' + (l.mode === 'student' ? ' checked' : '') + '>학생 1명당</label><input class="pc-num" type="number" min="1" id="pcPerStudent" value="' + l.perStudent + '">점</div>'
    + '<div class="pc-row"><label class="pc-chk"><input type="radio" name="pcLimit" value="teacher"' + (l.mode === 'teacher' ? ' checked' : '') + '>선생님 1명당</label><input class="pc-num" type="number" min="1" id="pcPerTeacher" value="' + l.perTeacher + '">점</div>'
    + '<div class="pc-row"><label class="pc-chk"><input type="radio" name="pcLimit" value="none"' + (l.mode === 'none' ? ' checked' : '') + '>한도 없음</label></div>'
    + '<div class="lock-err" id="pcErr"></div>'
    + '<div class="mbtns"><button class="mc" onclick="closePtConfig()">닫기</button><button class="mk" onclick="savePtConfig()">저장</button></div>';
  // 다시 그려도 자동 상점·한도 입력값이 날아가지 않게 먼저 읽어 둔다
  if(document.getElementById('pcAttend')) readPtAutoInputs();
  document.getElementById('ptCfgSheet').innerHTML = h;
}
function readPtAutoInputs(){
  var v = function(id){ return Number(document.getElementById(id).value); }, c = function(id){ return document.getElementById(id).checked; };
  _ptDraft.auto = { attendOn: c('pcAttendOn'), attend: v('pcAttend'), improveOn: c('pcImproveOn'), improveMax: v('pcImproveMax'), keepOn: c('pcKeepOn'), keep: v('pcKeep') };
  var m = document.querySelector('input[name="pcLimit"]:checked');
  _ptDraft.limit = { mode: m ? m.value : 'student', perStudent: v('pcPerStudent'), perTeacher: v('pcPerTeacher') };
}
function ptSet(list, i, k, v){ _ptDraft[list][i][k] = v; if(k === 'hidden') renderPtConfig(); }
function ptMove(list, i, dir){
  var arr = _ptDraft[list], x = arr[i];
  // 같은 종류(상점/벌점)끼리만 자리를 바꾼다
  var j = i + dir;
  while(j >= 0 && j < arr.length && list === 'reasons' && arr[j].kind !== x.kind) j += dir;
  if(j < 0 || j >= arr.length) return;
  arr[i] = arr[j]; arr[j] = x;
  renderPtConfig();
}
function ptAdd(list, kind){
  if(list === 'reasons') _ptDraft.reasons.push({ id:'', kind: kind, name:'', amount: 10, exempt:false, hidden:false });
  if(list === 'items') _ptDraft.items.push({ id:'', name:'', price: 100, hidden:false });
  if(list === 'teachers') _ptDraft.teachers.push({ id:'', name:'', hidden:false });
  renderPtConfig();
  var rows = document.querySelectorAll('#ptCfgSheet .pc-name');
  // 방금 추가한 칸으로 커서를 옮긴다
  var target = Array.prototype.filter.call(rows, function(el){ return !el.value; });
  if(target.length) target[0].focus();
}
function savePtConfig(){
  readPtAutoInputs();
  document.getElementById('pcErr').textContent = '';
  api('PUT', '/api/points/config', _ptDraft).then(function(){
    closePtConfig();
    showToast('✅ 포인트 설정을 저장했습니다.');
    return refreshFromServer();
  }).catch(function(e){
    if(e.status === 401) return enforceTabRole();
    document.getElementById('pcErr').textContent = e.message;
  });
}

document.addEventListener('DOMContentLoaded', function(){
  var prevShow = showTab;
  showTab = function(n){
    prevShow(n);
    if(n === 'settings') renderPtCfgSummary();
    if(n === 'data' && ptOn()) loadPtLog();
  };
  var prevRender = renderAll;
  renderAll = function(b){
    prevRender(b);
    if(ROLE_RANK[META.role] < 2) document.getElementById('ptCfgMov').classList.remove('show');
    if(ROLE_RANK[META.role] < 1){
      document.getElementById('ptMov').classList.remove('show');
      if(_tcMulti) toggleTcMulti(false);
    } else if(_give && document.getElementById('ptMov').classList.contains('show')) renderGive();
    renderTcWho();
    var active = document.querySelector('.screen.active');
    if(active && active.id === 'screen-settings') renderPtCfgSummary();
  };
});

// ===== 학부모 자동 문자 (원장님 설정, 설계서 5절) =====
var SMS_STATUS_KO = { pending:'대기', sent:'보냄', failed:'못 보냄', canceled:'취소' };
var _smsLast = null;
function loadSmsStatus(fillForm){
  if(ROLE_RANK[META.role] < 2) return Promise.resolve();
  return api('GET', '/api/sms').then(function(st){
    _smsLast = st;
    var c = st.config, n = st.counts, el = document.getElementById('smsStatus');
    var parts = [c.enabled ? '🟢 켜짐' : '⚪ 꺼짐', '대기 ' + n.pending + '건', '오늘 보냄 ' + n.sentToday + '건'];
    if(n.failed) parts.push('⚠️ 못 보냄 ' + n.failed + '건');
    var warn = '';
    if(c.enabled && !(c.url && c.username && c.hasPassword)) warn = '<br>발송 앱 주소·아이디·비밀번호를 넣어야 보냅니다. (그 전까지 문자는 대기열에 쌓입니다)';
    else if(st.health.lastError && (!st.health.lastOkAt || st.health.lastErrorAt > st.health.lastOkAt)) warn = '<br>⚠️ ' + escHtml(st.health.lastError);
    el.innerHTML = parts.join(' · ') + warn;
    el.className = 'key-status' + (n.failed || warn ? ' warn' : '');
    if(fillForm){
      document.getElementById('smsEnabled').checked = c.enabled;
      document.getElementById('smsUrl').value = c.url;
      document.getElementById('smsUser').value = c.username;
      document.getElementById('smsPw').value = '';
      document.getElementById('smsPw').placeholder = c.hasPassword ? '저장됨 (바꿀 때만 입력)' : '발송 앱에 나온 비밀번호';
    }
    if(document.getElementById('smsMov').classList.contains('show')) renderSmsLog();
  }).catch(function(){});
}
function saveSmsConfig(){
  var body = {
    enabled: document.getElementById('smsEnabled').checked,
    url: document.getElementById('smsUrl').value.trim(),
    username: document.getElementById('smsUser').value.trim(),
    password: document.getElementById('smsPw').value
  };
  api('PUT', '/api/sms/config', body).then(function(){
    showToast('✅ 문자 설정을 저장했습니다.');
    return loadSmsStatus(true);
  }).catch(apiFail);
}
function smsTest(){
  var to = document.getElementById('smsTestTo').value.trim();
  if(!to){ showToast('시험 문자를 받을 번호를 넣어 주세요.'); return; }
  showToast('📨 보내는 중…');
  api('POST', '/api/sms/test', { to: to }).then(function(){
    showToast('✅ 시험 문자를 보냈습니다. 폰에서 확인해 주세요.');
    loadSmsStatus(false);
  }).catch(function(e){ apiFail(e); loadSmsStatus(false); });
}
function openSmsLog(){
  document.getElementById('smsMov').classList.add('show');
  renderSmsLog();
  loadSmsStatus(false);
}
function renderSmsLog(){
  var st = _smsLast, box = document.getElementById('smsSheet');
  if(!st){ box.innerHTML = '<div class="tc-empty">불러오는 중…</div>'; return; }
  // 기기 시계·시간대와 상관없이 NAS(한국) 시각으로 보여 준다
  var fmtT = function(ms){ if(!ms) return ''; return new Date(ms).toLocaleString('ko-KR', { timeZone:'Asia/Seoul', month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', hour12:false }); };
  box.innerHTML = '<div class="mtitle">📱 자동 문자 기록</div>'
    + '<p class="holiday-desc">최근 40건입니다. 원장님 폰이 학원 와이파이에 없으면 <b>대기</b>로 쌓였다가 돌아오면 보냅니다. 12시간 안에 못 보낸 문자는 <b>못 보냄</b>이 됩니다.</p>'
    + (st.counts.failed ? '<div class="key-actions"><button class="holiday-fixed-btn" onclick="smsRetry()">못 보낸 ' + st.counts.failed + '건 다시 보내기</button></div>' : '')
    + (st.recent.length ? st.recent.map(function(r){
        return '<div class="sms-rec s-' + r.status + '"><div class="sms-head"><b>' + (r.name ? escHtml(r.no + ' ' + r.name) : '시험 발송') + '</b> · ' + (r.name ? escHtml(r.who) : escHtml(r.to))
          + ' <span class="sms-st">' + SMS_STATUS_KO[r.status] + (r.status === 'pending' && r.tries ? ' (다시 시도 ' + r.tries + '회)' : '') + '</span>'
          + '<span class="sms-time">' + fmtT(r.sentAt || r.createdAt) + '</span>'
          + (r.status === 'pending' ? '<button class="pt-cancel" onclick="smsCancel(' + r.id + ')">취소</button>' : '') + '</div>'
          + '<div class="sms-body">' + escHtml(r.body).replace(/\n/g, '<br>') + '</div>'
          + (r.error && r.status !== 'sent' ? '<div class="sms-err">' + escHtml(r.error) + '</div>' : '') + '</div>';
      }).join('') : '<div class="tc-empty">아직 문자 기록이 없습니다</div>')
    + '<div class="mbtns"><button class="mc" onclick="closeMov(\'smsMov\')">닫기</button></div>';
}
function smsRetry(){ api('POST', '/api/sms/retry').then(function(r){ showToast('다시 보낼 ' + r.count + '건을 대기열에 넣었습니다.'); return loadSmsStatus(false); }).catch(apiFail); }
function smsCancel(id){
  if(!confirm('이 문자를 보내지 않을까요?')) return;
  api('POST', '/api/sms/' + id + '/cancel').then(function(){ return loadSmsStatus(false); }).catch(apiFail);
}
document.addEventListener('DOMContentLoaded', function(){
  var prevShow = showTab;
  showTab = function(n){ prevShow(n); if(n === 'settings') loadSmsStatus(true); };
  var prevRender = renderAll;
  renderAll = function(b){
    prevRender(b);
    if(ROLE_RANK[META.role] < 2){ document.getElementById('smsMov').classList.remove('show'); return; }
    var active = document.querySelector('.screen.active');
    if(active && active.id === 'screen-settings') loadSmsStatus(false);
  };
});

// ===== 설정: 이벤트 관리 (럭키 드로우, 원장님) — 설계서 7절 =====
// 원장님 화면에도 당첨자 이름은 나오지 않는다. 뽑혔는지·대상이 몇 명인지만 보인다.
function renderEventConfig(){
  var c = luckyCfg();
  var box = document.getElementById('evExList');
  if(!box || ROLE_RANK[META.role] < ROLE_RANK.admin) return;
  document.getElementById('evEnabled').checked = !!c.enabled;
  document.getElementById('evDate').value = c.date || '';
  document.getElementById('evCount').value = c.count || 5;
  document.getElementById('evPrize').value = c.prize || '';
  document.getElementById('evReprint').value = c.reprintUntil || '';
  var ex = c.exclude || [];
  box.innerHTML = DB.students.length ? DB.students.map(function(s){
    return '<label class="ev-ex"><input type="checkbox" value="' + Number(s.id) + '"' + (ex.indexOf(s.id) >= 0 ? ' checked' : '') + '>'
      + '<span class="ev-no">' + escHtml(s.no) + '</span>' + escHtml(s.name) + '</label>';
  }).join('') : '<div class="hist-empty">등록된 원생이 없습니다.</div>';
  var countEx = function(){ document.getElementById('evExCount').textContent = '(' + box.querySelectorAll('input:checked').length + '명)'; };
  box.onchange = countEx; countEx();
  renderEventStatus();
}
function renderEventStatus(){
  var el = document.getElementById('evStatus');
  if(!el) return;
  var c = luckyCfg(), td = today(), txt, on = false;
  if(!c.enabled || !c.date)          txt = '꺼져 있습니다.';
  else if(c.date < td)               txt = mmdd(c.date) + ' 이벤트가 끝났습니다. 공개된 당첨자 ' + luckyRevealed().length + '명' + (c.canPrint ? ' · 데이터 관리에서 명단 재인쇄 가능' : '');
  else if(c.drawn)                 { txt = '✅ 오늘 추첨 완료 (대상 ' + c.poolSize + '명 중 ' + c.total + '명, 비공개) · 공개 ' + luckyRevealed().length + '명'; on = true; }
  else if(c.date === td)             txt = '⚠️ 오늘인데 아직 뽑지 못했습니다. 대상 학생이 ' + (c.eligibleNow || 0) + '명입니다.';
  else                             { txt = '📅 ' + mmdd(c.date) + ' 0시에 추첨합니다. 지금 기준 대상 ' + (c.eligibleNow || 0) + '명 · 당첨 ' + c.count + '명 · ' + (c.prize || ''); on = true; }
  el.className = 'key-status ' + (on ? 'on' : 'off');
  el.textContent = txt;
}
function saveEventConfig(){
  var body = {
    enabled: document.getElementById('evEnabled').checked,
    date: document.getElementById('evDate').value,
    count: Number(document.getElementById('evCount').value),
    prize: document.getElementById('evPrize').value.trim(),
    reprintUntil: document.getElementById('evReprint').value,
    exclude: Array.prototype.map.call(document.querySelectorAll('#evExList input:checked'), function(i){ return Number(i.value); })
  };
  var c = luckyCfg();
  if(c.drawn && body.date === c.date && !confirm('오늘 추첨은 이미 끝났습니다.\n인원·제외 학생을 바꿔도 다시 뽑지 않습니다. 저장할까요?')) return;
  api('PUT', '/api/lucky/config', body).then(loadState).then(function(){
    renderEventConfig(); renderLuckyBoard();
    showToast('✅ 이벤트 설정을 저장했습니다.');
  }).catch(apiFail);
}

// 기록 팝업을 보고 있는 학생이 누르거나 스크롤하면 자동 닫힘 시간을 다시 센다
(function(){
  var card = document.getElementById('recordCard');
  if(!card) return;
  ['pointerdown', 'wheel', 'scroll', 'touchstart'].forEach(function(ev){
    card.addEventListener(ev, function(e){
      if(e.target && e.target.id === 'recordCloseBtn') return;
      bumpRecordAutoClose();
    }, { passive: true });
  });
})();
