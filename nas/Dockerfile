# SBCP NAS 서버 — UGREEN NAS(Docker)용
FROM node:24-slim
ENV NODE_ENV=production TZ=Asia/Seoul SBCP_DATA_DIR=/data PORT=8080
RUN apt-get update && apt-get install -y --no-install-recommends tzdata && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json ./
COPY server ./server
COPY public ./public
VOLUME ["/data"]
EXPOSE 8080
CMD ["node", "server/index.js"]
