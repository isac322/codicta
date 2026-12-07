# 리뷰 대조 뷰어

사람이 리뷰한 PR에서 지적한 도메인 로직 누수를 DAG(`rules/domain-logic-leakage.yaml`)가 얼마나 찾는지 보는 읽기 전용 뷰어입니다. 결과 항목이 generic `report` 계약을 따르는 다른 규칙(예: `rules/bounded-fan-out.yaml`, `rules/prisma-error-handling.yaml`)의 실행도 같은 화면에서 봅니다.

## 실행

```sh
bun run review:viewer -- --artifacts /path/to/artifacts
# 또는
bun scripts/review-viewer/server.ts --artifacts /path/to/artifacts [--host 127.0.0.1] [--port 8088]
```

- 의존성과 외부 네트워크 호출이 없습니다. GET/HEAD만 받습니다.
- 서버가 읽는 파일은 `index.json`, 거기에 적힌 `resultFile`, 그리고 `index.json`의 `rule.path`와 실행별 `ruleFile.path`(저장소 루트 기준) 규칙 파일뿐입니다. 요청 경로는 파일 경로로 쓰지 않습니다.
- 규칙 파일을 읽거나 파싱하지 못하면 시작은 하되 `/api/dag`의 `problems`에 이유를 싣습니다. 파일 SHA-256이 기록된 `sha256`과 다르면 `ruleMismatch: true` 경고와 함께 DAG를 그대로 보여 줍니다.
- `index.json` 또는 연결된 결과 파일의 스키마가 틀리면 문제 목록을 출력하고 시작하지 않습니다.

## `index.json` 계약

```ts
interface Index {
  generatedAt: string;
  rule: { id: string; path: string; sha256: string };
  reviewer: string;
  runs: RunEntry[];
}
interface RunEntry {
  id: string;                 // "pr1234" ([A-Za-z0-9_-])
  pr: number; title: string; url: string; author: string;
  base: string; head: string; // head = 리뷰한 커밋
  resultFile: string | null;  // 같은 디렉터리의 파일명
  resultSha256: string | null;
  status: "completed" | "aborted" | "failed";
  error: string | null;
  cost: { jevCalls: number; inputTokens: number; outputTokens: number; usd: number } | null;
  reviewComments: ReviewComment[];
  recordNotes?: Record<string, string> | null; // recordKey → 사람이 확인한 한 줄 메모 (선택)
  ruleId?: string | null;     // 이 실행의 규칙 id (선택, ruleFile과 함께). 없으면 최상위 rule
  ruleFile?: { path: string; sha256: string } | null; // 저장소 루트 기준 규칙 YAML과 그 SHA-256
}
interface ReviewComment {
  id: string; url: string; body: string; createdAt: string;
  path: string | null; line: number | null; startLine: number | null; // head 기준 줄
  outcome: "finding" | "uncertain" | "clean" | "not_judged" | "not_covered";
  recordKeys: string[];       // 결과 레코드 id (예: "records.joined#38")
  note: string | null;       // 사람이 확인한 한 줄 메모
}
```

- `null` 가능 필드도 키는 있어야 합니다. `recordNotes`·`ruleId`·`ruleFile`만 예외로 생략할 수 있습니다(생략 = 메모 없음 / 최상위 rule).
- `ruleId`와 `ruleFile`은 함께 있거나 함께 없어야 합니다. 같은 `ruleId`(최상위 `rule.id` 포함)가 서로 다른 `path`/`sha256`을 가리키면 시작하지 않습니다.
- `resultFile`은 파일 전체 SHA-256이 `resultSha256`과 같을 때만 연결합니다. 다르면 그 PR을 "결과 파일 불일치"로 표시합니다.
- 결과 파일은 `examples/run-domain.ts`의 RunResult 형식입니다. 두 가지 모양을 받습니다.
  - 도메인 누수 결과: `outputs.review.records/findings/uncertain/unjudged/domainScope/excluded/unclassified`(joined 레코드 `value.left/right`).
  - generic 결과: 아래 `report` 계약. review 포트 항목에 `value.report` 객체가 하나라도 있거나, 항목이 없더라도 `records/findings/uncertain/excluded/clean` 다섯 포트가 모두 배열이면 generic으로 읽습니다.
- `recordKeys`나 `recordNotes`에 적힌 키가 결과에 없거나 `recordNotes` 값이 빈 문자열이면 시작하지 않습니다.
- 파일 단위 코멘트(`line: 1`, `startLine: null`)는 위치를 "파일 전체"로 보여 주고 1번 줄을 강조하지 않습니다.

