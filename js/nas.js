// ===== NAS 버전 연결 =====
// NAS 서버가 index.html을 내줄 때만 이 파일이 끼워진다. 학원 PC 설치판(SBCP.html)에는 들어가지 않는다.
// - 데이터는 브라우저(localStorage)가 아니라 NAS에 저장한다.
// - 화면(js/main.js)은 그대로 쓰고, 저장·등하원·기록 지우기만 서버를 거친다.
// - 원생·데이터 관리·설정은 원장님 비밀번호, 주간 리포트는 선생님 비밀번호로 연다.
(function(){
  'use strict';

  var POLL_MS = 4000;                 // 다른 기기에서 바뀐 내용을 확인하는 간격
  var IDLE_MS = 5 * 60 * 1000;        // 비밀번호로 연 화면이 조작 없이 이만큼 지나면 잠근다
  var SYNCED = ['students', 'holidays', 'settings', 'weekly', 'lucky'];
  var TAB_ROLE = { students:'owner', data:'owner', settings:'owner', report:'teacher', points:'teacher', today:'teacher' };
  var ROLE_NAME = { teacher:'선생님', owner:'원장님' };

  var status = { role:'none', desk:false, today:null };
  var loaded = false;
  var version = 0;
  var snapshot = {};                  // 마지막으로 서버와 맞춘 묶음 (JSON 문자열)
  var saving = 0;
  var lastActive = Date.now();
  var hooks = { tab: [], refresh: [], lock: [], boot: [] };   // 포인트 화면(nas-points.js) 등이 붙는 자리
  function fire(name, arg){ hooks[name].forEach(function(fn){ try { fn(arg); } catch(e){ console.error(e); } }); }

  // ----- 서버 요청 -----
  function request(method, url, body, retried){
    var opts = { method: method, headers: {}, credentials: 'same-origin' };
    if(method !== 'GET') opts.headers['X-SBCP'] = '1';
    if(body !== undefined){ opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    return fetch(url, opts).then(function(res){
      return res.json().catch(function(){ return {}; }).then(function(data){
        if(res.ok) return data;
        // 접속이 풀렸으면 비밀번호를 다시 받아 한 번만 다시 보낸다
        if(res.status === 401 && data.need && !retried){
          return askPassword(data.need, data.error).then(function(){ return request(method, url, body, true); });
        }
        var err = new Error(data.error || ('서버 오류 (' + res.status + ')'));
        err.status = res.status;
        throw err;
      });
    }, function(){
      throw new Error('NAS 서버에 연결하지 못했습니다. 와이파이 연결을 확인해 주세요.');
    });
  }

  function refreshStatus(){
    return request('GET', '/api/status').then(function(s){ status = s; return s; });
  }

  function roleOk(need){
    if(!need) return true;
    if(need === 'teacher') return status.role === 'teacher' || status.role === 'owner';
    return status.role === 'owner';
  }

  // ----- 데이터 받기 -----
  function applyState(st){
    DB.students = st.students;
    DB.attendance = st.attendance;
    DB.holidays = st.holidays;
    DB.settings = st.settings;
    DB.weekly = st.weekly;
    DB.lucky = st.lucky;
    DB.points = st.points || null;   // 선생님 비밀번호가 있을 때만 서버가 보내 준다
    DB.stats = {};
    if(typeof ensureWeekly === 'function') ensureWeekly();
    status.today = st.today;
    version = st.version;
    SYNCED.forEach(function(k){ snapshot[k] = JSON.stringify(DB[k]); });
    recalcAllStats();
  }

  function loadState(){
    return request('GET', '/api/state').then(applyState);
  }

  // 다른 기기(선생님 폰, 학원 PC)에서 바뀐 내용을 받아 화면을 다시 그린다
  function poll(){
    if(!loaded || saving) return;
    request('GET', '/api/version').then(function(v){
      if(v.version === version || saving) return;
      return loadState().then(rerender);
    }).catch(function(){ /* 잠깐 끊긴 것은 다음 확인 때 다시 받는다 */ });
  }

  function rerender(){
    var active = document.querySelector('.screen.active');
    var id = active ? active.id.replace('screen-', '') : 'home';
    if(id === 'home'){
      renderRecent(); renderRank3Group(); renderRoster();
      if(typeof renderBoard === 'function') renderBoard();
      if(typeof renderLuckyBoard === 'function') renderLuckyBoard();
    }
    if(id === 'students') renderStudents();
    if(id === 'settings' && typeof renderHolidays === 'function') renderHolidays();
    fire('refresh');
  }

  function refresh(){ return loadState().then(rerender); }

  function requireRole(need){
    return refreshStatus().catch(function(){}).then(function(){
      if(!roleOk(need)) return askPassword(need);
    });
  }

  // ----- 저장: 바뀐 묶음만 서버로 보낸다 -----
  function save(){
    if(!loaded) return true;   // 서버에서 받기 전의 빈 데이터로 덮어쓰지 않는다
    SYNCED.forEach(function(k){
      var now = JSON.stringify(DB[k]);
      if(now === snapshot[k]) return;
      snapshot[k] = now;
      saving++;
      request('PUT', '/api/collections/' + k, { data: DB[k] }).then(function(r){
        if(r && r.version) version = Math.max(version, r.version);
      }).catch(function(e){
        showToast('⚠️ 저장하지 못했습니다: ' + e.message);
        // 서버 내용으로 되돌려 화면과 NAS가 어긋나지 않게 한다
        return loadState().then(rerender);
      }).then(function(){ saving--; });
    });
    return true;
  }

  // ----- 등·하원 -----
  function attend(no){
    return request('POST', '/api/attend', { no: no }).then(function(r){
      if(r.date) status.today = r.date;
      return r;
    });
  }
  function undoAttend(token){ return request('POST', '/api/attend/undo', { token: token }); }
  function deleteAttend(date, sid, field){
    return request('POST', '/api/attend/delete', { date: date, sid: Number(sid), field: field });
  }

  // ----- 백업 파일 불러오기 -----
  function importBackup(obj){
    return request('POST', '/api/import', { backup: obj });
  }

  // ----- 비밀번호 창 -----
  var lockEl = null, pending = null;

  function el(html){
    var d = document.createElement('div');
    d.innerHTML = html.trim();
    return d.firstChild;
  }

  function ensureUi(){
    if(lockEl) return;
    var css = document.createElement('style');
    css.textContent =
      '.nas-card{background:var(--white,#fff);border-radius:20px;padding:28px;width:min(380px,92vw);box-shadow:0 20px 60px rgba(0,0,0,.25)}' +
      '.nas-card h3{margin:0 0 6px;font-size:20px}' +
      '.nas-card p{margin:0 0 14px;font-size:14px;color:var(--text2,#666);line-height:1.5}' +
      '.nas-card input{width:100%;box-sizing:border-box;font-size:18px;padding:12px 14px;border:2px solid #ddd;border-radius:12px;margin-bottom:8px}' +
      '.nas-card label{display:block;font-size:13px;font-weight:700;color:var(--text2,#666);margin:8px 0 4px}' +
      '.nas-err{min-height:20px;font-size:13px;color:#d33;margin-bottom:8px}' +
      '.nas-btns{display:flex;gap:8px;justify-content:flex-end}' +
      '.nas-btns button{font-size:15px;font-weight:700;padding:10px 18px;border-radius:12px;border:none;cursor:pointer}' +
      '.nas-ok{background:var(--pink,#eb3192);color:#fff}.nas-cancel{background:var(--gray,#eee);color:var(--text,#222)}' +
      '.nas-lockbtn{margin-top:10px}';
    document.head.appendChild(css);

    lockEl = el(
      '<div class="mov" id="nasLock"><div class="nas-card">' +
      '<h3 id="nasLockTitle"></h3><p id="nasLockMsg"></p>' +
      '<input type="password" id="nasLockPw" autocomplete="current-password" inputmode="text">' +
      '<div class="nas-err" id="nasLockErr"></div>' +
      '<div class="nas-btns"><button class="nas-cancel" id="nasLockCancel">취소</button><button class="nas-ok" id="nasLockOk">확인</button></div>' +
      '</div></div>');
    document.body.appendChild(lockEl);
    document.getElementById('nasLockOk').addEventListener('click', submitPassword);
    document.getElementById('nasLockCancel').addEventListener('click', function(){ closeLock(new Error('취소했습니다.')); });
    document.getElementById('nasLockPw').addEventListener('keydown', function(e){
      if(e.key === 'Enter') submitPassword();
      if(e.key === 'Escape') closeLock(new Error('취소했습니다.'));
    });
  }

  function askPassword(role, why){
    ensureUi();
    if(pending && pending.role === role) return pending.promise;
    if(pending) closeLock(new Error('취소했습니다.'));
    var p = {};
    p.role = role;
    p.promise = new Promise(function(resolve, reject){ p.resolve = resolve; p.reject = reject; });
    pending = p;
    document.getElementById('nasLockTitle').textContent = '🔒 ' + ROLE_NAME[role] + ' 비밀번호';
    document.getElementById('nasLockMsg').textContent = why || (role === 'owner'
      ? '이 화면은 원장님만 열 수 있습니다.'
      : '이 화면은 선생님 비밀번호가 필요합니다.');
    document.getElementById('nasLockErr').textContent = '';
    var pw = document.getElementById('nasLockPw');
    pw.value = '';
    lockEl.classList.add('show');
    setTimeout(function(){ pw.focus(); }, 50);
    return p.promise;
  }

  function submitPassword(){
    if(!pending) return;
    var role = pending.role;
    var pw = document.getElementById('nasLockPw').value;
    if(!pw){ document.getElementById('nasLockErr').textContent = '비밀번호를 넣어 주세요.'; return; }
    request('POST', '/api/login', { role: role, password: pw }, true).then(function(){
      return refreshStatus();
    }).then(function(){
      return refresh();   // 권한이 바뀌면 받을 수 있는 내용(포인트 등)도 달라진다
    }).then(function(){
      lastActive = Date.now();
      closeLock(null);
    }).catch(function(e){
      document.getElementById('nasLockErr').textContent = e.message;
      document.getElementById('nasLockPw').select();
    });
  }

  function closeLock(err){
    if(lockEl) lockEl.classList.remove('show');
    var p = pending;
    pending = null;
    if(!p) return;
    if(err) p.reject(err); else p.resolve();
  }

  // ----- 처음 실행: 비밀번호 두 개 정하기 -----
  function runSetup(){
    ensureUi();
    return new Promise(function(resolve){
      var box = el(
        '<div class="mov show" id="nasSetup"><div class="nas-card">' +
        '<h3>🔐 처음 설정</h3>' +
        '<p>NAS 버전을 처음 켰습니다. 비밀번호 두 개를 정해 주세요. 원장님이 직접 정하세요.</p>' +
        '<label>선생님 공용 비밀번호 (선생님 4명이 함께 씀)</label><input type="password" id="nasSetT" autocomplete="new-password">' +
        '<input type="password" id="nasSetT2" placeholder="한 번 더" autocomplete="new-password">' +
        '<label>원장님 비밀번호 (원장님만)</label><input type="password" id="nasSetO" autocomplete="new-password">' +
        '<input type="password" id="nasSetO2" placeholder="한 번 더" autocomplete="new-password">' +
        '<div class="nas-err" id="nasSetErr"></div>' +
        '<div class="nas-btns"><button class="nas-ok" id="nasSetOk">정하기</button></div>' +
        '</div></div>');
      document.body.appendChild(box);
      document.getElementById('nasSetOk').addEventListener('click', function(){
        var v = function(id){ return document.getElementById(id).value; };
        var err = document.getElementById('nasSetErr');
        if(v('nasSetT') !== v('nasSetT2')){ err.textContent = '선생님 비밀번호 두 칸이 서로 다릅니다.'; return; }
        if(v('nasSetO') !== v('nasSetO2')){ err.textContent = '원장님 비밀번호 두 칸이 서로 다릅니다.'; return; }
        request('POST', '/api/setup', { teacher: v('nasSetT'), owner: v('nasSetO') }).then(function(){
          box.remove();
          resolve();
        }).catch(function(e){ err.textContent = e.message; });
      });
    });
  }

  // ----- 화면 이동 제한과 자동 잠금 -----
  function needRole(tab){ return TAB_ROLE[tab] || null; }

  function enterTab(tab){
    var need = needRole(tab);
    refreshStatus().catch(function(){}).then(function(){
      if(roleOk(need)) return;
      return askPassword(need);
    }).then(function(){
      lastActive = Date.now();
      goTab(tab, true);
      if(tab === 'settings') renderNasSettings();
    }).catch(function(e){
      if(e && e.message !== '취소했습니다.') showToast('⚠️ ' + e.message);
    });
  }

  // 출결 데스크(학원 PC)는 출결 화면으로 돌아오면 바로 잠근다
  function onHome(){
    if(status.desk && status.role !== 'none') lockAll(true);
  }

  function lockAll(quiet){
    fire('lock');
    return request('POST', '/api/logout', {}).then(refreshStatus).then(refresh).then(function(){
      if(!quiet) showToast('🔒 잠갔습니다.');
    }).catch(function(){});
  }

  function idleCheck(){
    var active = document.querySelector('.screen.active');
    var tab = active ? active.id.replace('screen-', '') : 'home';
    if(!needRole(tab) || Date.now() - lastActive < IDLE_MS) return;
    // 선생님 폰은 선생님 화면을 계속 열어 둔다. 원장님 화면만 잠근다 (설계서 3-2)
    if(!status.desk && needRole(tab) !== 'owner') return;
    goTab(document.body.classList.contains('nas-phone') ? 'today' : 'home');
    if(status.desk) lockAll(true);
    showToast('🔒 5분 동안 조작이 없어 잠갔습니다.');
  }

  // ----- 설정 화면: NAS 관리 -----
  function renderNasSettings(){
    var grid = document.querySelector('#screen-settings .settings-grid');
    if(!grid) return;
    var box = document.getElementById('nasSettings');
    if(!box){
      // 설정 화면의 3열 배치를 지키도록 맨 오른쪽 열 아래에 붙인다
      box = el(
        '<div class="set-group" id="nasSettings">' +
        '<div class="set-title">🖥️ NAS 서버</div>' +
        '<p class="holiday-desc" id="nasInfo"></p>' +
        '<div class="frow"><label>선생님 폰 즐겨찾기 (폰 카메라로 찍기)</label>' +
        '<div style="display:flex;gap:12px;align-items:center"><div id="nasQr" style="background:#fff;padding:6px;border-radius:10px;line-height:0"></div>' +
        '<div class="holiday-desc" id="nasAddr" style="word-break:break-all"></div></div></div>' +
        '<div class="frow"><label>이 기기를 출결 데스크로 쓰기</label>' +
        '<div class="holiday-add"><span id="nasDeskState" style="flex:1;align-self:center"></span><button class="holiday-btn" id="nasDeskBtn"></button></div></div>' +
        '<p class="holiday-desc">출결 데스크로 정한 기기는 비밀번호를 기억하지 않고, 출결 화면으로 돌아가거나 5분 동안 조작이 없으면 잠급니다. 학원 PC에만 켜 주세요.</p>' +
        '<div class="frow"><label>선생님 공용 비밀번호 바꾸기</label>' +
        '<div class="holiday-add"><input type="password" id="nasPwT" placeholder="새 비밀번호" autocomplete="new-password"><button class="holiday-btn" data-role="teacher">변경</button></div></div>' +
        '<div class="frow"><label>원장님 비밀번호 바꾸기</label>' +
        '<div class="holiday-add"><input type="password" id="nasPwO" placeholder="새 비밀번호" autocomplete="new-password"><button class="holiday-btn" data-role="owner">변경</button></div></div>' +
        '<p class="holiday-desc">선생님 비밀번호를 바꾸면 모든 선생님 폰에서 다시 입력해야 합니다. 선생님이 그만두거나 폰을 잃어버렸을 때 바꾸세요.</p>' +
        '<div class="frow"><label>자동 백업 (NAS의 backups 폴더)</label><div class="holiday-desc" id="nasBackups"></div></div>' +
        '<button class="save-btn set-save nas-lockbtn" id="nasLockBtn">🔒 지금 잠그기</button>' +
        '</div>');
      var cols = grid.querySelectorAll('.set-col');
      (cols.length ? cols[cols.length - 1] : grid).appendChild(box);
      document.getElementById('nasDeskBtn').addEventListener('click', function(){
        request('POST', '/api/desk', { on: !status.desk }).then(refreshStatus).then(renderNasSettings)
          .catch(function(e){ showToast('⚠️ ' + e.message); });
      });
      box.querySelectorAll('button[data-role]').forEach(function(b){
        b.addEventListener('click', function(){
          var role = b.getAttribute('data-role');
          var input = document.getElementById(role === 'owner' ? 'nasPwO' : 'nasPwT');
          if(!input.value){ showToast('새 비밀번호를 넣어 주세요.'); return; }
          if(!confirm(ROLE_NAME[role] + ' 비밀번호를 바꿀까요?')) return;
          request('POST', '/api/password', { role: role, password: input.value }).then(function(){
            input.value = '';
            showToast('✅ ' + ROLE_NAME[role] + ' 비밀번호를 바꿨습니다.');
            return refreshStatus();
          }).then(function(){
            if(!roleOk('owner')) goTab('home');
          }).catch(function(e){ showToast('⚠️ ' + e.message); });
        });
      });
      document.getElementById('nasLockBtn').addEventListener('click', function(){
        goTab('home');
        lockAll();
      });
    }
    document.getElementById('nasInfo').textContent = (status.serverVersion || 'NAS') + ' · 데이터는 NAS에 저장됩니다.';
    // 지금 이 화면을 연 주소를 QR로 보여 준다. 공유기를 바꿔 주소가 달라지면 폰으로 다시 찍으면 된다 (설계서 2-1)
    var addr = location.origin + '/';
    document.getElementById('nasAddr').innerHTML = '<b>' + escHtml(addr) + '</b><br>폰에서 이 주소를 열고 홈 화면에 추가하세요.';
    if(window.qrcode){
      try { var q = qrcode(0, 'M'); q.addData(addr); q.make(); document.getElementById('nasQr').innerHTML = q.createSvgTag(3, 0); } catch(e){}
    }
    document.getElementById('nasDeskState').textContent = status.desk ? '✅ 출결 데스크' : '일반 기기 (폰 등)';
    document.getElementById('nasDeskBtn').textContent = status.desk ? '해제' : '데스크로 지정';
    request('GET', '/api/backups').then(function(r){
      var list = r.list.slice(0, 5);
      document.getElementById('nasBackups').innerHTML = list.length
        ? list.map(function(b){ return escHtml(b.name) + ' (' + Math.max(1, Math.round(b.size / 1024)) + 'KB)'; }).join('<br>')
        : '아직 백업이 없습니다.';
    }).catch(function(){});
  }

  // ----- 시작 -----
  function boot(init){
    refreshStatus().then(function(s){
      if(s.needsSetup) return runSetup().then(refreshStatus);
    }).then(loadState).then(function(){
      loaded = true;
      init();
      if(typeof renderBoard === 'function') renderBoard();
      fire('boot');
      setInterval(poll, POLL_MS);
      setInterval(idleCheck, 15000);
      ['pointerdown', 'keydown'].forEach(function(t){
        document.addEventListener(t, function(){ lastActive = Date.now(); }, true);
      });
    }).catch(function(e){
      document.body.insertAdjacentHTML('afterbegin',
        '<div style="position:fixed;inset:0;z-index:999;background:#fff;display:flex;align-items:center;justify-content:center;padding:24px;text-align:center;font-size:18px;line-height:1.6">' +
        '⚠️ NAS 서버에서 데이터를 받지 못했습니다.<br>' + escHtml(e.message) + '<br><br><button onclick="location.reload()" style="font-size:16px;padding:10px 20px">다시 시도</button></div>');
    });
  }

  window.NAS = {
    boot: boot,
    save: save,
    attend: attend,
    undoAttend: undoAttend,
    deleteAttend: deleteAttend,
    importBackup: importBackup,
    needRole: needRole,
    enterTab: enterTab,
    onHome: onHome,
    isLoaded: function(){ return loaded; },
    request: function(method, url, body){ return request(method, url, body); },
    status: function(){ return status; },
    refresh: refresh,
    requireRole: requireRole,
    tabShown: function(n){ fire('tab', n); },
    onTab: function(fn){ hooks.tab.push(fn); },
    onRefresh: function(fn){ hooks.refresh.push(fn); },
    onLock: function(fn){ hooks.lock.push(fn); },
    onBoot: function(fn){ hooks.boot.push(fn); },
    today: function(){ return status.today || today(); },
  };
})();
