// 포인트 (설계서 9절)
//   - 잔액·누적 상점은 저장하지 않고 기록(points 표)에서 계산한다. 기록이 진실의 원천.
//   - 실수는 지우지 않고 "취소됨"(canceled_at)을 붙여 되돌린다.
//   - 매점 물건·이유 버튼·선생님 이름·자동 상점·하루 한도는 원장님 설정값(kv 'pointConfig').
//   - 자동 보너스(향상·유지)는 AI 없이 이 코드가 계산한다. 같은 상황이면 늘 같은 점수.
import { kvGet, kvSet, tx } from './db.js';
import { HttpError } from './http.js';
import { now, today, fmtDate, fmtHM, isDate } from './time.js';

export const POINT_SCHEMA = `
CREATE TABLE IF NOT EXISTS points (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id  INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  date        TEXT    NOT NULL,              -- YYYY-MM-DD (NAS 시계)
  time        TEXT    NOT NULL,              -- HH:MM
  kind        TEXT    NOT NULL,              -- merit(상점) / demerit(벌점) / spend(소진)
  source      TEXT    NOT NULL,              -- manual(직접) / attend(출석) / improve(향상) / keep(유지)
  reason      TEXT    NOT NULL,              -- 이유 또는 물건 이름 (글자로 남긴다)
  amount      INTEGER NOT NULL,              -- 부호 포함 (+상점, −벌점·소진)
  teacher     TEXT    NOT NULL,              -- 준 선생님 이름, 자동이면 '자동'
  exempt      INTEGER NOT NULL DEFAULT 0,    -- 1 = 하루 한도에 넣지 않음
  attend_date TEXT,                          -- 출석 상점: 연결된 출결 날짜
  bonus_week  TEXT,                          -- 향상·유지 보너스: 대상 주의 월요일
  canceled_at TEXT,                          -- 'YYYY-MM-DD HH:MM'
  canceled_by TEXT
);
CREATE INDEX IF NOT EXISTS points_student ON points(student_id, date);
CREATE INDEX IF NOT EXISTS points_date ON points(date);
`;

const KINDS = ['merit', 'demerit', 'spend'];
const AUTO = '자동';

// 처음 넣어 두는 값 (9-3절, 결재 대기 — 모두 설정 화면에서 바꿀 수 있다)
export function defaultConfig() {
  let n = 0;
  const id = (p) => p + (++n);
  const reason = (kind, name, amount, exempt = false) => ({ id: id('r'), kind, name, amount, exempt, hidden: false });
  return {
    reasons: [
      reason('merit', '수업 태도 우수', 20), reason('merit', '과제 완료', 30), reason('merit', '단어시험 통과', 30),
      reason('merit', '단어시험 만점', 50), reason('merit', '시험 성적 향상', 300, true), reason('merit', '내신 목표 달성', 1000, true),
      reason('demerit', '지각', 10), reason('demerit', '숙제 미제출', 30), reason('demerit', '수업 방해', 50),
      reason('demerit', '수업 중 휴대폰 사용', 50), reason('demerit', '무단 결석', 100),
    ],
    items: [
      ['과자', 100], ['음료수·아이스크림', 200], ['컵라면', 300], ['볼펜·형광펜', 300], ['노트', 500],
      ['편의점 상품권 5천원', 5000], ['문화상품권 1만원', 10000], ['치킨 한 마리', 20000],
    ].map(([name, price]) => ({ id: id('i'), name, price, hidden: false })),
    teachers: ['원장샘', '매니저샘', '내신영어샘', '삼성영어샘'].map((name) => ({ id: id('t'), name, hidden: false })),
    auto: { attendOn: true, attend: 10, improveOn: true, improveMax: 100, keepOn: true, keep: 20 },
    limit: { mode: 'student', perStudent: 300, perTeacher: 2000 },
    // 이 날짜 이후에 시작하는 주부터 향상·유지 보너스를 계산한다 (설치 직후 지난 기록으로 한꺼번에 주지 않게)
    bonusFrom: today(),
    seq: n,
  };
}

