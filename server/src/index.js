'use strict';
// 서버 시작점
//   PORT        접속 포트 (기본 8080)
//   DATA_DIR    DB와 백업이 쌓이는 폴더 (Docker에서는 /data, NAS 공유 폴더에 연결)
//   STATIC_DIR  화면 파일(index.html, css, js) 폴더 (기본: 저장소 맨 위)
//   TZ          시간대 (기본 Asia/Seoul) — 등·하원 시각과 날짜가 이 기준이다

process.env.TZ = process.env.TZ || 'Asia/Seoul';

const http = require('node:http');
const path = require('node:path');
const { createApp, SERVER_VERSION } = require('./app');

const port = Number(process.env.PORT || 8080);
const dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', '..', 'data-dev'));
const staticDir = path.resolve(process.env.STATIC_DIR || path.join(__dirname, '..', '..'));

const app = createApp({ dataDir, staticDir });
app.dailyBackup();
setInterval(app.dailyBackup, 60 * 60 * 1000).unref();
setInterval(app.smsTick, 2000).unref();   // 문자 대기열: 확정·발송·전달 확인

const server = http.createServer(app.handler);
server.listen(port, () => {
  console.log(`삼복출프 ${SERVER_VERSION} 서버 시작: http://0.0.0.0:${port}  (데이터: ${dataDir})`);
});

function stop() {
  server.close(() => { app.close(); process.exit(0); });
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
