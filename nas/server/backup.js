// 매일 자동 백업: DB 파일을 날짜별로 복사해 둔다 (설계서 11절)
// /data/backups/sbcp-YYYY-MM-DD.db  — 최근 KEEP_DAYS개만 남긴다.
import fs from 'node:fs';
import path from 'node:path';
import { today } from './time.js';

const KEEP_DAYS = 30;

export function snapshot(db, file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try { fs.unlinkSync(file); } catch {}
  db.exec("VACUUM INTO '" + file.replace(/'/g, "''") + "'");
}

export function dailyBackup(db, backupDir, log = console.log) {
  const file = path.join(backupDir, 'sbcp-' + today() + '.db');
  if (fs.existsSync(file)) return null;
  try {
    snapshot(db, file);
    const old = fs.readdirSync(backupDir).filter((f) => /^sbcp-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort();
    while (old.length > KEEP_DAYS) fs.unlinkSync(path.join(backupDir, old.shift()));
    log('자동 백업: ' + path.basename(file));
    return file;
  } catch (e) {
    log('⚠️ 자동 백업 실패: ' + e.message);
    return null;
  }
}