## generic `report` 계약

규칙의 `output` 노드 `review`는 items 포트 `records`(판정한 모든 위치), `findings`, `uncertain`, `excluded`, `clean`을 내보냅니다. 다섯 포트는 모두 있어야 하고(빈 배열 가능), 모든 항목의 `value`에 `report`가 있어야 합니다. 나머지 `value` 필드는 자유이며 카드 확장의 "레코드 value 원본"에 그대로 보입니다.

```ts
interface Item { id: string; value: { report: Report; [k: string]: unknown }; meta?: { roots?: string[]; parents?: string[] } }
interface Report {
  ruleId: string;
  bucket: "finding" | "uncertain" | "clean" | "excluded";
  file: string; lineStart: number; lineEnd: number; // head 기준
  subject: string;            // 메서드 fullName
  siteCode: string;           // fan-out 호출 / catch 절 코드(≤1200자)
  clause: string | null;      // 'A', 'B1'..'B5' 등
  reasons: string[];          // 사실·답에서 결정적으로 만든 문장
  evidence: { label: string; text: string }[];
  answers: { [question: string]: { choice: string; probabilities: Record<string, number>; [k: string]: unknown } } | null; // Jev 답 원본
  headLink: { file: string; line: number } | null;
}
```

- 버킷은 `report.bucket`이 정합니다. `findings/uncertain/excluded/clean` 포트 항목은 `report.bucket`이 포트와 일치해야 하고(`findings` ↔ `finding`), 같은 `id`가 `records`에도 있어야 합니다. `records`의 중복 `id`, 서로 다른 버킷 포트에 걸친 같은 `id`, 필수 필드 누락·타입 오류는 모두 시작 실패입니다.
- `answers`는 질문별 `choice`(string)와 `probabilities`(숫자 맵)만 검증하고 다른 키는 그대로 둡니다. 화면은 확률을 반올림해 보여 줄 뿐 바꾸지 않습니다.
- `reviewComments[].recordKeys`와 `recordNotes` 키는 generic 항목 `id`를 가리킵니다.

## 실행 추가하기

1. 러너로 결과를 만듭니다(`CODICTA_RULE=rules/<rule>.yaml CODICTA_OUTPUT=<artifacts>/<pr>-result.json bun examples/run-domain.ts`).
2. 결과 파일을 아티팩트 디렉터리(`index.json`과 같은 곳)에 두고 `shasum -a 256`으로 `resultSha256`을 구합니다.
3. `index.json`의 `runs`에 항목을 추가합니다. 최상위 `rule`과 다른 규칙이면 `ruleId`와 `ruleFile: { path: "rules/<rule>.yaml", sha256: <규칙 파일 SHA-256> }`을 함께 적습니다. 같은 규칙의 실행끼리는 같은 `ruleFile`을 적어야 합니다.
4. 뷰어를 다시 시작합니다(시작할 때 한 번 검증·적재합니다).

## 화면

