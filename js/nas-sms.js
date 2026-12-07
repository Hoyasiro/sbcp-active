// ===== NAS 버전: 자동 문자 설정 (설계서 5절) =====
// 설정 화면(원장님)에 "자동 문자" 칸을 붙인다.
// - 켜기/끄기, 원장님 폰 주소(자동으로 찾기), 발송 앱 아이디·비밀번호, 연결 확인, 시험 발송
// - 문자 대기 ○건 / 최근 실패 ○건, 최근 문자 목록, 실패 다시 보내기
(function(){
  'use strict';
  if(!window.NAS) return;

  var STATUS = { hold:'확정 대기', pending:'보내는 중', sent:'보냄', delivered:'전달됨', failed:'실패', canceled:'취소' };
  var timer = null;

  function $(id){ return document.getElementById(id); }
  function esc(s){ return escHtml(s == null ? '' : String(s)); }
  function hm(ms){ var d = new Date(ms); return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2); }

  function ensureBox(){
    if($('nasSms')) return true;
    var cols = document.querySelectorAll('#screen-settings .settings-grid .set-col');
    if(!cols.length) return false;
    var css = document.createElement('style');
    css.textContent =
      '.sms-stat{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px}' +
      '.sms-stat span{border-radius:999px;padding:4px 10px;font-size:12px;font-weight:700;background:var(--gray);color:var(--text2)}' +
      '.sms-stat span.warn{background:#fdecea;color:#c0392b}.sms-stat span.ok{background:#e6f7ee;color:#1f8a57}' +
      '.sms-list{max-height:220px;overflow-y:auto;font-size:12px}' +
      '.sms-list div{display:flex;gap:6px;padding:5px 0;border-bottom:1px dashed #eee;align-items:center}' +
      '.sms-list .t{color:var(--text2);min-width:62px}.sms-list .n{flex:1}.sms-list .n small{display:block;color:#c0392b}' +
      '.sms-list b{font-weight:700;border-radius:6px;padding:1px 6px;background:var(--gray)}' +
      '.sms-list b.failed{background:#fdecea;color:#c0392b}.sms-list b.delivered,.sms-list b.sent{background:#e6f7ee;color:#1f8a57}';
    document.head.appendChild(css);
    var box = document.createElement('div');
    box.className = 'set-group';
    box.id = 'nasSms';
    box.innerHTML =
      '<div class="set-title">📱 자동 문자 (원장님 폰)</div>' +
      '<p class="holiday-desc">등·하원 후 약 10초가 지나면 "문자 받기"에 체크된 학부모에게 원장님 폰으로 문자를 보냅니다. ' +
      '원장님 폰에 <b>SMS Gateway</b> 앱을 설치하고 <b>로컬 서버</b>를 켠 뒤, 앱 화면에 나온 주소·아이디·비밀번호를 넣으세요.</p>' +
      '<div class="sms-stat" id="smsStat"></div>' +
      '<div class="frow"><label><input type="checkbox" id="smsOn"> 등·하원 문자 보내기</label></div>' +
      '<div class="frow"><label>원장님 폰 주소 (앱에 나온 주소)</label><div class="holiday-add">' +
      '<input type="text" id="smsAddr" placeholder="예: 192.168.0.23:8080"><button class="holiday-btn" id="smsFind">자동으로 찾기</button></div></div>' +
      '<div class="frow"><label>앱 아이디 / 비밀번호</label><div class="holiday-add">' +
      '<input type="text" id="smsUser" placeholder="아이디" autocomplete="off"><input type="password" id="smsPass" placeholder="비밀번호" autocomplete="new-password"></div></div>' +
      '<div class="holiday-add"><button class="holiday-btn" id="smsSave" style="flex:1">저장</button><button class="holiday-btn" id="smsCheck" style="flex:1">연결 확인</button></div>' +
      '<div class="frow" style="margin-top:10px"><label>시험 문자 보내기</label><div class="holiday-add">' +
      '<input type="text" id="smsTestNo" placeholder="받을 번호 010-0000-0000" inputmode="numeric" oninput="fmtPhone(this)"><button class="holiday-btn" id="smsTest">보내기</button></div></div>' +
      '<div class="frow"><label>최근 문자 <button class="holiday-btn" id="smsRetry" style="padding:4px 10px;font-size:12px;margin-left:6px">실패 다시 보내기</button></label>' +
      '<div class="sms-list" id="smsList"></div></div>';
    cols[Math.min(1, cols.length - 1)].appendChild(box);

    $('smsSave').onclick = function(){ save().then(function(){ showToast('✅ 문자 설정을 저장했습니다.'); }); };
    $('smsCheck').onclick = function(){
      save().then(function(){ return NAS.request('POST', '/api/sms/check'); }).then(function(r){
        showToast(r.ok ? '✅ 원장님 폰과 연결됐습니다.' + (r.version ? ' (앱 ' + r.version + ')' : '') : '⚠️ ' + r.error);
      }).catch(function(e){ showToast('⚠️ ' + e.message); });
    };
    $('smsFind').onclick = function(){
      showToast('🔎 와이파이 안에서 원장님 폰을 찾는 중입니다… (최대 1분)');
      save().then(function(){ return NAS.request('POST', '/api/sms/discover'); }).then(function(r){
        showToast(r.ok ? '✅ 찾았습니다: ' + r.address : '⚠️ ' + r.error);
        render();
      }).catch(function(e){ showToast('⚠️ ' + e.message); });
    };
    $('smsTest').onclick = function(){
      NAS.request('POST', '/api/sms/test', { phone: $('smsTestNo').value }).then(function(){
        showToast('📨 시험 문자를 대기열에 넣었습니다.');
        setTimeout(render, 1500);
      }).catch(function(e){ showToast('⚠️ ' + e.message); });
    };
    $('smsRetry').onclick = function(){
      NAS.request('POST', '/api/sms/retry').then(function(r){ showToast('↻ ' + r.count + '건을 다시 보냅니다.'); render(); })
        .catch(function(e){ showToast('⚠️ ' + e.message); });
    };
    return true;
  }

  function save(){
    var body = { enabled: $('smsOn').checked, address: $('smsAddr').value.trim(), username: $('smsUser').value.trim() };
    if($('smsPass').value) body.password = $('smsPass').value;
    return NAS.request('PUT', '/api/sms/config', body).then(function(){ $('smsPass').value = ''; return render(); })
      .catch(function(e){ showToast('⚠️ ' + e.message); throw e; });
  }

  var filled = false;
  function render(){
    if(!ensureBox()) return Promise.resolve();
    return NAS.request('GET', '/api/sms').then(function(r){
      var c = r.config;
      // 입력 중인 칸은 덮어쓰지 않는다
      if(!filled || document.activeElement !== $('smsAddr')) $('smsAddr').value = c.address || '';
      if(!filled){ $('smsOn').checked = c.enabled; $('smsUser').value = c.username || ''; }
      $('smsPass').placeholder = c.hasPassword ? '비밀번호 (바꿀 때만)' : '비밀번호';
      filled = true;
      $('smsStat').innerHTML =
        '<span class="' + (c.enabled ? 'ok' : '') + '">' + (c.enabled ? '켜짐' : '꺼짐') + '</span>' +
        '<span class="' + (r.waiting ? 'warn' : '') + '">대기 ' + r.waiting + '건</span>' +
        '<span class="' + (r.failed24h ? 'warn' : '') + '">최근 실패 ' + r.failed24h + '건</span>' +
        '<span>오늘 보냄 ' + r.sentToday + '건</span>' +
        (r.lastError && (!r.lastOk || r.lastErrorAt > r.lastOk) ? '<span class="warn">' + esc(r.lastError) + '</span>' : '');
      $('smsList').innerHTML = r.recent.length ? r.recent.map(function(m){
        return '<div title="' + esc(m.body || '') + '"><span class="t">' + hm(m.at) + '</span>' +
          '<span class="n">' + esc(m.name) + (m.kind === 'in' ? ' 등원' : m.kind === 'out' ? ' 하원' : '') + ' → ' + esc(m.who) + ' ' + esc(m.phone) +
          (m.error && m.status !== 'sent' && m.status !== 'delivered' ? '<small>' + esc(m.error) + '</small>' : '') + '</span>' +
          '<b class="' + m.status + '">' + (STATUS[m.status] || m.status) + '</b></div>';
      }).join('') : '<div class="n" style="color:var(--text2)">아직 보낸 문자가 없습니다.</div>';
    }).catch(function(){ /* 원장님 접속이 풀렸으면 설정 화면 자체가 잠긴다 */ });
  }

  NAS.onTab(function(n){
    clearInterval(timer);
    if(n !== 'settings') return;
    filled = false;
    render();
    timer = setInterval(function(){ if(document.querySelector('#screen-settings.active')) render(); else clearInterval(timer); }, 5000);
  });
})();
