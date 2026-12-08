# SBCP NAS 서버

학원 NAS(Docker)에서 돌아가는 삼복출프 서버입니다. 학원 PC와 선생님 폰이 같은 와이파이에서 브라우저로 접속합니다.

- 설계: `../docs/NAS버전_설계서.md`
- 데이터: 컨테이너의 `/data` (DB, 매일 백업 `backups/`, 첫 설치 코드 `setup-code.txt`)
- 설치 안내: `../docs/NAS설치_설명서.md`

## 개발용 실행

```bash
SBCP_DATA_DIR=./data-dev PORT=8080 npm run dev
```

## 테스트

```bash
npm test
```

## 환경 변수

| 이름 | 뜻 |
|---|---|
| `SBCP_DATA_DIR` | 데이터 폴더 (기본 `/data`) |
| `PORT` | 포트 (기본 8080) |
| `SBCP_SETUP_CODE` | 첫 설치 코드를 직접 정할 때 |
| `SBCP_RESET_PASSWORDS=1` | 비밀번호를 잊었을 때 한 번 켜고 재시작 → 설치 화면으로 (끄는 것을 잊으면 재시작마다 지워짐) |

비밀번호 초기화는 **데이터 폴더에 `RESET_PASSWORDS` 빈 파일을 두고 재시작**하는 방법을 권합니다. 한 번만 처리하고 파일 이름을 `RESET_PASSWORDS.done-…`으로 바꿉니다.

원장님 설치 순서: [`../docs/NAS설치_설명서.md`](../docs/NAS설치_설명서.md)

## 바깥 연결

- **Claude API** (`api.anthropic.com`, HTTPS): 지난주 리포트·리포트 생성. NAS가 인터넷에 나갈 수 있어야 합니다. API 키는 원장님 설정 화면에서 넣고 NAS 데이터(`sbcp.db`)에만 저장됩니다. 화면·JSON 백업 파일에는 들어가지 않습니다.
- **문자 발송 앱** (원장님 폰, 학원 와이파이 안): 등·하원 문자.
