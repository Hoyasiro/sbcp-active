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

// 여러 문장을 한 번에 성공시키거나 한 번에 취소한다
function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

module.exports = { open, tx, SCHEMA_VERSION };
