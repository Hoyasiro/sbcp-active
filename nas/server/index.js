// 삼복출프 NAS 서버 시작점
//   SBCP_DATA_DIR  데이터 폴더 (기본 /data — Docker에서 NAS 폴더를 연결)
//   PORT           접속 포트 (기본 8080)
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { createAuth } from './auth.js';
import { createApp, APP_VERSION } from './app.js';
import { dailyBackup } from './backup.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(process.env.SBCP_DATA_DIR || '/data');
const port = Number(process.env.PORT || 8080);
const log = (m) => console.log(new Date().toISOString().slice(0, 19).replace('T', ' ') + '  ' + m);

fs.mkdirSync(dataDir, { recursive: true });
const db = openDb(path.join(dataDir, 'sbcp.db'));
const auth = createAuth(db, { log, dataDir, fs });
auth.resetIfRequested();
const app = createApp({ db, auth, dataDir, publicDir: path.join(here, '..', 'public'), log });

const backupDir = path.join(dataDir, 'backups');
dailyBackup(db, backupDir, log);
// 출석 향상·유지 보너스: 월요일에 (꺼져 있었으면 켜진 뒤) 한 번만 준다
const bonus = () => { try { app.points.weeklyBonus(); } catch (e) { log('⚠️ 출석 보너스 계산 실패: ' + e.message); } };
bonus();
setInterval(() => { dailyBackup(db, backupDir, log); bonus(); }, 60 * 60 * 1000);   // 한 시간마다 확인, 하루(주) 한 번만 만든다

const server = http.createServer((req, res) => app.handle(req, res));
server.listen(port, () => {
  log(APP_VERSION + ' 시작 — 포트 ' + port + ', 데이터 ' + dataDir);
  // 학원 와이파이에서 접속할 주소 (Docker 안에서는 컨테이너 주소가 나올 수 있음 → NAS 주소를 쓰세요)
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) log('  접속 주소 예: http://' + a.address + ':' + port);
  }
  auth.announceSetup();
});

function shutdown() {
  log('종료합니다.');
  app.close();
  server.close(() => { try { db.close(); } catch {} process.exit(0); });
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
