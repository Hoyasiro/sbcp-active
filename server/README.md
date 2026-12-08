# 삼복출프 NAS 서버 (개발자용)

설계: [`docs/NAS버전_설계서.md`](../docs/NAS버전_설계서.md) · 인수인계: [`docs/인수인계서_NAS전환.md`](../docs/인수인계서_NAS전환.md)

## 구조

```
server/
├── src/
│   ├── index.js    시작점 (PORT, DATA_DIR, STATIC_DIR, TZ)
│   ├── app.js      HTTP 처리: 화면 파일 + /api/*
│   ├── db.js       SQLite(node:sqlite) 열기·스키마
│   ├── store.js    출결 데이터 읽기·쓰기 (화면의 DB 모양 그대로)
│   ├── auth.js     비밀번호 2종(scrypt 해시), 접속 유지, 틀린 횟수 제한
│   ├── points.js   포인트 (설계서 9절): 기록·잔액·한도·매점·취소·자동 상점·주간 보너스
│   ├── sms.js      자동 문자 (설계서 5절): 12초 확정, 대기열, 원장님 폰 앱으로 발송, 폰 찾기, 전달 확인
│   └── backup.js   하루 한 번 자동 백업, 30일 보관
└── test/
    ├── api.test.js    API 시험 (npm test)
    ├── points.test.js 포인트 규칙 시험 (npm test)
    ├── sms.test.js    자동 문자 시험, 흉내 낸 발송 앱 사용 (npm test)
    └── ui.e2e.js   브라우저 화면 시험 (Playwright 필요, 직접 실행)
```

- **외부 라이브러리 없음.** Node 22.13 이상의 기본 모듈만 쓴다 (`node:sqlite`, `node:http`, `node:crypto`).
- **화면은 기존 `index.html`·`css`·`js`를 그대로 쓴다.** 서버가 `index.html`을 내줄 때 `js/nas.js`와 `js/nas-points.js`(포인트 화면)를 끼워 넣고, `js/main.js`는 `window.NAS`가 있을 때만 서버를 거친다. 그래서 학원 PC 설치판(`tools/build.py`)은 바뀌지 않는다.
- 통계(연속 출석 등)는 저장하지 않고 화면이 출결 원본에서 계산한다.

## 실행

```bash
cd server
npm start                                   # http://localhost:8080, 데이터는 ../data-dev/
npm test                                    # API 시험
node --disable-warning=ExperimentalWarning test/ui.e2e.js   # 화면 시험 (NAS 버전 + 설치판)
```

Docker (저장소 맨 위에서):

```bash
docker compose up -d --build                # http://NAS주소:8080, 데이터는 ./data/
```

## API 요약

