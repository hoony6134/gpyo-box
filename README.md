# gpyo-box

전자투표시스템(GIST 학부)의 **투표함 + 공개 게시판** 서비스입니다. 암호화된 표를 받아 해시 체인으로 이어 붙이고, 누구나 내려받아 검증할 수 있는 게시판 기록(`gpyo-board/v1`)을 공개합니다. 개표 위원의 부분 복호화를 받아 증명을 확인한 뒤 합계를 만듭니다. 개별 표는 복호화하지 않습니다.

- 암호 규약과 기록 형식: `gpyo-crypto/PROTOCOL.md`. 암호 계산은 모두 `gpyo-crypto` 의 함수를 씁니다.
- NestJS + Prisma 6 + PostgreSQL, Node 22 (ESM)

운영 주소는 `https://box.gist-house.org/v1` 입니다(`https://gpyo-box.vercel.app/v1` 도 같은 서비스입니다). `BOX_ID` 는 주소가 늘어도 바꾸지 않습니다: 내부 호출의 서명 대상이라 `gpyo-api` 와 값이 어긋나면 등록·마감이 거절됩니다.

## 남기지 않는 것

이 서비스는 발급 서비스(`gpyo-api`)와 다른 사업자·도메인·DB 에 두는 것을 전제로 합니다. 누가 투표권을 받았는지 아는 쪽과 표를 받는 쪽의 기록을 맞춰 볼 수 없게 하려는 것입니다.

- 세션·쿠키·로그인이 없습니다. 공개 경로는 `Authorization` 을 받지 않습니다.
- 접속 IP, User-Agent, 제출 시각을 저장하지 않고 로그에도 쓰지 않습니다. 코드에서 이 값들을 읽지 않으며, Nest 로그와 요청 로그를 끄고(`logger: false`), `trust proxy` 를 켜지 않습니다.
- DB 에 사용자 식별자 컬럼이 없습니다. `BallotEntry` 를 포함한 모든 테이블에 `createdAt`/`updatedAt` 이 없고, 시각 컬럼은 선거의 `opensAt`·`closesAt` 뿐입니다. 시험(`test/e2e.test.ts`)이 실제 DB 의 컬럼 목록으로 이를 확인합니다.
- 서버 오류는 오류의 종류(클래스 이름, Prisma 오류 코드)만 표준 오류에 한 줄 적습니다. 요청 내용은 적지 않습니다. 다른 곳에서 `console` 을 쓰면 lint 가 막습니다.

**한계**: 위는 이 애플리케이션이 하는 일입니다. 호스팅 사업자(Vercel 등)와 DB 사업자가 자기 쪽에서 남기는 접속 기록은 이 코드로 끌 수 없습니다. 게시판의 기록 순서(`index`)는 공개 정보입니다.

## 경로

| 메서드 | 경로 | 설명 |
|---|---|---|
| GET | `/v1/elections/:id` | 선거 정보, 상태, 체인의 머리, 복호화 제출 현황 (`decryptions: { submitted, required }`. 문턱 방식이면 `required` 는 t 이고 위원 수 `trustees` 가 함께 옵니다) |
| POST | `/v1/elections/:id/ballots` | `{ token, signature, ballot }` → `{ receipt, revision, chainHash }` |
| GET | `/v1/elections/:id/receipts/:receipt` | `{ found: false }` 또는 `{ found: true, index, revision, superseded }`. `superseded` 가 `true` 면 같은 투표권으로 그 뒤에 다른 표가 기록되어 이 표는 집계되지 않습니다 |
| GET | `/v1/elections/:id/board` | 게시판 기록 전체 (`BoardJson`). `?from=N` 을 붙이면 N 번째 기록부터 한 쪽만 주고 `page: { from, next, count, chainHash }` 를 덧붙입니다 |
| GET | `/v1/elections/:id/aggregate` | 마감 후 `{ count, chainHash }` |
| POST | `/v1/elections/:id/decryptions` | `{ trustee, shares }` 부분 복호화 제출 |
| PUT | `/internal/elections/:id` | (gpyo-api) 선거 등록·마감 시각 변경 |
| POST | `/internal/elections/:id/seal` | (gpyo-api) 미개표 종결 |
| POST | `/internal/elections/:id/release` | (gpyo-api) 개표 기준 충족을 확인한 뒤 부분 복호화 제출을 엶 |

