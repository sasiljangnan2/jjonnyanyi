# 쫀냥이
![쫀냥이](./sdf_cop2y.png)

## Whisper + ngrok 한번에 실행 (Windows)

### 방법 1: 배치 파일 실행
- `start_whisper_ngrok.bat` 더블클릭

### 방법 2: npm 스크립트 실행
- `npm run whisper-ngrok`

### 준비사항
- `python`이 PATH에 있어야 함
- `ngrok`이 PATH에 있어야 함
- 1회 인증: `ngrok config add-authtoken <YOUR_TOKEN>`

### 결과
- 로컬 Whisper: `http://127.0.0.1:8787/transcribe` (기본)
- ngrok 대시보드: `http://127.0.0.1:4040`
- 공개 URL이 열리면 봇의 `WHISPER_API_URL`에 `https://<ngrok-domain>/transcribe` 입력

## 음성 대화

음성 대화는 OpenAI API 키 없이 로컬 Ollama와 Windows TTS를 사용한다.

1. Windows에 Ollama를 설치한다.
2. 터미널에서 `ollama pull qwen3:4b`를 한 번 실행한다.
3. 기존처럼 `start_whisper_ngrok.bat`을 실행한다.
4. Railway의 `WHISPER_API_URL`에 ngrok의 `/transcribe` 주소를 설정한다.
5. 봇을 재시작하고 `/음성입장`을 실행한다.

`쫀냥아`로 시작하는 말을 하면 Ollama가 답변을 만들고 로컬 PC의 Windows
음성 합성으로 읽어 준다. 기존 음성 명령어가 먼저 처리되며, 명령어가 아닌
발화만 대화로 전달된다. 로컬 PC에서는 Ollama, Whisper 서버, ngrok이 모두
실행 중이어야 한다.

## 유튜브 곡 신청

일반 음성 채널에 들어가 `/sr 링크:<유튜브 영상 URL>`을 실행하면 쫀냥이가
입장해 영상의 소리를 재생한다. 여러 곡을 신청하면 순서대로 재생한다.
`/음성퇴장`으로 재생을 멈추고 대기열을 비울 수 있다.

