# FileKong

서버 A, 서버 B, 내 컴퓨터 사이에서 SFTP로 파일을 옮기는 데스크톱 앱. macOS(Apple Silicon)에서 확인했다.

A → B 전송은 이 컴퓨터의 메모리를 거쳐 바로 흘려보낸다. 디스크에 임시로 저장하지 않으며, A와 B가 서로 접속할 수 없어도 된다. 대신 속도는 이 컴퓨터의 네트워크 속도를 넘지 못한다.

## 기능

- 양쪽 패널에서 내 컴퓨터나 등록한 서버를 골라 끌어다 놓기로 전송
- 여러 파일 동시 전송, 큰 파일은 나눠서 여러 연결로 전송
- 일시정지, 이어받기, 앱을 껐다 켜도 남는 전송 목록
- 이름이 겹칠 때 크기·날짜를 비교해 덮어쓰기, 건너뛰기, 둘 다 보관
- SHA-256 내용 검증
- 비밀번호, SSH 키, SSH 에이전트, 일회용 코드(OTP) 로그인
- 다른 서버를 거쳐 접속(경유 서버, 여러 단계 가능)

비밀번호는 원할 때만 운영체제의 암호화 저장소를 이용해 저장하고, 서버 지문이 바뀌면 접속하기 전에 알린다.

## 설치

직접 빌드한다. Node.js가 필요하다.

```
scripts/run.sh dist
```

`dist/`에 생긴 dmg를 열어 앱을 응용 프로그램 폴더로 옮긴다. Apple 인증서로 서명하지 않으므로, 다른 Mac에 복사해 실행하면 보안 경고가 뜰 수 있다.

## 명령

```
scripts/run.sh start   # 개발 실행
scripts/run.sh test    # 이 컴퓨터에 SSH 서버 두 대를 띄워 전송 테스트
scripts/run.sh dist    # dist/ 에 설치 파일 생성
```

동기화 폴더에 `node_modules`가 쌓이지 않도록 설치와 빌드는 `~/Library/Caches/filekong-build`에서 한다.

점검용 스크립트 (`~/Library/Caches/filekong-build`에서 `node`로 실행):

- `scripts/bench.js` 동시 전송 수에 따른 속도 비교
- `scripts/ui-check.js`, `scripts/conflict-check.js`, `scripts/resume-check.js`, `scripts/login-check.js` 앱을 띄워 직접 눌러 보는 점검 (`playwright-core` 필요. 한 번에 하나씩 실행한다)

## 구조

- `src/transfer.js` 전송 대기열: 목록 만들기, 겹침 질문, 큰 파일 나누기
- `src/pool.js`, `src/worker.js` 전송 스레드. 스레드마다 서버 연결을 따로 가진다
- `src/copy.js` 파일 복사와 체크섬 확인
- `src/journal.js` 전송 목록과 진행 기록 저장 (앱 데이터 폴더의 `transfers/`)
- `src/sftp-fs.js`, `src/local-fs.js` 같은 인터페이스를 가진 서버 / 내 컴퓨터
- `src/connections.js` 연결 공유와 재접속, 경유 서버, 일회용 코드 질문
- `src/store.js` 서버 목록, 암호화한 비밀번호, 서버 지문
- `src/main.js`, `src/preload.js`, `src/ui/` 앱 창과 화면