오류는 `{ "code": "…", "message": "…" }` 입니다.

- 표 제출은 선거 행 잠금(`SELECT … FOR UPDATE`)으로 선거마다 한 줄로 처리해 체인이 갈라지지 않습니다. 서명·증명 검증은 잠금 밖에서 합니다.
- 공개 경로에는 인증이 없으므로 값싼 검사를 무거운 계산보다 먼저 합니다. 표 제출은 투표권 서명 → 표의 길이 → **그 투표권으로 이미 기록된 표가 있는지** → 표의 증명 순서로 봅니다(투표권과 서명은 한 번 쓰이면 게시판에 공개되므로, 이 순서가 아니면 공개된 값을 다시 보내 요청마다 증명 전체를 검증하게 만들 수 있습니다). 이미 기록된 표를 글자까지 같게 다시 보내면 새로 적지 않고 그 기록의 `{ receipt, revision, chainHash }` 를 `200` 으로 다시 줍니다(새로 기록하면 `201`).
- 선거 정보의 키 증명(문턱 방식은 키 생성 의식 전체)은 등록할 때와 인스턴스가 그 설정을 처음 읽을 때만 검증하고, 그 뒤에는 저장된 값이 글자까지 같으면 기억해 둔 결과를 씁니다.
- `/internal/…` 은 `X-Gpyo-Signature`(Ed25519, 16진)로 인증합니다. 요청에는 보낸 시각 `X-Gpyo-Timestamp`(유닉스 시각, 밀리초)와 그 선거에 대한 순번 `X-Gpyo-Seq`(양의 정수)를 함께 싣고, 서명 대상은 `gpyo-internal/v2\n<BOX_ID>\n<메서드> <경로>\n<보낸 시각>\n<순번>\n<본문 그대로>` 입니다. 쿼리 문자열은 받지 않습니다.
  - 시각이 투표함의 시계와 5분 넘게 다르면 `401 REQUEST_EXPIRED`, 순번이 그 선거에서 앞서 받은 값보다 크지 않으면 `409 STALE_SEQUENCE` 입니다(응답 헤더 `X-Gpyo-Seq` 가 마지막으로 받은 순번). 그래서 가로챈 요청을 다시 보내 일정을 되돌리거나, 같은 키를 믿는 다른 투표함에 보낼 수 없습니다. 거절된 요청도 순번은 쓴 것으로 칩니다.
  - 보내는 쪽은 선거마다 순번을 늘려 가며(예: `max(지금 시각, 앞선 순번 + 1)`) 요청마다 새로 서명합니다. 재시도도 새 시각·순번으로 합니다.
  - 시각·순번이 없는 예전 형식(`<메서드> <경로>\n<본문 그대로>`)은 옮겨 가는 동안에만 `INTERNAL_SIG_LEGACY=1` 로 받고, 새 형식의 요청을 한 번이라도 받은 선거에는 그때도 받지 않습니다.