| 요청 | 권한 | 하는 일 |
|---|---|---|
| `GET /api/status` | 누구나 | 처음 설정 필요 여부, 지금 권한, 데스크 여부, 서버 날짜 |
| `POST /api/setup` | 처음 한 번 | 비밀번호 2개 정하기 (정한 기기는 원장님으로 들어감) |
| `POST /api/login` · `/api/logout` | 누구나 | `{role:'teacher'|'owner', password}` |
| `GET /api/state` · `/api/version` | 누구나 | 전체 데이터 / 바뀔 때마다 오르는 번호 (기기들이 4초마다 확인) |
| `POST /api/attend` | 누구나 | 번호로 등·하원. 시각은 NAS 시계. 10초 동안 쓸 수 있는 취소 토큰을 준다 |
| `POST /api/attend/undo` | 토큰 | 학생 본인 취소 |
| `POST /api/attend/delete` | 선생님 | 기록 지우기(✕). 지난 날짜는 원장님 |
| `PUT /api/collections/:name` | 원장님* | `students`, `holidays`, `settings` 통째 저장. *`weekly`, `lucky`는 데스크가 비밀번호 없이 저장 (AI 서버 이전 때 막을 것) |
| `POST /api/import` · `GET /api/backup` | 원장님 | 기존 JSON 백업 불러오기(직전 상태 자동 보관) / 내보내기 |
| `POST /api/password` · `/api/desk` | 원장님 | 비밀번호 변경(그 역할 접속 모두 해제) / 이 기기를 출결 데스크로 지정 |
| `GET /api/backups` | 원장님 | 자동 백업 목록 |
| `GET /api/points` | 선생님 | 학생별 잔액·누적 상점, 설정(이유 버튼·매점·선생님 이름·자동 상점·한도) |
| `GET /api/points/records?student=&limit=` | 선생님 | 기록 (최근순) |
| `POST /api/points/give` | 선생님 | `{studentIds, presetId}` 또는 `{studentIds, kind, reason, amount}` + `teacher`. 하루 한도 검사 |
| `POST /api/points/redeem` | 선생님 | `{studentId, itemId, teacher}`. 잔액 부족이면 거절 |
| `POST /api/points/cancel` | 선생님 | `{id, teacher}`. 지난 날짜면 401 `need:'owner'` → 화면이 원장님 비밀번호를 받아 다시 보냄 |
| `PUT /api/points/config` | 원장님 | 포인트 설정 저장 (항목 번호 유지) |
| `GET /api/sms` | 원장님 | 문자 설정(비밀번호 제외)·대기·실패·최근 30건(번호 가림) |
| `PUT /api/sms/config` | 원장님 | `{enabled, address, port, username, password}`. 비밀번호를 비우면 기존 값 유지 |
| `POST /api/sms/check` · `/discover` · `/test` · `/retry` | 원장님 | 연결 확인 / 와이파이에서 폰 찾기 / 시험 발송 `{phone}` / 실패 다시 보내기 |

**자동 문자 발송기 (원장님 폰의 SMS Gateway for Android, 로컬 서버 모드)**
- `POST http://폰:8080/messages` 기본 인증, `{textMessage:{text}, phoneNumbers:['+8210…'], withDeliveryReport:true}` → 202 `{id}`. 404면 옛 주소 `/message`로 다시 보냄.
- `GET /messages/{id}` → `state`: Pending / Processed / Sent / Delivered / Failed. `GET /health`(인증 없음) → `{status, version}`.
- 명세: 앱 저장소의 `app/src/main/assets/api/swagger.json`. 웹훅은 정식판이 https만 허용해 쓰지 않는다.
- 서버는 2초마다 `smsTick()`: 확정(12초 지난 hold → pending, 이때 본문 생성) → 발송 → 1분마다 전달 상태 확인.

**포인트 자동 상점**
- 등원(`POST /api/attend`)이 확정되면 출석 상점(하루 1회). 응답의 `points`에 현재 잔액과 오늘 자동 상점이 들어 있어 등원 화면에 보여 준다. 등원을 취소·삭제하면 출석 상점도 취소.
- 출석 향상·유지 보너스: 등원할 때와 매시간 `runWeeklyBonus`가 지난주를 아직 계산하지 않았으면 계산한다 (주별로 한 번, `kv.bonus_weeks`).
- 학생(비밀번호 없음)은 `/api/state`에서 포인트를 받지 않는다. 선생님 이상이면 `state.points`가 붙는다.

- 상태를 바꾸는 요청은 머리글 `X-SBCP: 1`이 있어야 받는다 (다른 사이트에서 몰래 보내는 요청 차단).
- 접속 쿠키: `sbcp_t`(선생님), `sbcp_o`(원장님), `sbcp_desk`(데스크 지정). 원장님과 데스크의 선생님은 5분 동안 요청이 없으면 풀리고, 폰의 선생님은 180일.
- 비밀번호를 5번 틀리면 그 접속 주소는 1분 동안 막힌다.
- 비밀번호 초기화: `DATA_DIR`에 `RESET_PASSWORDS` 파일을 두고 다시 시작하면 비밀번호·접속만 지우고 처음 설정으로 돌아간다 (파일은 `RESET_PASSWORDS.done-시각`으로 이름이 바뀜).
- 원장님 설치 순서는 [`docs/NAS설치_설명서.md`](../docs/NAS설치_설명서.md).
