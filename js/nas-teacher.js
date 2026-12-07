// ===== NAS 버전: 선생님 폰 화면 (설계서 12절 3단계, 5-4절) =====
// - "출결 확인": 오늘 누가 왔는지·갔는지, 학생을 누르면 이번 달 출석·연속·포인트·학부모 연락처
// - 학부모 연락처의 📞 전화, 💬 문자 버튼은 누른 선생님 폰의 전화·문자 앱을 연다
// - 원생 관리(원장님)의 학생 추가·수정 창에 엄마·아빠 연락처와 "문자 받기" 칸을 붙인다
// - 폰(출결 데스크가 아닌 좁은 화면)으로 열면 출결 데스크 대신 "출결 확인"으로 시작한다
(function(){
  'use strict';
  if(!window.NAS) return;

  var filter = 'all';
  var query = '';
  var openSid = null;

  function $(id){ return document.getElementById(id); }
  function esc(s){ return escHtml(s == null ? '' : String(s)); }
  function phoneFmt(p){
    p = String(p || '').replace(/\D/g, '');
    if(p.length === 11) return p.slice(0,3) + '-' + p.slice(3,7) + '-' + p.slice(7);
    if(p.length === 10) return p.slice(0,3) + '-' + p.slice(3,6) + '-' + p.slice(6);
    return p;
  }
  function isPhone(){ return window.matchMedia('(max-width: 768px)').matches && !NAS.status().desk; }

  function build(){
    var css = document.createElement('style');
    css.textContent =
      '.nas-phone #tab-home{display:none}' +
      '.td-pills{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px}' +
      '.td-pill{border:none;border-radius:999px;padding:8px 14px;font-weight:700;font-size:14px;font-family:inherit;cursor:pointer;background:var(--white);color:var(--text2)}' +
      '.td-pill.on{background:var(--navy-solid,#05055d);color:#fff}' +
      '.td-list{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:8px;overflow-y:auto;flex:1;min-height:0;align-content:start;padding-bottom:20px}' +
      '.td-row{display:flex;align-items:center;gap:12px;background:var(--white);border-radius:16px;padding:12px 14px;cursor:pointer}' +
      '.td-row .st{font-size:13px;font-weight:700;border-radius:999px;padding:4px 10px;white-space:nowrap}' +
      '.st-in{background:#e6f7ee;color:#1f8a57}.st-out{background:#fff1e6;color:#c2620e}.st-none{background:var(--gray);color:var(--text2)}' +
      '.td-wrap{display:flex;flex-direction:column;height:100%;min-height:0}' +
      '.td-sec{margin:14px 0 6px;font-size:13px;font-weight:700;color:var(--text2)}' +
      '.td-stats{display:grid;grid-template-columns:repeat(3,1fr);gap:6px}' +
      '.td-stats div{background:var(--gray);border-radius:12px;padding:10px;text-align:center;font-size:12px;color:var(--text2)}' +
      '.td-stats b{display:block;font-size:20px;color:var(--navy);font-family:Outfit,sans-serif}' +
      '.td-days{display:flex;gap:4px;flex-wrap:wrap}.td-days span{font-size:11px;border-radius:8px;padding:4px 6px;background:var(--gray);color:var(--text2)}' +
      '.td-days span.y{background:#e6f7ee;color:#1f8a57;font-weight:700}' +
      '.td-contact{display:flex;align-items:center;gap:8px;padding:10px 0;border-bottom:1px dashed #eee}' +
      '.td-contact .who{font-weight:700;min-width:34px}.td-contact .num{flex:1;font-family:Outfit,sans-serif;font-size:16px}' +
      '.td-contact a{text-decoration:none;border-radius:12px;padding:10px 12px;font-weight:700;font-size:14px;background:var(--pink);color:#fff;white-space:nowrap}' +
      '.td-contact a.sms{background:var(--teal,#5ac5bf)}' +
      '.td-badge{display:table;font-size:11px;border-radius:6px;padding:2px 6px;margin-top:3px;background:var(--teal-light,#e6f9f8);color:#2a8f89;font-family:\'Noto Sans KR\',sans-serif}' +
      '.nas-contact{border-top:1px dashed #ddd;margin-top:6px;padding-top:6px}' +
      '.nas-contact .row{display:flex;gap:8px;align-items:center}.nas-contact .row input[type=text]{flex:1}' +
      '.nas-contact label.ck{display:flex;gap:4px;align-items:center;font-size:13px;white-space:nowrap}';
    document.head.appendChild(css);

    // 메뉴에 "출결 확인" 추가 (출결 데스크 바로 다음)
    var home = $('tab-home');
    var tab = document.createElement('button');
    tab.className = 'side-item';
    tab.id = 'tab-today';
    tab.setAttribute('onclick', "goTab('today')");
    tab.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/><path d="M8.5 15.5l2 2 4-4"/></svg>출결 확인';
    home.parentNode.insertBefore(tab, home.nextSibling);

    var screen = document.createElement('div');
    screen.className = 'screen';
    screen.id = 'screen-today';
    screen.innerHTML =
      '<div class="page-header"><div><div class="page-title">출결 확인</div>' +
      '<div class="page-sub" id="tdSub"></div></div></div>' +
      '<div class="td-wrap">' +
      '<div class="pt-bar" style="margin-bottom:10px"><input class="pt-search" id="tdSearch" placeholder="번호 또는 이름으로 찾기" inputmode="search"></div>' +
      '<div class="td-pills" id="tdPills"></div>' +
      '<div class="td-list" id="tdList"></div></div>';
    var settingsScreen = $('screen-settings');
    settingsScreen.parentNode.insertBefore(screen, settingsScreen);

    var mov = document.createElement('div');
    mov.className = 'mov';
    mov.id = 'tdMov';
    mov.addEventListener('click', function(e){ if(e.target === mov) closeSheet(); });
    document.body.appendChild(mov);

    $('tdSearch').addEventListener('input', function(){ query = this.value.trim().toLowerCase(); renderList(); });
    $('tdPills').addEventListener('click', function(e){
      var f = e.target.getAttribute('data-f');
      if(f){ filter = f; renderList(); }
    });
    $('tdList').addEventListener('click', function(e){
      var row = e.target.closest('.td-row');
      if(row) openSheet(Number(row.getAttribute('data-sid')));
    });

    addContactFields('addMov', 'm');
    addContactFields('editMov', 'e');
  }

  // ----- 오늘 출결 목록 -----
  function statusOf(sid){
    var rec = (DB.attendance[NAS.today()] || {})[sid];
    if(rec && rec.inTime && rec.outTime) return { k:'out', text:'하원 ' + rec.outTime, rec:rec };
    if(rec && rec.inTime) return { k:'in', text:'수업 중 · ' + rec.inTime, rec:rec };
    return { k:'none', text:'미등원', rec:null };
  }

  function renderList(){
    if(!$('tdList')) return;
    var all = [].concat(DB.students).sort(function(a, b){ return a.no.localeCompare(b.no); });
    var cnt = { all: all.length, in: 0, out: 0, none: 0 };
    all.forEach(function(s){ cnt[statusOf(s.id).k]++; });
    var d = new Date(NAS.today() + 'T00:00:00');
    $('tdSub').textContent = d.toLocaleDateString('ko-KR', { month:'long', day:'numeric', weekday:'short' }) +
      (typeof isHoliday === 'function' && (isWeekend(NAS.today()) || isHoliday(NAS.today())) ? ' · 운영일 아님' : '');
    $('tdPills').innerHTML = [['all','전체'],['in','수업 중'],['out','하원'],['none','미등원']].map(function(p){
      return '<button class="td-pill' + (filter === p[0] ? ' on' : '') + '" data-f="' + p[0] + '">' + p[1] + ' ' + cnt[p[0]] + '</button>';
    }).join('');
    var list = all.filter(function(s){
      if(filter !== 'all' && statusOf(s.id).k !== filter) return false;
      return !query || s.no.indexOf(query) >= 0 || s.name.toLowerCase().indexOf(query) >= 0;
    });
    $('tdList').innerHTML = list.length ? list.map(function(s){
      var st = statusOf(s.id);
      return '<div class="td-row" data-sid="' + s.id + '"><span class="pt-no">' + esc(s.no) + '</span>' +
        '<span class="pt-name">' + esc(s.name) + '<small>🔥 연속 ' + liveStreak(s.id) + '일' + (s.level ? ' · ' + esc(s.level) : '') + '</small></span>' +
        '<span class="st st-' + st.k + '">' + st.text + '</span></div>';
    }).join('') : '<div class="pt-empty">해당하는 학생이 없습니다.</div>';
  }

  // ----- 학생 창 -----
  function openSheet(sid){ openSid = sid; $('tdMov').classList.add('show'); renderSheet(); }
  function closeSheet(){ openSid = null; $('tdMov').classList.remove('show'); }

  function recentDays(sid, n){
    var out = [], d = NAS.today();
    if(!isOperatingDay(d)) d = prevOperatingDay(d);
    for(var i = 0; i < n; i++){ out.unshift({ d:d, y:attendedOn(sid, d) }); d = prevOperatingDay(d); }
    return out;
  }

  function contactRow(who, phone, sms){
    if(!phone) return '';
    var p = String(phone).replace(/\D/g, '');
    return '<div class="td-contact"><span class="who">' + who + '</span>' +
      '<span class="num">' + esc(phoneFmt(p)) + (sms ? '<span class="td-badge">알림 문자 받음</span>' : '') + '</span>' +
      '<a href="tel:' + p + '">📞 전화</a><a class="sms" href="sms:' + p + '">💬 문자</a></div>';
  }

  function renderSheet(){
    var s = DB.students.find(function(x){ return x.id === openSid; });
    if(!s){ closeSheet(); return; }
    var st = statusOf(s.id);
    var stat = DB.stats[s.id] || { monthly:{}, monthlyMinutes:{} };
    var ym = NAS.today().slice(0, 7);
    var b = DB.points && DB.points.balances[s.id];
    var contacts = contactRow('엄마', s.momPhone, s.momSms) + contactRow('아빠', s.dadPhone, s.dadSms);
    $('tdMov').innerHTML = '<div class="pt-card"><div class="pt-head"><div><h3>' + esc(s.no) + ' ' + esc(s.name) + '</h3>' +
      '<div class="sub">' + (s.level ? esc(s.level) + ' · ' : '') + '오늘: ' +
      (st.rec ? '등원 ' + st.rec.inTime + (st.rec.outTime ? ' → 하원 ' + st.rec.outTime : ' (수업 중)') : '미등원') + '</div></div>' +
      (DB.points ? '<div class="big' + (b && b.balance < 0 ? ' neg' : '') + '"><small>포인트</small>' + Number(b ? b.balance : 0).toLocaleString('ko-KR') + '</div>' : '') +
      '</div><div class="pt-body">' +
      '<div class="td-stats"><div><b>' + (stat.monthly[ym] || 0) + '</b>이번 달 출석</div>' +
      '<div><b>' + liveStreak(s.id) + '</b>연속 출석</div>' +
      '<div><b>' + (stat.monthlyMinutes[ym] || 0) + '</b>이번 달 체류(분)</div></div>' +
      '<div class="td-sec">최근 10 운영일</div><div class="td-days">' + recentDays(s.id, 10).map(function(x){
        return '<span class="' + (x.y ? 'y' : '') + '">' + Number(x.d.slice(5,7)) + '/' + Number(x.d.slice(8)) + (x.y ? ' ✓' : '') + '</span>';
      }).join('') + '</div>' +
      '<div class="td-sec">학부모 연락처</div>' +
      (contacts || '<div class="pt-empty" style="padding:12px 0">등록된 연락처가 없습니다. 원장님이 학생 관리에서 입력할 수 있습니다.</div>') +
      '</div><div class="pt-foot">' +
      (window.NASPoints ? '<button class="pt-ok" id="tdPoints" style="margin-right:auto">🪙 포인트</button>' : '') +
      '<button class="pt-no-btn" id="tdClose">닫기</button></div></div>';
    $('tdClose').onclick = closeSheet;
    if($('tdPoints')) $('tdPoints').onclick = function(){ var sid = openSid; closeSheet(); NASPoints.open(sid); };
  }

  // ----- 원생 관리: 학부모 연락처 칸 -----
  function addContactFields(movId, p){
    var form = document.querySelector('#' + movId + ' .mform');
    if(!form) return;
    var box = document.createElement('div');
    box.className = 'nas-contact';
    box.innerHTML = ['Mom', 'Dad'].map(function(w){
      var label = w === 'Mom' ? '엄마' : '아빠';
      return '<div class="f"><label>' + label + ' 연락처 (선택)</label><div class="row">' +
        '<input type="text" id="' + p + w + '" placeholder="010-0000-0000" inputmode="numeric" oninput="fmtPhone(this)">' +
        '<label class="ck"><input type="checkbox" id="' + p + w + 'Sms">등·하원 문자 받기</label></div></div>';
    }).join('');
    form.appendChild(box);
  }

  NAS.studentForm = function(mode, s){
    var p = mode === 'add' ? 'm' : 'e';
    $(p + 'Mom').value = s ? phoneFmt(s.momPhone) : '';
    $(p + 'Dad').value = s ? phoneFmt(s.dadPhone) : '';
    $(p + 'MomSms').checked = s ? !!s.momSms : true;
    $(p + 'DadSms').checked = s ? !!s.dadSms : false;
  };

  // 저장 직전 연락처를 학생 정보에 넣는다. 번호가 이상하면 false (저장 안 함)
  NAS.studentExtra = function(mode, obj){
    var p = mode === 'add' ? 'm' : 'e';
    var vals = {};
    var ok = ['Mom', 'Dad'].every(function(w){
      var digits = $(p + w).value.replace(/\D/g, '');
      if(digits && !/^0\d{8,10}$/.test(digits)){ showToast('⚠️ ' + (w === 'Mom' ? '엄마' : '아빠') + ' 연락처를 확인해 주세요.'); return false; }
      vals[w.toLowerCase() + 'Phone'] = digits;
      vals[w.toLowerCase() + 'Sms'] = !!digits && $(p + w + 'Sms').checked;
      return true;
    });
    if(!ok) return false;
    Object.keys(vals).forEach(function(k){ obj[k] = vals[k]; });
    return true;
  };

  // ----- nas.js와 연결 -----
  NAS.onTab(function(n){ if(n === 'today') renderList(); });
  NAS.onRefresh(function(){
    if(document.querySelector('#screen-today.active')) renderList();
    if(openSid && $('tdMov').classList.contains('show')) renderSheet();
  });
  NAS.onBoot(function(){
    document.body.classList.toggle('nas-phone', isPhone());
    if(isPhone()) goTab('today');
  });

  if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', build); else build();
})();