- 순위 선택 문항(`type: "ranked"`)은 순위 조합마다 한 칸을 씁니다. 표의 증명과 복호화 조각은 조합 수(후보 k명, 2순위까지면 k²칸, 기권 허용이면 +1)만큼 받습니다. 탈락·이양 계산은 여기서 하지 않고, 조합별 표 수(`tally.counts`)에서 누구나 다시 계산합니다.
- **표 고쳐 내기(재투표)는 받지 않습니다.** 지금 규약에서 고쳐 낼 자격은 `token` 과 `signature` 뿐인데, 둘 다 게시판에 공개됩니다. 그래서 재투표를 켠 선거에서는 게시판을 읽은 누구나 남의 표를 덮어쓸 수 있습니다. `allowRevote: true` 인 선거는 등록할 때 `400 REVOTE_UNSUPPORTED` 로 거부하고, 예전에 그렇게 등록된 선거는 투표권마다 첫 표만 받습니다(`409 REVOTE_DISABLED`). 마감 시각 변경은 그대로 됩니다. 투표권을 유권자의 서명 키에 묶는 규약이 들어올 때까지의 조치이고, 시험·개발에서만 `GPYO_BOX_UNSAFE_ALLOW_REVOTE=1` 로 켤 수 있습니다.
- 재투표를 받는 경우에도 한 투표권으로 낼 수 있는 표는 `MAX_REVISIONS` 장(기본 5, 처음 낸 표 포함)까지입니다. 넘으면 `409 REVISION_LIMIT` 이고 마지막으로 받은 표가 집계됩니다. 이미 기록된 표를 그대로 다시 보내면 새로 적지 않고 그 기록의 접수 내용을 `200` 으로 다시 알려 줍니다. 상한이 없으면 투표권 하나로 게시판을(그리고 모든 검증자와 개표 위원의 일을) 끝없이 늘릴 수 있습니다.
- 선거를 등록하거나 선거 정보를 바꿀 때 발급 공개키(`issuerKey`)가 쓸 만한 RSA 키인지 봅니다: `n` 은 2048~8192비트의 홀수(앞자리 0 없는 소문자 16진), `e` 는 `10001`(65537). 아니면 `400 BAD_ELECTION` 입니다. `e` 가 1 이거나 `n` 이 짧으면 비밀키 없이도 투표권을 만들 수 있는데, 그런 게시판도 검증은 통과하기 때문입니다. 이미 저장된 선거는 그대로 읽힙니다.
- 표 한 장은 20만 자까지 받습니다. 표의 길이는 칸 수로 정해지므로(칸마다 410자) 이 상한을 넘게 되는 선거는 등록할 때 `BAD_ELECTION` 으로 거부합니다(모든 문항의 칸을 합쳐 약 480칸).
- 게시판 전체는 표가 많으면 서버리스 함수의 응답 상한(4.5 MB)을 넘습니다. 그래서 `?from=` 으로 나눠 받는 길을 두었고, 한 쪽은 약 3 MB 입니다(`BOARD_PAGE_CHARS`). `page.next` 가 `null` 이 될 때까지 이어 받아 `entries` 를 붙이면 전체와 같습니다.
- 복호화 제출은 증명이 곧 인증입니다. 위원의 공개키와 게시판의 합친 암호문으로 검증하며, 전원이 내면 결과를 만들어 게시판에 넣습니다. 상태·보류·위원 번호·조각의 모양·이미 낸 위원인지를 먼저 보고, 합친 암호문은 마감된 게시판의 머리마다 한 번만 계산해 인스턴스가 기억합니다. 필요한 수의 조각이 저장됐는데 결과를 만들던 요청이 도중에 끊겼다면(실행 시간 제한, 인스턴스 종료), 이미 낸 위원이 같은 제출을 다시 보낼 때 저장된 조각으로 결과를 만듭니다.
- **문턱 방식(t-of-n, 실험 기능)**: 선거 정보에 `trustees` 대신 `keygen`(끝난 키 생성 의식의 기록, PROTOCOL.md 9절)이 있으면 문턱 방식입니다. 등록할 때 의식의 서명과 증명을 모두 확인하고, 끝나지 않은 기록, 불만이 붙은 기록, t 가 1 인 기록, `trustees` 와 함께 온 기록은 `BAD_ELECTION` 으로 거부합니다. 체인의 시작값은 `genesisOf(election)` 이라 의식의 기록에 묶입니다. 조각은 아무 위원에게서나 받고(그 위원의 검증 키로 확인), 서로 다른 위원 t명의 조각이 모이면 바로 결과를 만듭니다. 결과의 `tally.trustees` 에 조각을 낸 위원 번호가 오름차순으로 들어가고, 동시에 들어와 t개보다 많이 실린 조각도 모두 검증합니다. 개표한 뒤에 오는 조각은 `ALREADY_TALLIED` 입니다. 키 생성 의식 자체는 여기서 치르지 않습니다(gpyo-api 가 초안 단계에서 받아 확정할 때 넘겨줍니다). 전원 방식의 선거는 저장된 모양도, 응답도, 체인의 시작값도 예전과 같습니다.

