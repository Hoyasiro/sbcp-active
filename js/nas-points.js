// ===== NAS 버전: 포인트 화면 (설계서 9-7절) =====
// 선생님 공용 비밀번호로 연다. 폰 세로 화면을 먼저 생각해 만들었고 PC에서도 쓴다.
// - 학생 목록(잔액·누적 상점) → 학생을 누르면 상점 / 벌점 / 매점 / 기록
// - "여러 명 고르기"로 반 전체에 한 번에 상점·벌점
// - 포인트 설정(원장님): 자동 상점, 하루 한도, 선생님 이름, 매점 물건, 이유 버튼
(function(){
  'use strict';
  if(!window.NAS) return;

  var TEACHER_KEY = 'sbcp-teacher';
  var teacherMem = null;        // 출결 데스크는 이름을 기억하지 않는다 (잠그면 지움)
  var multi = false;
  var picked = {};              // 여러 명 고르기: 학생ID → true
  var sheet = { sid: null, tab: 'plus', ids: null };
  var query = '';

  function $(id){ return document.getElementById(id); }
  function esc(s){ return escHtml(s == null ? '' : String(s)); }
  function num(n){ return Number(n || 0).toLocaleString('ko-KR'); }
  function cfg(){ return (DB.points && DB.points.config) || { items:[], presets:[], teachers:[], settings:{} }; }
  function balOf(sid){ var b = DB.points && DB.points.balances[sid]; return b || { balance:0, earned:0 }; }
  function studentOf(sid){ return DB.students.find(function(s){ return s.id === Number(sid); }); }

  // ----- 화면 만들기 -----
  function build(){
    var css = document.createElement('style');
    css.textContent =
      '#screen-points .pt-wrap{display:flex;flex-direction:column;gap:14px;height:100%;min-height:0}' +
      '.pt-bar{display:flex;gap:8px;flex-wrap:wrap;align-items:center}' +
      '.pt-chip{border:2px solid var(--pink);color:var(--pink);background:var(--white);border-radius:999px;padding:8px 14px;font-weight:700;font-size:14px;cursor:pointer;font-family:inherit}' +
      '.pt-chip.solid{background:var(--pink);color:#fff}.pt-chip.gray{border-color:#ccd;color:var(--text2)}' +
      '.pt-search{flex:1;min-width:140px;font-size:16px;padding:10px 14px;border:2px solid #e3dcea;border-radius:14px;font-family:inherit}' +
      '.pt-list{flex:1;min-height:0;overflow-y:auto;display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:8px;align-content:start;padding-bottom:90px}' +
      '.pt-row{display:flex;align-items:center;gap:12px;background:var(--white);border-radius:16px;padding:12px 14px;cursor:pointer;border:2px solid transparent;user-select:none}' +
      '.pt-row.on{border-color:var(--pink);background:var(--pink-light)}' +
      '.pt-no{background:var(--navy-solid,#05055d);color:#fff;border-radius:10px;font-weight:900;min-width:38px;text-align:center;padding:6px 0;font-family:Outfit,sans-serif}' +
      '.pt-name{flex:1;font-weight:700;font-size:16px}.pt-name small{display:block;font-weight:400;color:var(--text2);font-size:12px}' +
      '.pt-bal{font-weight:900;font-size:18px;font-family:Outfit,sans-serif;color:var(--navy)}.pt-bal.neg{color:#e0483e}' +
      '.pt-dock{position:fixed;left:50%;transform:translateX(-50%);bottom:84px;z-index:150;background:var(--navy-solid,#05055d);color:#fff;border-radius:18px;padding:10px 12px 10px 18px;display:flex;gap:10px;align-items:center;box-shadow:0 10px 30px rgba(0,0,0,.25);font-weight:700}' +
      '.pt-dock[hidden]{display:none}@media (min-width:769px){.pt-dock{bottom:28px}}' +
      '@media (max-width:768px){.pt-dock{left:12px;right:12px;transform:none}.pt-dock span{flex:1}}' +
      '.pt-dock span,.pt-dock button{white-space:nowrap}' +
      '.pt-dock button{border:none;border-radius:12px;padding:10px 14px;font-weight:700;font-family:inherit;cursor:pointer}' +
      '.pt-card{background:var(--white);border-radius:22px;width:min(560px,96vw);max-height:92vh;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 20px 60px rgba(0,0,0,.25)}' +
      '.pt-head{padding:18px 20px 10px;display:flex;gap:12px;align-items:flex-start}' +
      '.pt-head h3{margin:0;font-size:20px}.pt-head .sub{color:var(--text2);font-size:13px;margin-top:2px}' +
      '.pt-head .big{margin-left:auto;text-align:right;font-family:Outfit,sans-serif;font-weight:900;font-size:26px;color:var(--navy)}' +
      '.pt-head .big.neg{color:#e0483e}.pt-head .big small{display:block;font-size:12px;font-weight:700;color:var(--text2);font-family:"Noto Sans KR",sans-serif}' +
      '.pt-tabs{display:flex;gap:6px;padding:0 16px 10px;border-bottom:1px solid #eee}' +
      '.pt-tabs button{flex:1;border:none;background:var(--gray);border-radius:12px;padding:10px 0;font-weight:700;font-family:inherit;cursor:pointer;font-size:15px;color:var(--text2)}' +
      '.pt-tabs button.on{background:var(--pink);color:#fff}' +
      '.pt-body{padding:14px 16px;overflow-y:auto;flex:1}' +
      '.pt-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:8px}' +
      '.pt-btn{border:2px solid #eee;background:var(--white);border-radius:14px;padding:12px;text-align:left;cursor:pointer;font-family:inherit;font-size:14px;font-weight:700;color:var(--text)}' +
      '.pt-btn b{display:block;font-family:Outfit,sans-serif;font-size:20px;margin-top:2px}' +
      '.pt-btn.plus b{color:#2fa36b}.pt-btn.minus b{color:#e0483e}.pt-btn.item b{color:var(--navy)}' +
      '.pt-btn:disabled{opacity:.35;cursor:not-allowed}.pt-btn small{color:var(--text2);font-weight:400;font-size:11px}' +
      '.pt-custom{display:flex;gap:6px;margin-top:12px}.pt-custom input{min-width:0;font-size:15px;padding:10px;border:2px solid #e3dcea;border-radius:12px;font-family:inherit}' +
      '.pt-custom input.r{flex:1}.pt-custom input.a{width:86px}' +
      '.pt-rec{display:flex;gap:10px;align-items:center;padding:10px 2px;border-bottom:1px dashed #eee;font-size:14px}' +
      '.pt-rec .w{color:var(--text2);font-size:12px;min-width:72px}.pt-rec .r{flex:1}.pt-rec .r small{display:block;color:var(--text2);font-size:11px}' +
      '.pt-rec .a{font-weight:900;font-family:Outfit,sans-serif;min-width:60px;text-align:right}.pt-rec .a.p{color:#2fa36b}.pt-rec .a.m{color:#e0483e}' +
      '.pt-rec.x{opacity:.45}.pt-rec.x .r{text-decoration:line-through}' +
      '.pt-rec button{border:none;background:var(--gray);border-radius:10px;padding:6px 10px;font-family:inherit;cursor:pointer;font-size:12px}' +
      '.pt-foot{padding:12px 16px;border-top:1px solid #eee;display:flex;gap:8px;justify-content:flex-end}' +
      '.pt-foot button{border:none;border-radius:12px;padding:10px 18px;font-weight:700;font-family:inherit;cursor:pointer;font-size:15px}' +
      '.pt-ok{background:var(--pink);color:#fff}.pt-no-btn{background:var(--gray);color:var(--text)}' +
      '.pt-set h4{margin:16px 0 8px;font-size:15px}.pt-set h4:first-child{margin-top:0}' +
      '.pt-set .line{display:flex;gap:6px;align-items:center;margin-bottom:6px;flex-wrap:wrap}' +
      '.pt-set input,.pt-set select,.pt-set textarea{font-size:14px;padding:8px;border:2px solid #e3dcea;border-radius:10px;font-family:inherit;min-width:0}' +
      '.pt-set input.n{flex:1}.pt-set input.v{width:90px}.pt-set textarea{width:100%;box-sizing:border-box;min-height:90px}' +
      '.pt-set .del{border:none;background:var(--gray);border-radius:8px;padding:8px 10px;cursor:pointer}' +
      '.pt-set .add{border:2px dashed #ccd;background:none;border-radius:10px;padding:8px;width:100%;cursor:pointer;font-family:inherit;color:var(--text2)}' +
      '.pt-set label.ck{display:flex;gap:4px;align-items:center;font-size:13px;color:var(--text2)}' +
      '.pt-empty{color:var(--text2);text-align:center;padding:30px 0}';
    document.head.appendChild(css);

    // 왼쪽 메뉴(폰에서는 아래 메뉴)에 "포인트" 추가: 출결 데스크 바로 다음
    var home = $('tab-home');
    var tab = document.createElement('button');
    tab.className = 'side-item';
    tab.id = 'tab-points';
    tab.setAttribute('onclick', "goTab('points')");
    tab.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><circle cx="12" cy="12" r="9"/><path d="M14.5 9.5c-.5-1-1.5-1.5-2.5-1.5-1.4 0-2.5.8-2.5 2s1.1 1.7 2.5 2 2.5.8 2.5 2-1.1 2-2.5 2c-1 0-2-.5-2.5-1.5M12 6.5V8M12 16v1.5"/></svg>포인트';
    home.parentNode.insertBefore(tab, home.nextSibling);

    var screen = document.createElement('div');
    screen.className = 'screen';
    screen.id = 'screen-points';
    screen.innerHTML =
      '<div class="page-header"><div><div class="page-title">포인트</div>' +
      '<div class="page-sub">상점·벌점 주기, 매점 교환, 기록 확인</div></div></div>' +
      '<div class="pt-wrap">' +
      '<div class="pt-bar">' +
      '<input class="pt-search" id="ptSearch" placeholder="번호 또는 이름으로 찾기" inputmode="search">' +
      '<button class="pt-chip" id="ptTeacher"></button>' +
      '<button class="pt-chip gray" id="ptMulti">여러 명 고르기</button>' +
      '<button class="pt-chip gray" id="ptSettings">⚙️ 포인트 설정</button>' +
      '</div>' +
      '<div class="pt-list" id="ptList"></div>' +
      '</div>' +
      '<div class="pt-dock" id="ptDock" hidden><span id="ptDockText"></span>' +
      '<button id="ptDockAll" style="background:#ffffff22;color:#fff">전체</button>' +
      '<button id="ptDockGo" style="background:var(--pink);color:#fff">상점·벌점 주기</button></div>';
    var settingsScreen = $('screen-settings');
    settingsScreen.parentNode.insertBefore(screen, settingsScreen);

    var mov = document.createElement('div');
    mov.className = 'mov';
    mov.id = 'ptMov';
    mov.addEventListener('click', function(e){ if(e.target === mov) closeSheet(); });
    document.body.appendChild(mov);

    $('ptSearch').addEventListener('input', function(){ query = this.value.trim(); renderList(); });
    $('ptTeacher').addEventListener('click', function(){ chooseTeacher(); });
    $('ptMulti').addEventListener('click', function(){ multi = !multi; picked = {}; renderList(); });
    $('ptSettings').addEventListener('click', openSettings);
    $('ptDockAll').addEventListener('click', function(){
      var all = visibleStudents().every(function(s){ return picked[s.id]; });
      visibleStudents().forEach(function(s){ if(all) delete picked[s.id]; else picked[s.id] = true; });
      renderList();
    });
    $('ptDockGo').addEventListener('click', function(){
      var ids = Object.keys(picked).map(Number);
      if(ids.length) openSheet(null, ids);
    });
    $('ptList').addEventListener('click', function(e){
      var row = e.target.closest('.pt-row');
      if(!row) return;
      var sid = Number(row.getAttribute('data-sid'));
      if(multi){ if(picked[sid]) delete picked[sid]; else picked[sid] = true; renderList(); }
      else openSheet(sid);
    });
  }

  // ----- 선생님 이름 -----
  function isDesk(){ return NAS.status().desk; }
  function teacher(){
    var t = isDesk() ? teacherMem : (function(){ try { return localStorage.getItem(TEACHER_KEY); } catch(e){ return teacherMem; } })();
    return cfg().teachers.indexOf(t) >= 0 ? t : null;
  }
  function setTeacher(t){
    teacherMem = t;
    if(!isDesk()) try { localStorage.setItem(TEACHER_KEY, t); } catch(e){}
    renderTeacher();
  }
  function renderTeacher(){
    var t = teacher();
    $('ptTeacher').textContent = t ? ('👤 ' + t) : '👤 선생님 고르기';
    $('ptTeacher').className = 'pt-chip' + (t ? '' : ' solid');
  }
  // 이름이 없으면 먼저 고르게 하고, 고른 뒤 next를 실행한다
  function chooseTeacher(next){
    var mov = $('ptMov');
    // 학생 창에서 불렀으면 이름을 고른 뒤 그 학생 창으로 돌아간다
    var saved = sheet;
    var back = function(){
      if(saved && (saved.sid || saved.ids)){ sheet = saved; renderSheet(); } else closeSheet();
    };
    mov.innerHTML = '<div class="pt-card"><div class="pt-head"><div><h3>누가 주나요?</h3>' +
      '<div class="sub">' + (isDesk() ? '학원 PC에서는 매번 고릅니다.' : '이 폰은 고른 이름을 기억합니다.') + '</div></div></div>' +
      '<div class="pt-body"><div class="pt-grid">' + cfg().teachers.map(function(t){
        return '<button class="pt-btn" data-t="' + esc(t) + '">👤 ' + esc(t) + '</button>';
      }).join('') + '</div></div>' +
      '<div class="pt-foot"><button class="pt-no-btn" id="ptTClose">닫기</button></div></div>';
    mov.classList.add('show');
    $('ptTClose').onclick = back;
    mov.querySelectorAll('[data-t]').forEach(function(b){
      b.onclick = function(){ setTeacher(b.getAttribute('data-t')); back(); if(next) next(); };
    });
  }
  function withTeacher(fn){ var t = teacher(); if(t) fn(t); else chooseTeacher(function(){ fn(teacher()); }); }

  // ----- 학생 목록 -----
  function visibleStudents(){
    var q = query.toLowerCase();
    return [].concat(DB.students).sort(function(a, b){ return a.no.localeCompare(b.no); }).filter(function(s){
      return !q || s.no.indexOf(q) >= 0 || s.name.toLowerCase().indexOf(q) >= 0;
    });
  }
  function renderList(){
    if(!$('ptList')) return;
    renderTeacher();
    $('ptMulti').className = 'pt-chip ' + (multi ? 'solid' : 'gray');
    $('ptMulti').textContent = multi ? '✓ 여러 명 고르는 중' : '여러 명 고르기';
    var list = visibleStudents();
    $('ptList').innerHTML = list.length ? list.map(function(s){
      var b = balOf(s.id);
      return '<div class="pt-row' + (multi && picked[s.id] ? ' on' : '') + '" data-sid="' + s.id + '">' +
        '<span class="pt-no">' + esc(s.no) + '</span>' +
        '<span class="pt-name">' + esc(s.name) + '<small>누적 상점 ' + num(b.earned) + '</small></span>' +
        '<span class="pt-bal' + (b.balance < 0 ? ' neg' : '') + '">' + num(b.balance) + '</span></div>';
    }).join('') : '<div class="pt-empty">학생이 없습니다.</div>';
    var n = Object.keys(picked).length;
    $('ptDock').hidden = !multi;
    $('ptDockText').textContent = n + '명 고름';
    $('ptDockGo').disabled = !n;
  }

  // ----- 학생 창: 상점 / 벌점 / 매점 / 기록 -----
  function openSheet(sid, ids){
    sheet = { sid: sid, ids: ids || null, tab: 'plus', records: null };
    $('ptMov').classList.add('show');
    renderSheet();
    if(sid) loadRecords();
  }
  function closeSheet(){ $('ptMov').classList.remove('show'); sheet = { sid:null, ids:null, tab:'plus' }; }

  function loadRecords(){
    var sid = sheet.sid;
    NAS.request('GET', '/api/points/records?student=' + sid + '&limit=200').then(function(r){
      if(sheet.sid !== sid) return;
      sheet.records = r.records;
      if(sheet.tab === 'log') renderSheet();
    }).catch(function(e){ showToast('⚠️ ' + e.message); });
  }

  function renderSheet(){
    var mov = $('ptMov');
    if(!mov.classList.contains('show')) return;
    var c = cfg();
    var head, tabs;
    if(sheet.sid){
      var s = studentOf(sheet.sid);
      if(!s){ closeSheet(); return; }
      var b = balOf(s.id);
      head = '<div><h3>' + esc(s.no) + ' ' + esc(s.name) + '</h3><div class="sub">누적 상점 ' + num(b.earned) + '</div></div>' +
        '<div class="big' + (b.balance < 0 ? ' neg' : '') + '"><small>현재 포인트</small>' + num(b.balance) + '</div>';
      tabs = [['plus','상점'],['minus','벌점'],['shop','매점'],['log','기록']];
    } else {
      var names = sheet.ids.map(function(id){ var x = studentOf(id); return x ? x.name : ''; }).filter(Boolean);
      head = '<div><h3>' + names.length + '명에게 주기</h3><div class="sub">' + esc(names.slice(0, 8).join(', ')) + (names.length > 8 ? ' 외' : '') + '</div></div>';
      tabs = [['plus','상점'],['minus','벌점']];
      if(sheet.tab !== 'plus' && sheet.tab !== 'minus') sheet.tab = 'plus';
    }
    var body = '';
    if(sheet.tab === 'plus' || sheet.tab === 'minus'){
      var k = sheet.tab;
      var ps = c.presets.filter(function(p){ return p.kind === k; });
      body = '<div class="pt-grid">' + ps.map(function(p){
        return '<button class="pt-btn ' + k + '" data-preset="' + p.id + '">' + esc(p.name) +
          '<b>' + (k === 'plus' ? '+' : '−') + num(p.amount) + '</b>' + (p.exempt ? '<small>하루 한도 제외</small>' : '') + '</button>';
      }).join('') + '</div>' +
      '<div class="pt-custom"><input class="r" id="ptReason" placeholder="직접 쓰기: 이유" maxlength="40">' +
      '<input class="a" id="ptAmount" type="number" min="1" inputmode="numeric" placeholder="점수">' +
      '<button class="pt-chip solid" id="ptCustomGo">' + (k === 'plus' ? '주기' : '빼기') + '</button></div>';
    } else if(sheet.tab === 'shop'){
      var bal = balOf(sheet.sid).balance;
      body = '<div class="pt-grid">' + c.items.map(function(it){
        return '<button class="pt-btn item" data-item="' + it.id + '"' + (it.price > bal ? ' disabled' : '') + '>' + esc(it.name) +
          '<b>' + num(it.price) + '</b>' + (it.price > bal ? '<small>' + num(it.price - bal) + '점 모자람</small>' : '') + '</button>';
      }).join('') + '</div>';
    } else {
      var recs = sheet.records;
      body = !recs ? '<div class="pt-empty">불러오는 중…</div>' : !recs.length ? '<div class="pt-empty">아직 기록이 없습니다.</div>' :
        recs.map(function(r){
          var x = !!r.canceledAt;
          return '<div class="pt-rec' + (x ? ' x' : '') + '"><span class="w">' + esc(r.date.slice(5).replace('-', '/')) + ' ' + esc(r.time) + '</span>' +
            '<span class="r">' + esc(r.reason) + '<small>' + esc(r.teacher) + (x ? ' · 취소됨 (' + esc(r.canceledBy) + ')' : '') + '</small></span>' +
            '<span class="a ' + (r.amount >= 0 ? 'p' : 'm') + '">' + (r.amount >= 0 ? '+' : '−') + num(Math.abs(r.amount)) + '</span>' +
            (x ? '' : '<button data-cancel="' + r.id + '">취소</button>') + '</div>';
        }).join('');
    }
    mov.innerHTML = '<div class="pt-card"><div class="pt-head">' + head + '</div>' +
      '<div class="pt-tabs">' + tabs.map(function(t){ return '<button data-tab="' + t[0] + '"' + (sheet.tab === t[0] ? ' class="on"' : '') + '>' + t[1] + '</button>'; }).join('') + '</div>' +
      '<div class="pt-body">' + body + '</div>' +
      '<div class="pt-foot"><span style="margin-right:auto;align-self:center;color:var(--text2);font-size:13px">👤 ' + esc(teacher() || '선생님을 고르세요') + '</span>' +
      '<button class="pt-no-btn" id="ptClose">닫기</button></div></div>';

    $('ptClose').onclick = closeSheet;
    mov.querySelectorAll('[data-tab]').forEach(function(b){
      b.onclick = function(){ sheet.tab = b.getAttribute('data-tab'); renderSheet(); if(sheet.tab === 'log' && !sheet.records) loadRecords(); };
    });
    mov.querySelectorAll('[data-preset]').forEach(function(b){
      b.onclick = function(){ give({ presetId: Number(b.getAttribute('data-preset')) }, b.textContent); };
    });
    var go = $('ptCustomGo');
    if(go) go.onclick = function(){
      var reason = $('ptReason').value.trim(), amount = Number($('ptAmount').value);
      if(!reason){ showToast('이유를 써 주세요.'); return; }
      if(!(amount >= 1)){ showToast('점수를 써 주세요.'); return; }
      give({ kind: sheet.tab, reason: reason, amount: Math.floor(amount) });
    };
    mov.querySelectorAll('[data-item]').forEach(function(b){
      b.onclick = function(){ redeem(Number(b.getAttribute('data-item'))); };
    });
    mov.querySelectorAll('[data-cancel]').forEach(function(b){
      b.onclick = function(){ cancelRecord(Number(b.getAttribute('data-cancel'))); };
    });
  }

  function targetIds(){ return sheet.sid ? [sheet.sid] : sheet.ids; }

  function give(body){
    withTeacher(function(t){
      var ids = targetIds();
      if(ids.length > 1 && !confirm(ids.length + '명에게 한 번에 줄까요?')) return;
      body.studentIds = ids;
      body.teacher = t;
      NAS.request('POST', '/api/points/give', body).then(function(r){
        showToast('✅ ' + (ids.length > 1 ? ids.length + '명 ' : '') + r.reason + ' ' + (r.amount > 0 ? '+' : '−') + num(Math.abs(r.amount)));
        afterChange(ids.length > 1);
      }).catch(function(e){ showToast('⚠️ ' + e.message); });
    });
  }

  function redeem(itemId){
    var it = cfg().items.find(function(x){ return x.id === itemId; });
    var s = studentOf(sheet.sid);
    if(!it || !s) return;
    if(!confirm(s.name + ' 학생이 ' + it.name + '(' + num(it.price) + '점)로 바꿀까요?')) return;
    withTeacher(function(t){
      NAS.request('POST', '/api/points/redeem', { studentId: s.id, itemId: itemId, teacher: t }).then(function(r){
        showToast('🛒 ' + it.name + ' 교환 · 남은 포인트 ' + num(r.balance));
        afterChange(false);
      }).catch(function(e){ showToast('⚠️ ' + e.message); });
    });
  }

  function cancelRecord(id){
    var r = (sheet.records || []).find(function(x){ return x.id === id; });
    if(!r || !confirm('"' + r.reason + ' ' + (r.amount > 0 ? '+' : '') + r.amount + '" 기록을 취소할까요?')) return;
    withTeacher(function(t){
      // 지난 날짜 기록이면 서버가 원장님 비밀번호를 요구하고, nas.js가 물어본 뒤 다시 보낸다
      NAS.request('POST', '/api/points/cancel', { id: id, teacher: t }).then(function(){
        showToast('↩️ 기록을 취소했습니다.');
        afterChange(false);
      }).catch(function(e){ showToast('⚠️ ' + e.message); });
    });
  }

  function afterChange(closeAfter){
    NAS.refresh().then(function(){
      if(closeAfter){ closeSheet(); multi = false; picked = {}; renderList(); return; }
      if(sheet.sid){ sheet.records = null; loadRecords(); }
      renderSheet();
      if(sheet.tab === 'log') loadRecords();
    });
  }

  // ----- 포인트 설정 (원장님) -----
  function openSettings(){
    NAS.requireRole('owner').then(function(){
      return NAS.request('GET', '/api/points');
    }).then(function(r){
      renderSettings(JSON.parse(JSON.stringify(r.config)));
    }).catch(function(e){ if(e && e.message !== '취소했습니다.') showToast('⚠️ ' + e.message); });
  }

  function renderSettings(c){
    var s = c.settings;
    var mov = $('ptMov');
    var onoff = function(id, on){ return '<label class="ck"><input type="checkbox" id="' + id + '"' + (on ? ' checked' : '') + '>켜기</label>'; };
    mov.innerHTML = '<div class="pt-card"><div class="pt-head"><div><h3>⚙️ 포인트 설정</h3><div class="sub">원장님만 바꿀 수 있습니다. 바꾼 값은 모든 기기에 바로 적용됩니다.</div></div></div>' +
      '<div class="pt-body pt-set">' +
      '<h4>자동 상점</h4>' +
      '<div class="line">등원 출석 상점 ' + onoff('psAttOn', s.attendOn) + '<input class="v" id="psAtt" type="number" min="0" value="' + s.attendPoints + '">점</div>' +
      '<div class="line">출석 향상 보너스 (최대) ' + onoff('psImpOn', s.improveOn) + '<input class="v" id="psImp" type="number" min="0" value="' + s.improveMax + '">점</div>' +
      '<div class="line">출석 유지 보너스 ' + onoff('psKeepOn', s.keepOn) + '<input class="v" id="psKeep" type="number" min="0" value="' + s.keepPoints + '">점</div>' +
      '<h4>하루 한도 (직접 주는 상점만 셈)</h4>' +
      '<div class="line"><select id="psLimMode">' +
      [['student','학생 1명이 하루에 받는 상점'],['teacher','선생님 1명이 하루에 주는 상점'],['none','한도 없음']].map(function(o){
        return '<option value="' + o[0] + '"' + (s.limitMode === o[0] ? ' selected' : '') + '>' + o[1] + '</option>';
      }).join('') + '</select><input class="v" id="psLim" type="number" min="1" value="' + s.limitValue + '">점까지</div>' +
      '<h4>선생님 이름 (한 줄에 하나)</h4>' +
      '<textarea id="psTeachers">' + esc(c.teachers.join('\n')) + '</textarea>' +
      '<h4>매점 물건</h4><div id="psItems"></div><button class="add" id="psItemAdd">+ 물건 추가</button>' +
      '<h4>이유 버튼</h4><div id="psPresets"></div><button class="add" id="psPresetAdd">+ 버튼 추가</button>' +
      '<h4>기록 내려받기</h4><button class="add" id="psCsv">📄 전체 포인트 기록 CSV</button>' +
      '</div>' +
      '<div class="pt-foot"><button class="pt-no-btn" id="psCancel">닫기</button><button class="pt-ok" id="psSave">저장</button></div></div>';
    mov.classList.add('show');

    function drawItems(){
      $('psItems').innerHTML = c.items.map(function(it, i){
        return '<div class="line"><input class="n" data-i="' + i + '" data-f="name" value="' + esc(it.name) + '" placeholder="물건 이름">' +
          '<input class="v" data-i="' + i + '" data-f="price" type="number" min="1" value="' + it.price + '">점' +
          '<button class="del" data-del="' + i + '">✕</button></div>';
      }).join('');
      $('psItems').querySelectorAll('input').forEach(function(inp){
        inp.oninput = function(){ var it = c.items[inp.getAttribute('data-i')]; var f = inp.getAttribute('data-f'); it[f] = f === 'price' ? Number(inp.value) : inp.value; };
      });
      $('psItems').querySelectorAll('[data-del]').forEach(function(b){ b.onclick = function(){ c.items.splice(Number(b.getAttribute('data-del')), 1); drawItems(); }; });
    }
    function drawPresets(){
      $('psPresets').innerHTML = c.presets.map(function(p, i){
        return '<div class="line"><select data-i="' + i + '" data-f="kind"><option value="plus"' + (p.kind === 'plus' ? ' selected' : '') + '>상점</option>' +
          '<option value="minus"' + (p.kind === 'minus' ? ' selected' : '') + '>벌점</option></select>' +
          '<input class="n" data-i="' + i + '" data-f="name" value="' + esc(p.name) + '" placeholder="이유">' +
          '<input class="v" data-i="' + i + '" data-f="amount" type="number" min="1" value="' + p.amount + '">' +
          '<label class="ck"><input type="checkbox" data-i="' + i + '" data-f="exempt"' + (p.exempt ? ' checked' : '') + '>한도 제외</label>' +
          '<button class="del" data-del="' + i + '">✕</button></div>';
      }).join('');
      $('psPresets').querySelectorAll('input,select').forEach(function(inp){
        var h = function(){ var p = c.presets[inp.getAttribute('data-i')]; var f = inp.getAttribute('data-f');
          p[f] = f === 'exempt' ? inp.checked : f === 'amount' ? Number(inp.value) : inp.value; };
        inp.oninput = h; inp.onchange = h;
      });
      $('psPresets').querySelectorAll('[data-del]').forEach(function(b){ b.onclick = function(){ c.presets.splice(Number(b.getAttribute('data-del')), 1); drawPresets(); }; });
    }
    drawItems(); drawPresets();
    $('psItemAdd').onclick = function(){ c.items.push({ name:'', price:100 }); drawItems(); };
    $('psPresetAdd').onclick = function(){ c.presets.push({ kind:'plus', name:'', amount:10, exempt:false }); drawPresets(); };
    $('psCancel').onclick = closeSheet;
    $('psCsv').onclick = downloadCsv;
    $('psSave').onclick = function(){
      var out = {
        settings: {
          attendOn: $('psAttOn').checked, attendPoints: Number($('psAtt').value),
          improveOn: $('psImpOn').checked, improveMax: Number($('psImp').value),
          keepOn: $('psKeepOn').checked, keepPoints: Number($('psKeep').value),
          limitMode: $('psLimMode').value, limitValue: Number($('psLim').value),
        },
        teachers: $('psTeachers').value.split('\n').map(function(x){ return x.trim(); }).filter(Boolean),
        items: c.items, presets: c.presets,
      };
      NAS.request('PUT', '/api/points/config', out).then(function(){
        showToast('✅ 포인트 설정을 저장했습니다.');
        closeSheet();
        return NAS.refresh();
      }).then(renderList).catch(function(e){ showToast('⚠️ ' + e.message); });
    };
  }

  function downloadCsv(){
    NAS.request('GET', '/api/points/records?limit=5000').then(function(r){
      var name = {}; DB.students.forEach(function(s){ name[s.id] = s; });
      var kind = { plus:'상점', minus:'벌점', spend:'소진' };
      var rows = [['날짜','시각','번호','이름','종류','이유·물건','점수','선생님','취소 시각','취소한 사람']];
      r.records.slice().reverse().forEach(function(x){
        var s = name[x.studentId] || {};
        rows.push([x.date, x.time, s.no || '', s.name || '(삭제된 학생)', kind[x.kind] || x.kind, x.reason, x.amount, x.teacher, x.canceledAt || '', x.canceledBy || '']);
      });
      csvDL('포인트기록_' + today() + '.csv', rows);
    }).catch(function(e){ showToast('⚠️ ' + e.message); });
  }

  // ----- 등원 화면: 학생 본인 포인트 잠깐 보여 주기 -----
  function checkInText(p){
    if(!p) return '';
    var added = (p.added || []).map(function(a){ return a.reason.replace(/ \(.*\)$/, '') + ' +' + num(a.amount); }).join(', ');
    return '🪙 포인트 ' + num(p.balance) + '점' + (added ? ' (' + added + ')' : '');
  }

  // ----- nas.js와 연결 -----
  NAS.onTab(function(n){
    if(n === 'points'){ renderList(); setTimeout(function(){ var q = $('ptSearch'); if(q && window.innerWidth > 768) q.focus(); }, 100); }
  });
  NAS.onRefresh(function(){
    if(document.querySelector('#screen-points.active')) renderList();
    renderSheetIfStudent();
  });
  NAS.onLock(function(){ teacherMem = null; closeSheet(); });
  function renderSheetIfStudent(){
    // 다른 기기 때문에 화면을 다시 그릴 때, 이유를 쓰는 중이면 입력이 날아가지 않게 건너뛴다
    var a = document.activeElement;
    if(a && a.tagName === 'INPUT' && $('ptMov').contains(a)) return;
    if(sheet.sid && $('ptMov').classList.contains('show') && sheet.tab !== 'log') renderSheet();
  }

  window.NASPoints = {
    checkInText: checkInText,
    // 다른 화면(출결 확인)에서 학생 포인트 창을 바로 연다
    open: function(sid){ goTab('points'); var t = setInterval(function(){
      if(document.querySelector('#screen-points.active')){ clearInterval(t); openSheet(sid); }
    }, 100); setTimeout(function(){ clearInterval(t); }, 30000); },
  };

  if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', build); else build();
})();
