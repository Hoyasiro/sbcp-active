# 삼복출프 NAS 버전 — UGREEN NAS(UGOS Pro)의 Docker 앱에서 실행
# 데이터(DB·자동 백업)는 /data 에 쌓인다. NAS 공유 폴더를 /data 에 연결해 쓴다 (docker-compose.yml 참고).
FROM node:22-alpine

# 시간대: Node에 들어 있는 시간대 자료(ICU)를 쓰므로 tzdata를 따로 설치하지 않는다
ENV NODE_ENV=production \
    TZ=Asia/Seoul \
    PORT=8080 \
    DATA_DIR=/data \
    STATIC_DIR=/app

WORKDIR /app
COPY index.html ./
COPY css ./css
COPY js ./js
COPY server/package.json ./server/
COPY server/src ./server/src

EXPOSE 8080
VOLUME /data
HEALTHCHECK --interval=1m --timeout=5s CMD wget -qO- http://127.0.0.1:8080/api/health || exit 1

# NAS 공유 폴더의 권한 설정과 상관없이 /data 에 쓸 수 있도록 컨테이너 안에서는 기본 사용자로 실행한다
CMD ["node", "--disable-warning=ExperimentalWarning", "server/src/index.js"]