## 환경 변수

| 이름 | 설명 |
|---|---|
| `BOX_DATABASE_URL` | PostgreSQL 주소. gpyo-api 와 다른 DB |
| `API_VERIFY_KEY` | gpyo-api 의 Ed25519 공개키 (16진 64자). 없으면 내부 경로는 503 |
| `BOX_ID` | 이 투표함의 식별자. 내부 호출의 서명 대상에 들어가며 gpyo-api 에도 같은 값을 넣습니다. 투표함의 공개 주소(예: `https://box.example.org`)를 권합니다. 영문·숫자와 `._~:/-` 로 200자까지. 없으면 내부 경로는 503 |
| `INTERNAL_MAX_SKEW_MS` | 내부 호출의 보낸 시각과 투표함 시계의 차이로 허용하는 값(밀리초). 기본 300000 |
| `INTERNAL_SIG_LEGACY` | `1` 이면 시각·순번이 없는 예전 서명 형식도 받습니다. gpyo-api 를 올리는 동안에만 쓰고 지웁니다 |
| `WEB_ORIGIN` | CORS 로 허용할 gpyo-web 의 출처. 여러 개면 쉼표로 구분합니다. 없으면 어떤 출처도 허용하지 않습니다 |
| `PORT` | 로컬 실행 포트 (기본 3002) |
| `MAX_REVISIONS` | 재투표를 받을 때 한 투표권으로 낼 수 있는 표의 수(2~16). 기본 5 |
| `GPYO_BOX_UNSAFE_ALLOW_REVOTE` | `1` 이면 재투표를 켠 선거를 받습니다. **운영에서는 쓰지 않습니다**(위 "경로"의 설명) |

## 실행

`gpyo-crypto` 는 커밋을 고정한 깃 의존성으로 받습니다.

```bash
npm ci
cp .env.example .env          # 값 채우기
npx prisma migrate deploy     # 스키마 적용 (BOX_DATABASE_URL 필요)
npm run build
node --env-file=.env dist/main.js
```

## 시험

PostgreSQL 이 필요합니다. 시험은 `gpyo-crypto` 를 클라이언트로 써서 선거 전체를 HTTP 로 돌립니다: 서명된 등록 → 은닉 서명 투표권으로 표 제출 → 중복·잘못된 증명·잘못된 서명·시간 밖 제출 거부 → 동시 제출 → 재투표 → 부분 복호화 → 결과. 끝으로 받은 게시판을 `verifyBoard` 와 독립 검증기 `../gpyo-verify/verify.py` 로 검증합니다 (검증기 위치는 `GPYO_VERIFY` 로 바꿀 수 있고, 없으면 그 단계만 건너뜁니다).

```bash
export BOX_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/gpyo_box_test
npm test            # 스키마를 이 DB 에 맞춘 뒤(prisma db push) 실행합니다. 시험 전용 DB 를 쓰세요.
npm run lint
npm run typecheck
```

## 배포 (Vercel)

`api/index.ts` 가 서버리스 진입점이고 `vercel.json` 이 모든 경로를 그 함수로 보냅니다. **Vercel 에 실제로 올려 시험하지는 않았습니다.** 올리기 전에 확인할 것:

- `gpyo-crypto` 의존성을 `file:` 에서 바꾸기
- 내부 경로의 서명 검증은 본문 원문이 필요합니다. Vercel 이 본문을 먼저 읽지 않도록 `NODEJS_HELPERS=0` 을 넣어 두었는데, 실제로 그렇게 동작하는지
- 복호화 제출은 게시판 전체를 다시 검증하므로 표가 많으면 오래 걸립니다(표 한 장에 수십 ms). 함수 실행 시간 제한을 넘지 않는지
- 호스팅·DB 사업자의 접속 기록 보존 설정

## 라이선스

AGPL-3.0-only