0. 상단 탭 **리뷰 대조 | 규칙 DAG**로 두 화면을 오갑니다.
1. **홈 `#/`**: 요약 한 문장(도메인 실행이 있을 때)과 규칙별로 묶은 PR 표(리뷰 지적 수, 결과 분포, DAG만 찾은 finding 수, Jev 비용). 규칙 머리글의 `규칙 DAG ->`는 그 규칙의 DAG 화면으로 갑니다. generic 실행의 결과 칸은 버킷 개수(finding · 검토 필요 · 정상 · 대상 아님)입니다. 행을 누르면 PR 화면으로 갑니다.
2. **PR `#/pr/<runId>`**
   - A. 리뷰 지적: 결과 배지, `파일:줄`, 코멘트 요약, DAG 판정 한 줄, `확인 메모:`(comment `note`).
   - B. DAG가 추가로 찾은 finding (리뷰에 없던 위치): 어떤 코멘트에도 연결되지 않은 finding. 카드에 "리뷰 코멘트 없음"으로 표시합니다.
   - C. 검토 필요 (증거 불완전·모델 모름)(접힘): 코멘트에 연결되지 않은 `uncertain` 목록.
   - D. 정상·분석 제외(접힘): 정상 · 분석 제외 목록. 판정 없이 `unclassified`에만 있는 함수는 "계층 미분류(판정 없음)"으로 여기에 들어가며 펼칠 수 없습니다. 판정된 함수가 `unclassified`에도 있으면 따로 행을 만들지 않고 판정 줄에 "계층 미분류"를 붙입니다. `review.excluded` 항목은 `value.excludedReason`(예: application 계층은 use case 오케스트레이션·도메인 로직 보유가 정상이라 판정 제외)을 `대상 아님: <사유>`로 보여 주고, 사유가 없으면 계층으로 적습니다(application이면 같은 뜻의 고정 문구).
   - `확인 메모:`(comment `note` 또는 `recordNotes`)는 3줄까지 보이고, 넘치면 `… 더보기`/`접기`로 펼치고 접습니다.
   - 모든 레코드 위치(`파일:줄`)는 **분석 커밋(`head`)에 고정된 GitHub blob 링크**(`https://github.com/<owner>/<repo>/blob/<head>/<path>#L<start>-L<end>`, owner/repo는 `url`에서 추출)입니다. 리뷰 이후 PR 커밋에서 코드가 옮겨지거나 지워져도 분석 당시 코드를 볼 수 있습니다. A 카드에는 원래 리뷰 코멘트로 가는 `리뷰 코멘트 ↗` 링크를 따로 둡니다. A 카드의 `다른 연결 레코드`는 이름이 그 레코드 상세(`#/pr/<runId>/<recordKey>`)로 가는 링크이고, 소스 blob 링크도 함께 있습니다.
   - **generic 실행 PR `#/pr/<runId>`**: PR 머리글(규칙 id 포함), 버킷 개수, 버킷별 섹션 finding · 검토 필요(펼침) · 정상 · 대상 아님(접힘). 카드는 버킷 배지, `clause`, `파일:줄`(분석 커밋 고정 blob 링크, `headLink`가 있으면 그 줄), `subject`, `siteCode` 코드 블록, 근거 문장(`reasons`), 증거(`label: text`), Jev 답 확률, 확인 메모를 보입니다. 카드를 누르면 `#/pr/<runId>/<key>`로 확장되어 연결 코멘트, `meta.roots/parents`, `value` 원본 JSON 트리, raw 다운로드, `DAG에서 경로 보기 →`를 보여 줍니다.
3. **카드 확장 `#/pr/<runId>/<recordKey>`**: 코드(변경 hunk와 코멘트 줄 표시, 중첩 함수 가림, base 보기, `subject.annotatedSource`가 있으면 `Jev에 보낸 변경 줄 표시(+)`로 `+` 줄 강조; 헤더에 head·base 각각의 커밋 고정 링크), 판단(소유·변경·근거 결정 확률), **판정 근거 결정**, 검토 필요 사유, 계층 근거, 더보기(호출 헬퍼와 `RPC 연결` 열, 탐색 커버리지, raw JSON 다운로드), `DAG에서 경로 보기 →`.
   - **판정 근거 결정**: Jev `decision` 답이 `dN`이면 `value.left.head.decisions`에서 같은 label을 찾아 `파일:줄`(분석 커밋 고정 blob 링크, 파일은 subject 파일), 결정 코드, `이번 PR 변경`/`기존 코드`(`changed`)를 보여 줍니다. `none`은 "업무 결정 없음(none)", `unlisted`는 "목록 밖·초과 결정(unlisted)"으로 적습니다. 후보 전체는 접힌 목록이며 `decisionsTruncated`면 20개 초과분 생략을 표시합니다.
   - `RPC 연결` 열: 멤버에 `rpcPath` 키가 있으면 그 값, 없으면 subject `ownedCalls`/`calls` 행 중 `rpcPath`가 non-null이고 `candidateIds`에 그 멤버 nodeId가 있는 호출의 경로로 `tRPC orders.getOrderById 로 연결`처럼 적습니다. 경로가 없으면 `—`, 호출 행 어디에도 `rpcPath` 키가 없으면 `없음(구 형식)`입니다.
   - URL의 레코드가 화면 목록에 자기 카드가 없으면(예: A 카드의 다른 연결 레코드) PR 머리 아래 별도 `연결 레코드` 카드로 펼칩니다.
   - 새 필드(`decisions`, `decision` 답, `annotatedSource`, `rpcPath`)가 없는 이전 결과는 해당 칸을 `없음(구 형식)`으로 보여 주고 오류 없이 로드합니다.