- 봇에 음성 채널 보기, 연결, 말하기 권한이 필요하다.
- Railway는 `railpack.json`으로 `yt-dlp`와 FFmpeg를 설치한다. 로컬에서는
  [yt-dlp 공식 실행 파일](https://github.com/yt-dlp/yt-dlp/releases/latest)을 PATH에 추가하거나
  `YTDLP_PATH`에 실행 파일의 전체 경로를 지정한다.

### Railway에서 Lavalink로 재생하기 (선택)

기본 재생 방식은 `yt-dlp`다. Lavalink를 켜도 `/sr` 명령, 대기열, 웹 관리 화면은 같다.
음성인식을 사용 중이었다면 음악 재생 동안만 음성 연결을 넘기고 대기열이 끝나면 이어서 듣는다.
음악 재생에는 PC와 ngrok이 필요 없지만, 기존 Whisper/Ollama 음성인식 설정은 별개다.

1. 봇과 같은 Railway 프로젝트의 **같은 환경**에 `lavalink`라는 빈 서비스를 추가한다.
   같은 GitHub 저장소를 연결하고 새 서비스의 **Root Directory**를 `/lavalink`로 지정한다.
   해당 디렉터리의 Dockerfile이 Lavalink와 유튜브 플러그인을 구성한다. 공개 도메인은 만들지 않는다.
2. `lavalink` 서비스 Variables에 `LAVALINK_SERVER_PASSWORD`를 추가하고 직접 만든 긴 임의 비밀번호를 넣어 배포한다.
3. 기존 봇 서비스 Variables에 아래 값을 추가한 뒤 봇을 재배포한다. 서비스 이름을 다르게 정했다면 두 참조의 `lavalink`도 바꾼다.

   ```dotenv
   SR_BACKEND=lavalink
   LAVALINK_URL=http://${{lavalink.RAILWAY_PRIVATE_DOMAIN}}:2333
   LAVALINK_PASSWORD=${{lavalink.LAVALINK_SERVER_PASSWORD}}
   ```

4. 음성방에서 `/sr`로 유튜브 링크를 신청하고 듣기, 다음 곡, 관리 화면의 건너뛰기·정지를 확인한다.
   Lavalink에서도 유튜브가 서버 요청을 거절할 수 있다. 연결에 실패하거나 원래 방식으로 돌아가려면
   `SR_BACKEND=ytdlp`로 바꾸고 봇을 재배포한다.

### 내 PC에서 음원만 보내기

쫀냥이와 대기열은 Railway에서 계속 동작한다. PC 실행기가 기존 봇의 HTTPS 주소로 먼저 연결하므로
ngrok이나 PC의 공개 포트, PC에 입력할 디스코드 토큰은 필요 없다.

1. Railway의 기존 `jjonnyanyi` 서비스에 `SR_BACKEND=pc`와 `SR_WORKER_TOKEN`을 추가해 배포한다.
   연결 키는 32자 이상의 무작위 영문자·숫자·`_`·`-`로 만든다. 예를 들어 로컬에서
   `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`로 만들 수 있다.
2. PC의 `.env`에는 `SR_WORKER_URL=https://<봇 서비스의 up.railway.app 주소>`와 Railway와 같은
   `SR_WORKER_TOKEN`을 직접 설정한다. 키는 GitHub나 채팅에 올리지 않는다. yt-dlp가 `PATH`에
   없다면 `YTDLP_PATH`에 실행 파일 경로를 지정한다.
3. PC에서 `npm.cmd run sr-worker`를 실행한다. 연결 안내가 나오면 디코 음성방에서 `/sr`로 곡을
   신청한다. 전송이 끝나거나 오류가 나도 다음 곡을 기다리며, 연결이 끊기면 자동으로 다시 연결한다.
   창을 닫거나 `Ctrl+C`를 누를 때까지 실행된다.
   PC에서 곡의 음원을 임시 파일로 끝까지 받은 다음 재생을 시작한다. 받는 동안 연결이 리셋되면
   준비 시간 안에서 한 번 다시 받고, 전송 종료나 취소 뒤에는 임시 파일을 정리한다.
   실행기 창에는 곡 제목(제목을 가져오지 못하면 영상 링크)과 받기·전송·대기 상태가 표시된다.
   봇은 재생 전에 음원을 미리 받아 두고, 재생 중 전송이 잠시 늦어지면 다시 음원이 쌓일 때까지 기다린다.
4. 테스트 후 Railway의 `SR_BACKEND`를 이전 값으로 돌려 재배포할 수 있다. 실행기가 꺼져 있는 동안
   `pc` 모드의 `/sr`은 실행기 연결이 필요하다고 안내한다. 다른 명령은 그대로 동작한다.

디스코드 `/sr`로 신청한 곡의 제목에 `케인`이 들어 있으면 재생을 시작할 때 신청자에게
기존 `LOSE_ROLE_ID`의 꽝 역할을 5분 준다. 이미 그 역할이 있는 신청자나 웹에서 추가한 곡은 건드리지 않는다.

### 웹 관리

디스코드에서 `/sr웹`을 실행하면 사이트 링크를 받을 수 있다. 방문자는 연결 없이 현재 곡과 대기열을 볼 수 있다.

Railway 서비스에 공개 도메인(`*.up.railway.app`)이 있으면 서버 멤버가 `/sr연결`로 주소와 개인 연결 코드를 받을 수 있다.
사이트에서 ChatGPT로 로그인하고 두 값을 입력하면 음성 채널에서 곡을 추가할 수 있다.
봇이 이미 채널에 있으면 같은 음성 채널에서만 곡 추가·삭제·건너뛰기를 할 수 있다.
서버 관리자는 `/sr관리`로 연결하면 기존처럼 전체 정지도 할 수 있다.

연결 코드는 1시간 안에 한 번만 쓸 수 있으며 공유하지 않는다. 인증한 브라우저의 연결은 봇이 재시작해도 유지되고
사용 중에 자동 갱신된다. 연결이 30일 동안 갱신되지 않았거나 웹에서 연결을 해제하면 코드를 다시 받아야 한다.
서버에서 나가면 조작 권한을 잃고, 관리자 권한이 없어지면 관리자 연결로 곡을 조작할 수 없다.