const int = (v, min, max) => {
  const x = Math.trunc(Number(v));
  return Number.isFinite(x) ? Math.min(max, Math.max(min, x)) : null;
};
const text = (v, max) => String(v == null ? '' : v).trim().slice(0, max);

// 설정 화면에서 받은 값을 검사·정리한다
export function cleanConfig(b, cur) {
  if (!b || typeof b !== 'object') throw new HttpError(400, '포인트 설정 형식이 올바르지 않습니다.');
  let seq = cur.seq || 0;
  const newId = (p) => p + (++seq);
  const list = (arr, label) => {
    if (!Array.isArray(arr)) throw new HttpError(400, label + ' 목록이 없습니다.');
    if (arr.length > 100) throw new HttpError(400, label + '은(는) 100개까지 둘 수 있습니다.');
    return arr;
  };
  const reasons = list(b.reasons, '이유 버튼').map((r) => {
    const name = text(r.name, 30), amount = int(r.amount, 1, 100000);
    if (!name || amount == null) throw new HttpError(400, '이유 버튼의 이름과 점수(1 이상)를 넣어 주세요.');
    if (!['merit', 'demerit'].includes(r.kind)) throw new HttpError(400, '이유 버튼 종류가 올바르지 않습니다.');
    return { id: /^r\d+$/.test(r.id) ? r.id : newId('r'), kind: r.kind, name, amount, exempt: r.kind === 'merit' && !!r.exempt, hidden: !!r.hidden };
  });
  const items = list(b.items, '매점 물건').map((r) => {
    const name = text(r.name, 30), price = int(r.price, 1, 1000000);
    if (!name || price == null) throw new HttpError(400, '매점 물건의 이름과 가격(1 이상)을 넣어 주세요.');
    return { id: /^i\d+$/.test(r.id) ? r.id : newId('i'), name, price, hidden: !!r.hidden };
  });
  const teachers = list(b.teachers, '선생님 이름').map((r) => {
    const name = text(r.name, 20);
    if (!name || name === AUTO) throw new HttpError(400, '선생님 이름을 넣어 주세요. ("자동"은 쓸 수 없습니다)');
    return { id: /^t\d+$/.test(r.id) ? r.id : newId('t'), name, hidden: !!r.hidden };
  });
  if (!teachers.some((t) => !t.hidden)) throw new HttpError(400, '숨기지 않은 선생님 이름이 한 명은 있어야 합니다.');
  const a = b.auto || {}, l = b.limit || {};
  const auto = {
    attendOn: !!a.attendOn, attend: int(a.attend, 0, 10000) ?? cur.auto.attend,
    improveOn: !!a.improveOn, improveMax: int(a.improveMax, 0, 10000) ?? cur.auto.improveMax,
    keepOn: !!a.keepOn, keep: int(a.keep, 0, 10000) ?? cur.auto.keep,
  };
  const limit = {
    mode: ['student', 'teacher', 'none'].includes(l.mode) ? l.mode : 'student',
    perStudent: int(l.perStudent, 1, 1000000) ?? cur.limit.perStudent,
    perTeacher: int(l.perTeacher, 1, 1000000) ?? cur.limit.perTeacher,
  };
  return { reasons, items, teachers, auto, limit, bonusFrom: cur.bonusFrom, seq };
}

// ----- 주 계산 (월~일) -----
function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T00:00:00');
  d.setDate(d.getDate() + n);
  return fmtDate(d);
}
export function mondayOf(dateStr) {
  const d = new Date(dateStr + 'T00:00:00');
  return addDays(dateStr, -((d.getDay() + 6) % 7));
}