4. **규칙 DAG `#/dag`**, **실행 통계 `#/dag/<runId>`**, **레코드 경로 `#/dag/<runId>/<recordKey>`**: 아래 "규칙 DAG 화면" 참고.

## 규칙 DAG 화면

- 툴바의 규칙 선택(규칙이 둘 이상일 때)으로 index.json에 적힌 규칙마다 DAG를 봅니다(`#/dag?rule=<ruleId>`). 실행을 고르면(`#/dag/<runId>`) 그 실행의 규칙 DAG가 열립니다.
- 규칙 YAML의 노드를 위상 정렬 레벨로 왼쪽→오른쪽에 놓고, 같은 레벨은 세로로 쌓습니다. 엣지는 곡선이고 마우스를 올리면 `노드.포트 → 노드.포트`가 보입니다. `errors` 포트 엣지는 점선입니다.
- 처음 화면은 첫 입력 노드 쪽에서 배율 0.9로 시작하고, 레코드 경로를 열면 강조된 경로 상자에 맞춥니다(최소 배율 0.6, 안 들어가면 경로 시작 쪽). 드래그로 이동, 휠로 확대/축소, `맞춤`으로 전체 보기. 오른쪽 아래 미니맵은 전체 그래프와 현재 뷰포트 사각형을 보여 주고, 클릭·드래그로 이동합니다.
- 노드 검색 상자는 id·type으로 걸러 강조하고 일치 목록(최대 10개)을 펼칩니다. Enter는 첫 노드, 목록 클릭은 그 노드를 배율 1.0으로 화면 가운데에 두고 패널을 엽니다(패널의 노드 링크도 같음).
- 캔버스와 패널 사이 막대를 드래그(또는 포커스 후 ←/→)해 패널 너비를 바꿉니다(최소 320px, 최대 본문 70%, 브라우저 localStorage `codicta.dagPanelWidth`에 기억). `넓게 보기`는 패널을 70%로 펼치고 다시 누르면 되돌립니다.
- 노드 색은 type별(범례)입니다. 실행을 고르면 노드마다 `→ 출력 수` 배지가 붙고, 실패·오류 노드는 빨간 테두리, `runtime.incomplete`가 있는 노드는 점선 테두리와 `불완전 N`으로 표시합니다.
- 노드를 누르면 오른쪽 패널에 type 한 줄 설명(엔진 노드 카탈로그 기준), 입력(`포트 ← 노드.포트`), 출력(`포트 → 노드.포트`), 선택 실행의 통계(status·시간·재시도·입력/출력/오류 수, 해당 런타임 오류·불완전 항목), config(operand 식은 들여쓴 트리), 원본 YAML 블록(앞 주석 포함, 줄 번호)을 보여 줍니다. `jev` 노드는 질문 `instructions`와 `criteria`를 전문으로 보여 줍니다.
- **레코드 경로**: 레코드의 `meta.roots`/`meta.parents` item id(`nodeId.port#n`) 접두사 노드에서 레코드 노드(`records`)까지 가는 모든 그래프 경로 위의 노드·엣지를 강조하고 나머지는 흐리게 합니다. 패널에는 다음을 보여 줍니다.
  - **Jev 입력(규칙 judgeStates 설정으로 재구성)**: 결과 파일에는 Jev 입력이 저장되지 않습니다. 서버가 레코드의 `value.left`에 `judgeStates` 노드의 `config.fields`를 엔진과 같은 operand 평가기(`src/operand` `evaluateOperand`, `field` = `value.left`, `input` = `{}`)로 적용해 결정적으로 재구성합니다. 실패하면 오류 문구를 보여 줍니다.
  - **레코드 전체 state(저장값)**: `value.left` 원본(접혀 있음).
  - 질문 전문, 원본 답 확률(`value.right.answers`, 원래 숫자와 반올림 %), 판정 근거 결정(카드 확장과 같은 블록), tRPC 연결(rpcPath가 있는 멤버), 토큰 사용량.
  - generic 실행 레코드는 Jev 입력 재구성 대신 `report`(siteCode·근거·증거·답 확률), `value` 원본, 질문 전문을 보여 줍니다.
  - JSON은 접을 수 있는 트리이며 200자를 넘는 문자열은 접혀 있습니다. 패널 안의 JSON 트리·질문 전문은 가로 스크롤 없이 줄바꿈합니다(원본 YAML 블록만 코드 표로 가로 스크롤).

## API

