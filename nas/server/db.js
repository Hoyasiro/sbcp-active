// SQLite 데이터베이스 (Node 내장 node:sqlite — 외부 패키지 없음)
// 파일 하나(sbcp.db)에 모든 데이터가 들어간다. 백업은 이 파일을 복사하는 것과 같다.
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS students (
  id         INTEGER PRIMARY KEY,           -- 데스크톱판의 id(Date.now())를 그대로 쓴다 → 백업 파일과 호환
  no         TEXT    NOT NULL UNIQUE,       -- 2자리 등록번호
  name       TEXT    NOT NULL,
  level      TEXT    NOT NULL DEFAULT '',
  mom_phone  TEXT    NOT NULL DEFAULT '',
  mom_sms    INTEGER NOT NULL DEFAULT 1,    -- 1 = 등·하원 문자 받기
  dad_phone  TEXT    NOT NULL DEFAULT '',
  dad_sms    INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS attendance (
  date       TEXT    NOT NULL,              -- YYYY-MM-DD
  student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  in_time    TEXT    NOT NULL,              -- HH:MM
  out_time   TEXT,
  PRIMARY KEY (date, student_id)
);

CREATE TABLE IF NOT EXISTS holidays (
  date TEXT PRIMARY KEY
);

-- 작은 설정·묶음 데이터 (JSON 문자열): settings, weekly(지난주 리포트), lucky(럭키 드로우), auth(비밀번호 해시)
CREATE TABLE IF NOT EXISTS kv (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 선생님 공용 비밀번호를 "기억"한 기기 (선생님 폰). 토큰 원문은 저장하지 않고 해시만 둔다
CREATE TABLE IF NOT EXISTS teacher_devices (
  token_hash      TEXT PRIMARY KEY,
  teacher_version INTEGER NOT NULL,          -- 비밀번호를 바꾸면 버전이 올라가 예전 기기는 모두 풀린다
  created_at      TEXT NOT NULL,
  last_seen       TEXT NOT NULL
);

-- 출결 데스크 모드로 지정된 기기 (학원 PC). 비밀번호를 기억하지 않는다
CREATE TABLE IF NOT EXISTS desk_devices (
  token_hash TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);
`;

export function openDb(file) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;');
  db.exec(SCHEMA);
  return db;
}

export function kvGet(db, key, fallback) {
  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(key);
  if (!row) return fallback;
  try { return JSON.parse(row.value); } catch { return fallback; }
}

export function kvSet(db, key, value) {
  db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, JSON.stringify(value));
}

export function kvDelete(db, key) {
  db.prepare('DELETE FROM kv WHERE key = ?').run(key);
}

// 여러 문장을 한 번에 성공/실패시킨다 (중간에 실패하면 아무것도 바뀌지 않음)
export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
