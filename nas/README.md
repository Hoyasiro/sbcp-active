# SBCP NAS 서버

학원 NAS(Docker)에서 돌아가는 삼복출프 서버입니다. 학원 PC와 선생님 폰이 같은 와이파이에서 브라우저로 접속합니다.

- 설계: `../docs/NAS버전_설계서.md`
- 데이터: 컨테이너의 `/data` (DB, 매일 백업 `backups/`, 첫 설치 코드 `setup-code.txt`)
- 설치 안내는 단계 개발이 끝난 뒤 한 번에 정리합니다.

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
| `SBCP_RESET_PASSWORDS=1` | 비밀번호를 잊었을 때 한 번 켜고 재시작 → 설치 화면으로 |
