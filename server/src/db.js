'use strict';
// 데이터베이스 (SQLite 파일 하나)
// Node 22에 들어 있는 node:sqlite를 쓴다. 따로 설치할 라이브러리가 없어 NAS Docker 이미지가 단순해진다.

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS students (
  id        INTEGER PRIMARY KEY,
  no        TEXT NOT NULL UNIQUE,
  name      TEXT NOT NULL,
  level     TEXT NOT NULL DEFAULT '',
  mom_phone TEXT NOT NULL DEFAULT '',
  mom_sms   INTEGER NOT NULL DEFAULT 0,
  dad_phone TEXT NOT NULL DEFAULT '',
  dad_sms   INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS attendance (
  date       TEXT NOT NULL,
  student_id INTEGER NOT NULL,
  in_time    TEXT,
  out_time   TEXT,
  PRIMARY KEY (date, student_id)
);
CREATE INDEX IF NOT EXISTS attendance_student ON attendance(student_id);
CREATE TABLE IF NOT EXISTS holidays (
  date TEXT PRIMARY KEY
);
-- 설정, 지난주 리포트(weekly), 럭키 드로우(lucky)처럼 통째로 다루는 묶음
CREATE TABLE IF NOT EXISTS kv (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS passwords (
  role       TEXT PRIMARY KEY,
  hash       TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1
);
-- 포인트 (설계서 9절). 잔액은 저장하지 않고 이 기록에서 계산한다.
CREATE TABLE IF NOT EXISTS point_records (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id  INTEGER NOT NULL,
  date        TEXT NOT NULL,            -- YYYY-MM-DD (하루 한도·당일 취소 기준)
  time        TEXT NOT NULL,            -- HH:MM
  kind        TEXT NOT NULL,            -- plus(상점) / minus(벌점) / spend(소진)
  source      TEXT NOT NULL,            -- manual / attend / improve / keep
  reason      TEXT NOT NULL,            -- 이유 또는 물건 이름 (글자로 남긴다)
  amount      INTEGER NOT NULL,         -- 부호 포함 (+10, -30, -100)
  teacher     TEXT NOT NULL,            -- 선생님 이름, 자동이면 '자동'
  exempt      INTEGER NOT NULL DEFAULT 0,  -- 하루 한도에서 뺌
  week        TEXT,                     -- 보너스 대상 주 (월요일)
  canceled_at TEXT,
  canceled_by TEXT
);
CREATE INDEX IF NOT EXISTS point_records_student ON point_records(student_id);
CREATE INDEX IF NOT EXISTS point_records_date ON point_records(date);
CREATE TABLE IF NOT EXISTS point_items (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  name   TEXT NOT NULL,
  price  INTEGER NOT NULL,
  sort   INTEGER NOT NULL DEFAULT 0,
  hidden INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS point_presets (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  kind   TEXT NOT NULL,                 -- plus / minus
  name   TEXT NOT NULL,
  amount INTEGER NOT NULL,              -- 양수로 저장, 벌점은 차감
  exempt INTEGER NOT NULL DEFAULT 0,
  sort   INTEGER NOT NULL DEFAULT 0,
  hidden INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS point_teachers (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  name   TEXT NOT NULL,
  sort   INTEGER NOT NULL DEFAULT 0,
  hidden INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  role       TEXT NOT NULL,
  generation INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen  INTEGER NOT NULL
);
`;

function open(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'sbcp.db');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
  if (!row) {
    db.prepare("INSERT INTO meta(key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
    db.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES ('data_version', '1')").run();
  }
  return { db, file };
}

// 여러 문장을 한 번에 성공시키거나 한 번에 취소한다.
// 이미 트랜잭션 안이면 바깥 트랜잭션에 그대로 합친다 (예: 백업 불러오기 안에서 포인트 설정 저장).
const depth = new WeakMap();
function tx(db, fn) {
  const d = depth.get(db) || 0;
  if (d > 0) return fn();
  db.exec('BEGIN IMMEDIATE');
  depth.set(db, 1);
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  } finally {
    depth.set(db, 0);
  }
}

module.exports = { open, tx, SCHEMA_VERSION };
