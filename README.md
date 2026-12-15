# ZAPLAY VIDEO

학생들이 각자의 관심에 따라 영상을 찾고 재생목록을 만들 수 있도록 시작한 개인 웹 프로젝트입니다. 초기 Firebase Hosting 프로토타입에서 출발해, 개인 Windows PC가 미디어를 준비하고 Google Apps Script와 Cloudflare가 웹 접근을 담당하는 구조로 발전했습니다.

## 구성

| 경로 | 역할 |
| --- | --- |
| `src/` | 검색 화면, 영상·음성 동기화 플레이어, 보관함과 브라우저 기반 추천 |
| `scripts/` | Node.js 미디어 서버, Windows 서버 관리, GAS 번들 생성, PC 발신 연결 |
| `gas/` | Apps Script HTML Service 진입점 및 중계 호출 |
| `relay/` | Cloudflare Worker와 Durable Object에 구현한 PC 중계 |
| `worker/` | 초기 YouTube Data API 검색 Worker |
| `functions/`, `firebase.json` | 초기 Firebase 구성 참고 |
| `tests/` | 검색 페이지네이션과 추천 동작 테스트 |

서버가 호환 트랙을 찾으면 브라우저는 영상·음성을 각각 받아 재생하고 시간 위치를 맞춥니다. MP4 준비 경로는 호환이 필요한 경우에 사용됩니다. Apps Script는 화면과 제어 요청을 맡으며, PC가 연결된 중계가 미디어 구간 요청을 전달합니다.

## Windows에서 로컬 실행

Node.js 22 이상, pnpm, yt-dlp, FFmpeg와 ffprobe가 필요합니다. 아래 명령은 로컬 PC에서 실행합니다.

```powershell
pnpm install --frozen-lockfile
pnpm test
pnpm build
pnpm build:gas
powershell -NoProfile -File .\scripts\manage-server.ps1 -Action start
```

브라우저에서 `http://127.0.0.1:4173/`을 엽니다. 관리 스크립트의 `status`와 `stop` 동작으로 상태 확인과 종료를 할 수 있습니다. 자신이 제작했거나 재생·전달 권한을 가진 자료로 재생을 시험하세요.

## 외부 배포 구성

GAS 빌드는 `gas/Index.html`을 생성합니다. 외부 운영에는 각자의 Google Apps Script 프로젝트, Cloudflare Worker·Durable Object, Windows 미디어 서버가 필요합니다. GAS 스크립트 속성 `GAS_BRIDGE_ORIGIN` 및 `GAS_BRIDGE_SECRET`, Worker secret `RELAY_SECRET`, 로컬 파일 `.runtime/gas-bridge.json`에 해당 환경의 설정을 제공합니다. 초기 Firebase 경로를 별도로 구성한다면 `.firebaserc.example`에서 시작하고, 검색 Worker의 허용 origin과 `VITE_SEARCH_API_URL`을 자신의 배포에 맞춥니다.

## 공개 범위와 개발 기록

이 저장소는 2026년 12월 15일의 복구 코드에서 만든 공개 스냅샷입니다. 배포 환경값, 계정 정보, 운영 기록, 캐시와 영상 파일은 보관하지 않습니다. 연결된 운영 서비스의 가용성은 PC와 네트워크 상태에 따릅니다.

2026년 11월의 운영 구조와 당시 시험 수치는 [서비스 종료 기록](https://github.com/chabin0000/zaplay-video-closure-report-20261101)에서 확인할 수 있습니다.