export function createPoints(db, { changed = () => {}, log = () => {} } = {}) {
  db.exec(POINT_SCHEMA);

  function config() {
    let c = kvGet(db, 'pointConfig', null);
    if (!c) { c = defaultConfig(); kvSet(db, 'pointConfig', c); }
    return c;
  }
  function saveConfig(b) {
    const c = cleanConfig(b, config());
    kvSet(db, 'pointConfig', c);
    changed();
    return { ok: true, config: c };
  }

  const stamp = () => { const n = now(); return { date: fmtDate(n), time: fmtHM(n) }; };

  function insert(r) {
    const { date, time } = r.date ? r : stamp();
    return Number(db.prepare(`INSERT INTO points (student_id, date, time, kind, source, reason, amount, teacher, exempt, attend_date, bonus_week)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(r.sid, date, time || stamp().time, r.kind, r.source, r.reason, r.amount, r.teacher,
      r.exempt ? 1 : 0, r.attendDate || null, r.bonusWeek || null).lastInsertRowid);
  }

  function balanceOf(sid) {
    const r = db.prepare(`SELECT COALESCE(SUM(amount),0) bal, COALESCE(SUM(CASE WHEN kind='merit' THEN amount END),0) merit
      FROM points WHERE student_id = ? AND canceled_at IS NULL`).get(sid);
    return { balance: Number(r.bal), merit: Number(r.merit) };
  }
  function summary() {
    const out = {};
    for (const r of db.prepare(`SELECT student_id sid, SUM(amount) bal, COALESCE(SUM(CASE WHEN kind='merit' THEN amount END),0) merit
      FROM points WHERE canceled_at IS NULL GROUP BY student_id`).all()) out[r.sid] = { balance: Number(r.bal), merit: Number(r.merit) };
    return out;
  }

  function teacherName(name, cfg) {
    const n = text(name, 20);
    if (!n) throw new HttpError(400, '선생님 이름을 골라 주세요.');
    if (!cfg.teachers.some((t) => t.name === n && !t.hidden)) throw new HttpError(400, '선생님 이름 목록에 없는 이름입니다. 다시 골라 주세요.');
    return n;
  }
  function studentsByIds(ids) {
    if (!Array.isArray(ids) || !ids.length) throw new HttpError(400, '학생을 골라 주세요.');
    if (ids.length > 200) throw new HttpError(400, '한 번에 200명까지 줄 수 있습니다.');
    const get = db.prepare('SELECT id, no, name FROM students WHERE id = ?');
    const out = [...new Set(ids.map(Number))].map((id) => get.get(id));
    if (out.some((s) => !s)) throw new HttpError(404, '학생을 찾을 수 없습니다. 화면을 새로 고쳐 주세요.');
    return out;
  }

  // ----- 상점·벌점 주기 (여러 명 한 번에 가능) -----
  function give(b) {
    const cfg = config();
    const kind = b.kind;
    if (kind !== 'merit' && kind !== 'demerit') throw new HttpError(400, '상점 또는 벌점을 골라 주세요.');
    const teacher = teacherName(b.teacher, cfg);
    let reason, amount, exempt = false;
    if (b.reasonId) {
      const r = cfg.reasons.find((x) => x.id === b.reasonId && x.kind === kind && !x.hidden);
      if (!r) throw new HttpError(400, '이유 버튼을 찾을 수 없습니다. 화면을 새로 고쳐 주세요.');
      reason = r.name; amount = r.amount; exempt = !!r.exempt;
    } else {
      reason = text(b.reason, 30);
      amount = int(b.amount, 1, 100000);
      if (!reason) throw new HttpError(400, '이유를 적어 주세요.');
      if (amount == null || Number(b.amount) < 1) throw new HttpError(400, '점수는 1 이상의 숫자로 넣어 주세요.');
    }
    const students = studentsByIds(b.studentIds);
    const signed = kind === 'merit' ? amount : -amount;
    const td = today();

    return tx(db, () => {
      // 하루 한도 (상점만, 직접 준 것 중 한도 제외가 아닌 것)
      if (kind === 'merit' && !exempt && cfg.limit.mode !== 'none') {
        if (cfg.limit.mode === 'student') {
          const q = db.prepare(`SELECT COALESCE(SUM(amount),0) s FROM points WHERE student_id = ? AND date = ? AND kind = 'merit'
            AND source = 'manual' AND exempt = 0 AND canceled_at IS NULL`);
          const over = students.filter((s) => Number(q.get(s.id, td).s) + amount > cfg.limit.perStudent);
          if (over.length) {
            throw new HttpError(409, '하루 상점 한도(' + cfg.limit.perStudent.toLocaleString() + '점)를 넘습니다: '
              + over.map((s) => s.name + '(오늘 ' + Number(q.get(s.id, td).s).toLocaleString() + '점)').join(', '));
          }
        } else {
          const used = Number(db.prepare(`SELECT COALESCE(SUM(amount),0) s FROM points WHERE teacher = ? AND date = ? AND kind = 'merit'
            AND source = 'manual' AND exempt = 0 AND canceled_at IS NULL`).get(teacher, td).s);
          if (used + amount * students.length > cfg.limit.perTeacher) {
            throw new HttpError(409, teacher + '의 오늘 상점 한도(' + cfg.limit.perTeacher.toLocaleString() + '점)를 넘습니다. 오늘 남은 점수: '
              + Math.max(0, cfg.limit.perTeacher - used).toLocaleString() + '점');
          }
        }
      }
      const ids = students.map((s) => insert({ sid: s.id, kind, source: 'manual', reason, amount: signed, teacher, exempt }));
      changed();
      return { ok: true, ids, count: ids.length, amount: signed, reason };
    });
  }

  // ----- 매점 교환 (외상 없음) -----
  function spend(b) {
    const cfg = config();
    const teacher = teacherName(b.teacher, cfg);
    const item = cfg.items.find((x) => x.id === b.itemId && !x.hidden);
    if (!item) throw new HttpError(400, '매점 물건을 찾을 수 없습니다. 화면을 새로 고쳐 주세요.');
    const [s] = studentsByIds([b.studentId]);
    return tx(db, () => {
      const { balance } = balanceOf(s.id);
      if (balance < item.price) throw new HttpError(409, '포인트가 모자랍니다. (현재 ' + balance.toLocaleString() + '점, 필요 ' + item.price.toLocaleString() + '점)');
      const id = insert({ sid: s.id, kind: 'spend', source: 'manual', reason: item.name, amount: -item.price, teacher });
      changed();
      return { ok: true, id, balance: balance - item.price };
    });
  }

  // ----- 취소 (당일 기록 = 선생님, 지난 날짜 = 원장님) -----
  function cancel(id, b, role) {
    const r = db.prepare('SELECT * FROM points WHERE id = ?').get(id);
    if (!r) throw new HttpError(404, '기록을 찾을 수 없습니다.');
    if (r.canceled_at) throw new HttpError(409, '이미 취소된 기록입니다.');
    if (r.date !== today() && role !== 'admin') throw new HttpError(401, '지난 날짜 기록은 원장님 비밀번호가 있어야 취소할 수 있습니다.');
    const cfg = config();
    const by = role === 'admin' && !b.teacher ? '원장님' : teacherName(b.teacher, cfg);
    const n = now();
    db.prepare('UPDATE points SET canceled_at = ?, canceled_by = ? WHERE id = ?').run(fmtDate(n) + ' ' + fmtHM(n), by, id);
    changed();
    return { ok: true };
  }

  // ----- 출석 상점 (등원 체크가 확정되면 바로, 하루 1회) -----
  function onCheckIn(sid, date) {
    const cfg = config();
    if (!cfg.auto.attendOn || !cfg.auto.attend) return { added: 0, ...balanceOf(sid) };
    const has = db.prepare(`SELECT 1 FROM points WHERE student_id = ? AND source = 'attend' AND attend_date = ? AND canceled_at IS NULL`).get(sid, date);
    if (!has) insert({ sid, kind: 'merit', source: 'attend', reason: '출석', amount: cfg.auto.attend, teacher: AUTO, attendDate: date });
    return { added: has ? 0 : cfg.auto.attend, ...balanceOf(sid) };
  }
  // 등원 기록이 사라지면(6초 취소, 선생님 ✕) 출석 상점도 함께 취소
  function onCheckInRemoved(sid, date, by) {
    const n = now();
    db.prepare(`UPDATE points SET canceled_at = ?, canceled_by = ? WHERE student_id = ? AND source = 'attend' AND attend_date = ? AND canceled_at IS NULL`)
      .run(fmtDate(n) + ' ' + fmtHM(n), by, sid, date);
  }

  // ----- 출석 향상·유지 보너스 (매주 월요일, 꺼져 있었으면 켜진 뒤) -----
  function weeklyBonus() {
    const cfg = config();
    const thisMon = mondayOf(today());
    const week = addDays(thisMon, -7);                 // 지난주 월요일 = 대상 주
    if (!(cfg.auto.improveOn || cfg.auto.keepOn)) return null;
    if (week < mondayOf(cfg.bonusFrom)) return null;   // 포인트를 쓰기 시작한 주보다 앞이면 주지 않는다
    const done = kvGet(db, 'pointBonusWeeks', {});
    if (done[week]) return null;

    const holidays = new Set(db.prepare('SELECT date FROM holidays').all().map((r) => r.date));
    const opDays = (from, n) => {
      const out = [];
      for (let i = 0; i < n; i++) {
        const d = addDays(from, i), wd = new Date(d + 'T00:00:00').getDay();
        if (wd !== 0 && wd !== 6 && !holidays.has(d)) out.push(d);
      }
      return out;
    };
    const lastOps = opDays(week, 7), priorOps = opDays(addDays(week, -14), 14);
    const attended = db.prepare('SELECT COUNT(*) c FROM attendance WHERE student_id = ? AND date = ?');
    const count = (sid, days) => days.reduce((a, d) => a + Number(attended.get(sid, d).c), 0);

    let given = 0;
    tx(db, () => {
      if (lastOps.length && priorOps.length) {
        for (const s of db.prepare('SELECT id FROM students').all()) {
          const prior = count(s.id, priorOps);
          if (!prior) continue;                          // 신규·복귀 학생
          const last = count(s.id, lastOps);
          // 부동소수 오차가 없게 정수로 계산: 향상률 = (지난주 출석률 − 그 전 2주 출석률) ÷ 그 전 2주 출석률 × 100
          const diff = last * priorOps.length - prior * lastOps.length;
          const up = Math.floor((diff * 100) / (prior * lastOps.length));
          const date = today(), time = '00:00';
          if (cfg.auto.improveOn && up > 0 && cfg.auto.improveMax > 0) {
            insert({ sid: s.id, date, time, kind: 'merit', source: 'improve', reason: '출석 향상 보너스', amount: Math.min(up, cfg.auto.improveMax), teacher: AUTO, bonusWeek: week });
            given++;
          }
          if (cfg.auto.keepOn && cfg.auto.keep > 0 && diff >= 0) {
            insert({ sid: s.id, date, time, kind: 'merit', source: 'keep', reason: '출석 유지 보너스', amount: cfg.auto.keep, teacher: AUTO, bonusWeek: week });
            given++;
          }
        }
      }
      done[week] = fmtDate(now()) + ' ' + fmtHM(now());
      kvSet(db, 'pointBonusWeeks', done);
    });
    log('출석 보너스 (' + week + ' 주): ' + given + '건');
    if (given) changed();
    return { week, given };
  }

  // ----- 조회 -----
  const rowOut = (r) => ({
    id: r.id, sid: r.student_id, date: r.date, time: r.time, kind: r.kind, source: r.source, reason: r.reason,
    amount: r.amount, teacher: r.teacher, exempt: !!r.exempt, attendDate: r.attend_date, bonusWeek: r.bonus_week,
    canceledAt: r.canceled_at, canceledBy: r.canceled_by,
  });
  function history(sid, limit = 100) {
    return db.prepare('SELECT * FROM points WHERE student_id = ? ORDER BY date DESC, time DESC, id DESC LIMIT ?').all(sid, limit).map(rowOut);
  }
  function log_(from, to) {
    if (!isDate(from) || !isDate(to)) throw new HttpError(400, '날짜 형식이 올바르지 않습니다.');
    return db.prepare(`SELECT p.*, s.no, s.name FROM points p JOIN students s ON s.id = p.student_id
      WHERE p.date BETWEEN ? AND ? ORDER BY p.date DESC, p.time DESC, p.id DESC LIMIT 5000`).all(from, to)
      .map((r) => Object.assign(rowOut(r), { no: r.no, name: r.name }));
  }
  function todaysFor(sid, date) {
    return db.prepare('SELECT * FROM points WHERE student_id = ? AND date = ? AND canceled_at IS NULL ORDER BY id').all(sid, date).map(rowOut);
  }

  const KIND_KO = { merit: '상점', demerit: '벌점', spend: '소진' };
  const SOURCE_KO = { manual: '직접', attend: '출석', improve: '향상', keep: '유지' };
  function csv(from, to) {
    const q = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
    const head = ['날짜', '시각', '번호', '이름', '종류', '출처', '이유·물건', '점수', '선생님', '취소 일시', '취소한 사람'];
    const rows = log_(from, to).reverse().map((r) => [r.date, r.time, r.no, r.name, KIND_KO[r.kind], SOURCE_KO[r.source], r.reason, r.amount, r.teacher, r.canceledAt || '', r.canceledBy || '']);
    return '﻿' + [head, ...rows].map((a) => a.map(q).join(',')).join('\r\n');
  }

  // ----- 백업 -----
  function exportAll() {
    return {
      points: db.prepare('SELECT * FROM points ORDER BY id').all().map(rowOut),
      pointConfig: config(),
      pointBonusWeeks: kvGet(db, 'pointBonusWeeks', {}),
    };
  }
  // 학생 표를 다시 채운 뒤 부른다 (같은 트랜잭션 안). keep = 백업에 포인트가 없을 때 살려 둘 기존 기록
  function importAll(obj, studentIds, keep) {
    db.exec('DELETE FROM points');
    const rows = Array.isArray(obj.points) ? obj.points : keep;
    let n = 0, skipped = 0;
    const ins = db.prepare(`INSERT INTO points (id, student_id, date, time, kind, source, reason, amount, teacher, exempt, attend_date, bonus_week, canceled_at, canceled_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const r of rows) {
      if (!r || !studentIds.has(Number(r.sid)) || !isDate(r.date) || !KINDS.includes(r.kind) || !Number.isFinite(Number(r.amount))) { skipped++; continue; }
      ins.run(Number(r.id) || null, Number(r.sid), r.date, String(r.time || '00:00').slice(0, 5), r.kind, String(r.source || 'manual'),
        text(r.reason, 60), Math.trunc(Number(r.amount)), text(r.teacher, 20) || AUTO, r.exempt ? 1 : 0,
        r.attendDate || null, r.bonusWeek || null, r.canceledAt || null, r.canceledBy || null);
      n++;
    }
    if (obj.pointConfig && typeof obj.pointConfig === 'object') {
      try { kvSet(db, 'pointConfig', cleanConfig(obj.pointConfig, Object.assign(defaultConfig(), { bonusFrom: obj.pointConfig.bonusFrom || today() }))); }
      catch { /* 손상된 설정이면 지금 설정을 그대로 둔다 */ }
    }
    if (obj.pointBonusWeeks && typeof obj.pointBonusWeeks === 'object') kvSet(db, 'pointBonusWeeks', obj.pointBonusWeeks);
    return { points: n, pointsSkipped: skipped };
  }
  function currentRows() { return db.prepare('SELECT * FROM points ORDER BY id').all().map(rowOut); }

  return {
    config, saveConfig, give, spend, cancel, onCheckIn, onCheckInRemoved, weeklyBonus,
    balanceOf, summary, history, log: log_, todaysFor, csv, exportAll, importAll, currentRows,
  };
}