- `GET /api/index`: 홈 데이터. `rules: [{ id, path, sha256 }]`(최상위 rule 먼저), 실행 행마다 `ruleId`, `kind: "domain" | "generic"`, `buckets`(generic이면 버킷별 개수, 아니면 `null`)
- `GET /api/runs/:id`: PR 화면 데이터 (`run.repo` = `owner/repo`). generic 실행은 `{ kind: "generic", run, counts, items: [{ key, bucket, bucketLabel, report, note }] }`
- `GET /api/runs/:id/records/:key`: 카드 확장 데이터 (`key`는 URL 인코딩). `trace` 포함:
  `{ roots, parents, jevInput, jevInputError, fullState, answers, usage }` — `roots`/`parents`는 `meta` 원본, `jevInput`은 judgeStates로 재구성한 Jev 입력(실패 시 `null`과 `jevInputError`), `fullState`는 `value.left` 원본, `answers`는 `value.right.answers` 원본.
  추가 필드: `decision: { present, choice, choiceLabel, entries: [{ label, file, lineStart, lineEnd, code, changed }], entriesPresent, truncated }`(`present=false`면 구 형식), `judgment.decision`(근거 결정 확률), `code.head.{ annotatedPresent, annotated }`, `more.helpers[].{ rpcPathPresent, rpcPaths: string[][] }`.
  generic 실행은 `{ kind: "generic", runId, key, name, bucket, bucketLabel, report, note, comments, trace: { roots, parents, fullState, answers }, rawUrl }`(`fullState` = `value` 원본, `answers` = `report.answers`).
- `GET /api/runs/:id/records/:key/raw`: 결과 레코드 원본 JSON 다운로드
- `GET /api/dag[?rule=<ruleId>]`: `{ rule, ruleMismatch, problems, inputs, nodes: [{ id, type, onError, config, yamlSource: { startLine, endLine, text } }], edges: [{ from: { node, port }, to: { node, port } }] }`. `rule`이 없으면 최상위 rule, 모르는 id면 404. `onError`가 YAML에 없으면 `null`(엔진 기본값 `abort`).
- `GET /api/runs/:id/dag`: `{ run, runtime: { status, nodes: { [id]: { status, skippedBecause, durationMs, retries, inputCount, outputCount, errorCount } }, errors, incomplete, summary: { errorsByNode, incompleteByNode } } | null }`. 결과 파일이 연결되지 않으면 `runtime`은 `null`.

## 해석 메모

- 결과 배지: 찾음 = `finding`, 검토 필요 = `uncertain`, 놓침 = `clean`(DAG는 문제 없다고 봄), 대상 아님 = `not_judged`/`not_covered`.
- generic 버킷 배지: finding, 검토 필요 = `uncertain`, 정상 = `clean`, 대상 아님 = `excluded`(사유는 `reasons`). 판정 규칙은 각 규칙 YAML이 정하며 뷰어는 `report`를 해석하지 않고 그대로 보여 줍니다.
- finding(현 형식, `decision` 답이 있을 때) = 계층이 presentation/infrastructure AND 계층 금지 책임 확률 ≥0.7 AND 신규·악화 확률 ≥0.7 AND 결정 후보 목록 생략 없음(`decisionsTruncated=false`) AND 판정 근거 결정(`dN`)이 이번 PR 변경 줄. 조건이 모자라지만 금지 쪽 신호가 있거나, 목록이 잘렸거나, decision 답이 없으면 검토 필요입니다. application은 분석 제외, unknown 계층은 검토 필요입니다. 구 형식 결과는 정책 소유 AND (신규·악화 OR 순수 추가된 함수)이며 순수 추가는 모델 답이 아니라 diff 사실입니다(현 형식에는 순수 추가 지름길이 없음).
- 확률은 모델 원본 값을 반올림해 보여줄 뿐 바꾸지 않습니다. 문장은 필드에서 기계적으로 만듭니다.
- 검토 필요 사유는 두 가지로 나눕니다. **증거 공백**(탐색 한도에 걸렸거나 소유 코드 범위를 확정하지 못함)은 자동으로 정상 처리하지 않은 경우이고, **모델 애매**는 모델이 모름으로 답했거나 기준에 못 미친 경우입니다.
- 같은 파일에서 한 finding이 다른 finding의 줄 범위 안에 있으면 가장 안쪽 것만 카드로 보이고, 바깥 함수는 카드 안에 한 줄로 적습니다.
- 값이 없으면 "정보 없음"으로 표시합니다.
