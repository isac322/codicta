# Codicta: AI semantic linter for software architecture

**Turn your team's engineering principles into repeatable code review.**

Codicta is an AI semantic linting project for teams that want to preserve architectural intent as their codebase grows. The goal is to turn project-specific rules into reusable checks for pull requests, combining static code analysis with AI reasoning about business meaning and design.

Use the rules your team actually cares about: domain-driven design (DDD), hexagonal architecture, bounded contexts, domain boundaries, and the everyday decisions that keep code understandable.

> **Project status: research and design.** This repository currently contains methodology, architecture proposals, and synthetic experiments. The CLI and server described below are planned; there is no installable product yet.

## Keep architectural decisions alive in every pull request

A code change can compile, pass tests, and still move business logic into the wrong layer. A new abstraction can follow local conventions while making the broader system harder to change.

Codicta starts with the questions behind those review comments:

- Does this change respect the responsibilities assigned to each domain and layer?
- Is business logic leaking into infrastructure, transport code, or another bounded context?
- Does an entity own its behavior, or has it become a data container controlled by services?
- Do module boundaries reflect the team's business capabilities and ownership?
- Does this abstraction serve a real requirement, or add unnecessary complexity?

The aim is to make these expectations explicit and reusable, so reviewers can spend less time repeating established guidance and more time deciding what should change.

## Your architecture, your rules

Codicta is being designed around rules that belong to a project. Teams should be able to discover candidate conventions in an existing codebase, explain their intent through an AI-assisted interview, and approve the rules they want to maintain.

Existing code is evidence of current practice, not automatic proof of the right design. Rule authoring must distinguish intentional decisions from accidental patterns and technical debt.

The intended workflow is:

1. **Discover or define a rule.** Start with existing code, architecture documentation, or a conversation about the team's expectations.
2. **Make it reviewable.** Clarify its scope, exceptions, required evidence, and what counts as a violation.
3. **Prepare a reusable check.** Approve and version the rule together with its analysis plan and AI questions.
4. **Run it across pull requests.** Apply the approved check to new code and its relevant dependencies.
5. **Improve it with feedback.** Inspect findings and recorded decisions to refine the rule or its analysis.

How rules become executable artifacts is an active design question. The research explores reusable queries, library behavior models, specialized analyzers, and bounded review procedures.

## Semantic code review across files and modules

The proposed analysis follows relationships across the codebase. A rule may need a definition and its callers, a value and its transformations, or a state change and the operations that depend on it.

| Review area | Questions Codicta aims to support |
| --- | --- |
| Domain-driven design | Are business rules owned by the right entities and services? Where are anemic domain models or domain leaks emerging? |
| Hexagonal architecture | Do dependencies respect ports, adapters, and domain boundaries? |
| Bounded contexts | Do responsibilities and shared concepts fit the intended business and team boundaries? |
| Behavior and contracts | Does an implementation preserve the meaning promised by its public API? |
| State and side effects | Do transaction boundaries, retries, and event ordering match the approved business rules? |
| Maintainability and KISS | Does a new abstraction justify its complexity against actual requirements? |

These are target review areas, not a list of completed detectors. Different rules require different evidence and analysis methods.

## How static analysis and AI fit together

Codicta's research separates mechanical analysis from semantic judgment:

- **Static analysis** identifies symbols, references, value flows, and supported control-flow and resource relationships.
- **Library behavior models** describe effects that syntax alone cannot establish, such as transaction propagation or deferred execution.
- **Jev, a System One model,** is being explored for narrow, structured semantic decisions over the evidence relevant to each question.
- **Generative LLMs** assist with rule authoring and difficult analysis tasks when necessary. Repeated mechanical extraction should not require a fresh LLM interpretation.
- **Programmatic checks** combine the evidence and semantic decisions into findings with traceable support.

This approach keeps the larger relationship graph local and sends focused evidence to AI models. It avoids treating independent file reviews as proof that a project-wide rule holds.

Missing evidence must remain visible. Unsupported library behavior, unresolved calls, or insufficient business context should produce an explicit limitation rather than a silent pass. An AI estimate also remains an estimate after it is combined with other results.

## CLI first, with a path to a server

The first planned interface is a CLI for local development and CI pipelines. Its purpose is to run approved rules repeatedly against pull requests without redefining the team's standards on every run.

A future server would provide shared rule management and detailed analysis records: collected evidence, model inputs and outputs, findings, and reviewer feedback. Those records would help teams investigate decisions and improve checks over time.

The CLI and server are intended to share the same analysis core.

## 선언적 DAG 런타임(실험적 구현)

`src/`에는 선언적 DAG 엔진이 Bun 라이브러리로 구현되어 있으며 진입점은 `src/api.ts`다. CLI/서버는 별도 레이어에서 이 라이브러리를 호출한다.

```ts
import {
  loadGraph, validateGraph, runGraph,
  JoernAnalyzerProvider, HttpJevProvider,
} from "codicta";

const loaded = loadGraph(yamlText);          // YAML → GraphSpec (side effect 없음)
if (!loaded.ok) throw new Error("invalid spec");
const checked = validateGraph(loaded.spec);  // 구조·의미 검증 (side effect 없음)
if (!checked.ok) throw new Error("invalid graph");

const result = await runGraph(loaded.spec, inputs, {
  providers: {
    analyzer: new JoernAnalyzerProvider({ joernHome, javaHome, env }),
    jev: new HttpJevProvider({ baseUrl, apiKey }),
  },
  maxConcurrency: 4,   // item당 동시성 상한, 기본 4
  maxJevCalls: 50,     // run당 Jev 호출 상한 (생략 시 무제한)
  maxWallMs: 600_000,  // run wall-clock 상한 (생략 시 무제한)
});
```

- `runGraph`는 실행 전 스펙·입력·provider를 다시 검증하고, 실패 시 외부 호출이나 임시 디렉터리 생성 없이 `aborted` 결과를 반환한다(throw하지 않는다).
- `result.outputs`는 `output` 노드의 passthrough 결과, `result.runtime`은 노드별 status(`ok`/`failed`/`skipped`)·errors·incomplete를 담는다.
- provider는 env나 설정 파일을 자동 탐색하지 않는다. Jev API key는 호출자가 `HttpJevProvider`에 명시 공급해야 하며, 없으면 어떤 Jev 호출 전에 `config` error로 실패한다. key는 로그·error·RunResult에 기록되지 않는다.

### 노드 카탈로그

| type | inputs → outputs | 역할 |
| --- | --- | --- |
| `input` | — → `value` | graph input 주입 |
| `git.materialize` | `repo`, `revision` → `dir` | revision snapshot을 run 소유 임시 디렉터리에 추출 |
| `git.diff` | `repo`, `base`, `head` → `diff`, `files` | two-dot tree diff (merge-base 계산 없음). `files`는 파일별 item 스트림이다. hunk의 `oldEnd = oldStart + oldLines`, `newEnd = newStart + newLines`는 각 범위의 미포함 끝이다 |
| `analyzer.build` | `dir`, `(includeFiles)`, `(language)`, `(scopeDiff)` → `graph`, `includeFiles`, `scopedFiles` | Joern CPG를 빌드한다. `includeFiles`와 `language`는 설정 또는 입력 한쪽에서만 받는다. `scopeDiff`를 연결하면 같은 패턴으로 양쪽 경로를 검사해 하나라도 범위에 속하는 파일을 `scopedFiles`로 내보낸다 |
| `query` | `graph`, `(roots)`, `(diff)` → `nodes` | `op: select`(label/where/intersectsDiff) 또는 `op: enclosing` |
| `traverse` | `graph`, `roots` → `nodes`, `coverage` | relation BFS (`caller`/`callee`/`dataFlowIn`/`dataFlowOut`/`controlDependence`/`astParent`/`astChild`/`references`). `coverage`는 루트마다 정확히 1개(결과 0개 루트 포함) |
| `filter` | `items` → `matched`, `unmatched` | `where` operand로 라우팅 |
| `project` | `items`, single ports → `items` | scalar field 재구성 |
| `join` | `left`, `right` → `joined`, `leftJoined`, `leftUnmatched`, `rightUnmatched` | `leftJoined`는 key가 맞는 모든 쌍과 짝을 찾지 못한 왼쪽 항목을 내보낸다. 짝이 없으면 `right` 필드가 없다 |
| `group` | `items` → `groups` | `{ key, members }` 그룹화 |
| `compare` | `left`, `right` → `paired`, `baseOnly`, `headOnly` | base/head key pairing (신규/악화 판정은 downstream 책임) |
| `compose` | `items`, single ports → `states` | `object`/`array`/`map` operand로 structured state 조립 |
| `jev` | `states` → `judgments` | item별 choice question 호출, 검증된 응답을 정규화 없이 보존 |
| `union` | 선언된 ports → `items` | branch concat (중복 제거 없음) |
| `output` | 선언된 ports → — | `RunResult.outputs`로 passthrough |

- 모든 노드는 예약된 `errors` 출력을 갖는다. `aggregate`/`switch`는 catalog에 선언됐지만 아직 미구현이다.
- operand는 `field`/`meta`/`input`/`literal`/`op`/`object`/`array`/`map`/`filter`/`elem` 형태다. `query.where`에는 `node` 경로만 허용되고 `field`/`meta`는 불가하다. `literal`은 JSON value여야 하며 raw string evaluator는 없다.
- `filter: { over, where }` — `over` 배열에서 `where`(원소를 `elem`으로 참조하는 boolean operand)가 `true`인 원소만 순서대로 그대로 남긴다. `where` 결과가 boolean이 아니면 type 오류. `elem`은 `map.to`와 `filter.where` 안에서만 쓸 수 있다.
- 순수 범용 op 목록: `Exists`/`IsNull`/`Equals`/`NotEquals`/`Less`/`LessOrEqual`/`Greater`/`GreaterOrEqual`/`All`/`Any`/`Not`/`Contains`/`StartsWith`/`EndsWith`/`Matches`/`In`/`If`에 더해, diff·텍스트·배열 유틸리티 op가 있다.
  - `MapLine(files, path, baseLine)` — `change.files` 모양 배열에서 `path`(rename이면 `oldPath`도 매칭)로 파일을 찾아 base 줄번호를 head 줄번호로 변환. hunk가 지우거나 바꾼 줄·added/deleted 파일은 `null`, files에 없는 파일은 줄 번호 그대로.
  - `RegexReplace(str, pattern, replacement)` — JS RegExp 전역(`g`) 치환. `pattern`이 문자열 literal이면 파싱 단계에서 유효성 검사.
  - `IntersectsHunks(lineStart, lineEnd, hunks)` — `[lineStart, lineEnd]`가 어떤 hunk의 head 범위와 겹치는지. `newLines` 0인 hunk(삽입 지점)는 절대 겹치지 않는다.
  - `AnnotateLines(source, firstLine, hunks)` — 각 줄 앞에 `"+ N| "`(head hunk 안 변경 줄) 또는 `"  N| "` 접두어. N은 `firstLine`부터 1씩 증가.
  - `DiffExcerpt(source, hunks, side, contextLines)` — `side`(`base` 또는 `head`)의 변경 줄을 모두 보존하고, 주변 줄과 들여쓰기 상위 문맥을 함께 남긴다. 추가 줄은 `+ N| `, 제거 줄은 `- N| `, 문맥 줄은 `  N| `로 표시한다. 생략한 범위에는 줄 번호를 표시한다. `source`가 `null`이면 `null`, hunk가 없으면 전체 파일을 반환한다.
  - `Enumerate(array, prefix)` — `[{ label: prefix+(i+1), item }]`.
  - `Find(array, keyField, value)` — `elem[keyField] === value`인 첫 원소, 없으면 `null`. 비교 대상 `value`는 스칼라여야 한다.
  - `Concat(a, b)` — 두 배열을 이어붙인 새 배열. 둘 중 하나라도 배열이 아니면 type 오류.
  - `Take(array, n)` — 앞 `n`개(0 이상 정수). `n`이 길이보다 크면 전체.
  - `SliceLines(annotated, fromLine, toLine)` — `AnnotateLines` 출력(`<marker> <N>|<line>` 형식)에서 줄 번호가 `[fromLine, toLine]` 안인 줄만 순서대로 남긴다. 형식이 아닌 줄은 직전 번호 줄에 붙는 연속 줄로 취급해 그 줄과 같은 운명(앞에 번호 줄이 없으면 다음 번호 줄). `from > to`이면 빈 문자열.
  - `LineAnchor(files, path, line, side)` — `side`(`"base"`|`"head"`)의 hunk 범위(base: `[oldStart, oldStart+oldLines)`, head: `[newStart, newStart+newLines)`; 길이 0 범위는 해당 없음)에 `line`이 있으면 `"H"+hunkIndex`(oldStart 순). 아니면 `"L"+headLine`(base는 MapLine 규칙으로 변환, head는 그대로). files에 없는 파일은 `"L"+line`, added/deleted는 `null`.
  - `Join(array, separator)` — 스칼라(string/number/boolean) 배열을 `String()`으로 이어 붙인 문자열. null·객체 원소나 배열이 아닌 입력은 type 오류.
  - `Flatten(array)` — 배열의 배열을 한 단계 이어붙인 배열. 원소가 배열이 아니면 type 오류.
  - `ContainsAny(text, parts)` / `StartsWithAny(text, prefixes)` — 목록 중 하나라도 부분 문자열/접두어면 true(빈 목록은 false). `map`/`filter` 안에서 `elem`을 이전 단계가 만든 패턴 목록(프로파일 matcher 값)과 대조할 때 쓴다.
  - `MatchFirst(text, globs)` — `globs`(`Matches`와 같은 glob 문법) 중 `text` 전체와 맞는 첫 패턴, 없으면 `null`. 문자열이 아닌 입력·원소는 type 오류. 프로파일 matcher 패턴 목록 중 어느 것에 걸렸는지 기록할 때 쓴다.
  - `Overlaps(a, b)` — 두 스칼라 배열에 공통 원소(`===`, 형 변환 없음)가 하나라도 있으면 true. null·객체 원소는 type 오류. 예: 탐색 경로(`path`)가 limiter로 감싼 lambda id 집합을 지나가는지.
- Joern analyzer record는 `{ nodeId, label, fields, source? }`다. `METHOD`의 `fields`에는 원본 `sourceCode`와 `ownedSourceCode`, `ownedDecisions`, `ownedCalls`, `nestedMethods`, `bodyStatus`, `calleeCount`가 들어 있다. `ownedSourceCode`는 중첩 메서드 본문을 공백으로 마스킹하되 줄 번호를 보존한다. 정확한 소스 경계를 확인할 수 없으면 `null`이며, 전체 본문으로 대체하지 않는다. `nestedMethods[].relation`은 확인된 중첩(`nested`)과 경계가 불명확한 후보(`possible`)를 구분한다. `ownedCalls[].candidateIds`는 원본 CPG CALL 후보이지 호출 대상 확정 증거가 아니다. 각 `ownedCalls` 행은 `candidateIds`를 그대로 두고 두 필드를 더 갖는다: `externalLeafCandidateCount`(후보 중 입증된 외부 leaf stub — `isExternal`, `bodyStatus` absent, `calleeCount` 0, 내장 연산자 stub 아님 — 의 수)와 `otherCandidateIds`(나머지 후보 전부: 내장 연산자 stub·내부 METHOD·본문 미상, 정렬). 외부 leaf 후보와 `otherCandidateIds`를 합치면 정확히 `candidateIds`다. `bodyStatus`는 AST 소유 본문이 있으면 `present`, `isExternal`이고 소유 노드가 전혀 없으면(입증된 stub) `absent`, 그 외는 `unknown`이다. `calleeCount`는 소유 CALL의 raw CALL-edge 대상 수(중복 제거)다.
- `METHOD` 레코드의 구조 사실(모두 CPG AST에서 읽고 모델이 추론하지 않음, 중첩 METHOD 소유 노드는 그 METHOD 레코드에 속함, 줄·열·ID 순 정렬):
  - `ownedCalls[]` 행 추가 필드: `receiver`(receiver 식 소스 — `items.map`의 `items`, `_tmp` 캡처는 풀어 `prisma.document`; callee 자식이 없는 builtin 정적 호출 `Promise.all`은 호출 `code`의 `.all(` 앞 텍스트; 맨 함수 호출은 `null`), `callName`(CALL `name`), `arguments[]` `{ index, code, kind: lambda|call|identifier|object|literal|other, callbackMethodId, callId }`(`callbackMethodId`는 METHOD_REF의 REF 대상, 또는 지역 바인딩이 METHOD_REF인 식별자; `callId`는 내장 연산자가 아닌 CALL 인자), `loops[]` `{ kind: for|forOf|forIn|while|doWhile, nodeId, lineStart }`(같은 METHOD 안에서 감싸는 반복문, 안쪽부터; FOR의 init은 반복 밖; jssrc는 for-of/in을 WHILE로 낮추므로 그 WHILE의 `for (… of|in …)` 소스 머리로 종류를 가린다).
  - `ownedCalls[]` 바인딩: `calleeBinding`(callee가 맨 식별자 `limit(…)` 또는 `this.<name>(…)`), `receiverBinding`(receiver가 맨 식별자 `rows.map(…)` 또는 `this.<name>`), 내장 연산자가 아닌 호출의 `identifier` 인자 `arguments[].binding`. `Binding`은 `{ name, code, callName, callId, methodId, loops, unique }`: 정의 대입의 우변(`await` 벗김) 소스, 그 값의 내장 연산자가 아닌 CALL 이름·ID(`new X(…)`면 X 소스와 `<operator>.new` ID), 우변을 소유한 METHOD, 그 METHOD 안에서 우변을 감싸는 `loops`(ownedCalls와 같은 의미), 정의가 둘 이상이면 `unique: false`(위치상 첫 정의를 보고). 식별자는 REACHING_DEF 정의가 대입이면 그것, 아니면 어휘 범위(METHOD_REF 소유 METHOD → 정확한 span 포함 → Joern fullName 접두 METHOD 순으로 바깥으로)의 첫 `name = …` 대입이다. `this.<name>`은 클래스 `<init>`(fullName `…:C:<init>`)의 `this.<name> = v` 또는 jssrc가 생성자로 낮춘 필드 초기화 `<name> = v`이며, 없으면 `null`. `bindingCandidateIds[]`는 호출에 외부가 아닌 CALL-edge 대상이 없고 receiver가 `new X(…)`이거나 receiver 바인딩이 `new X(…)`일 때 fullName이 `:X:<callName>`으로 끝나는 외부가 아닌 METHOD들이다(이름 기반 후보이지 확정이 아님; ESM `.js` import 지정자처럼 Joern이 외부 stub에만 잇는 경우). `propertyKey`는 호출을 값 안에 담은 가장 가까운 객체 리터럴 속성의 키다. 호출 receiver·인자, 멤버 접근, `as`/`satisfies`/조건식 래퍼만 거슬러 올라가며, 그 밖의 컨테이너·문장·METHOD 경계, 계산된 키, spread에서는 `null`이다. jssrc는 `{ k: v }`를 `_tmp_N` LOCAL을 선언하고 돌려주는 BLOCK 안의 `_tmp_N.k = v`로 낮추므로 키는 그 fieldAccess의 필드 이름이다(`z.object({ query: coerce(z.string().max(5)) })`의 `.max(5)`, `z.string()` → `"query"`).
  - `passedAs`: 이 METHOD가 METHOD_REF로 내장 연산자가 아닌 호출의 인자로 직접 넘겨졌으면 `{ callId, callName, receiver, argumentIndex, enclosingMethodId, calleeBinding }`(`calleeBinding`은 그 호출의 것), 아니면 `null`.
  - `isAsync`: METHOD `code` 머리가 (`export`/`public`/`private`/`static` 등 한정자 뒤) `async`로 시작하면 true(jssrc는 ASYNC modifier를 내지 않음), 외부 METHOD나 code가 없으면 `null`.
  - `catchClauses[]`: 소유한 `catch`(TRY > CATCH)와 `promiseCatch`(`.catch(h)`, `.then(ok, h)`) 하나씩 `{ id, kind, tryId, lineStart, lineEnd, paramName, handlerMethodId, tryLineStart, tryLineEnd, code, throws[], returns[], paramUses[], constructs[], calls[], swallows, tryCallIds[] }`. param은 CATCH 본문 BLOCK의 LOCAL이 아닌 첫 IDENTIFIER다(`catch (x)`만, 구조 분해는 null). `throws[]` `{ line, code, rethrowsParam, constructs, passesCause }`(`rethrowsParam`은 param이나 그 별칭을 그대로 던짐, `constructs`는 `throw new X(…)`의 X 소스, `passesCause`는 생성자 인자 객체 리터럴에 param·별칭을 참조하는 `cause` 멤버가 있으면 true, 생성하지만 없으면 false, 생성이 아니면 null). `calls[]`/`tryCallIds[]`는 핸들러 본문/try 블록(프로미스는 receiver 식)의 내장 연산자가 아닌 CALL ID. `swallows`는 핸들러 본문(중첩 함수 제외)에 THROW가 없으면 true, 프로미스 핸들러 본문을 해석하지 못하면 null. jssrc는 오프셋을 주지 않으므로 `lineEnd`/`tryLineEnd`는 노드 `code`가 `(lineNumber, columnNumber)` 위치 원문과 일치하면 그 끝, Joern이 1000자에서 `...`로 줄인 code면 검증된 접두부가 여는 중괄호 블록의 짝 `}`(문자열·템플릿·주석 건너뜀, 정규식 리터럴은 미해석), 둘 다 아니면 영역 안 AST 노드의 마지막 시작 줄(하한)이다.
  - `paramUses[]`(catch param 기준, METHOD는 형식 인자 기준) `{ line, code, access, field, comparedTo, method, via, transforms, typeOf, inNestedMethodId }`: `access`는 `code|message|status|statusCode|name|cause|meta|other-field|instanceof|typeof|passed-to-call|bare`. jssrc는 `typeof x`를 인자 하나인 `<operator>.instanceOf`로 낮추므로(인자 둘이면 `instanceof`) `typeof`는 인자 수로 가린다: `typeOf: true`는 값이 typeof의 피연산자라는 뜻이고 `comparedTo`는 typeof 결과와 비교한 타입 이름 리터럴이다(`typeof err !== "object"` → access `typeof`, `typeof err.code === "string"` → access `code`, field `code`, comparedTo `["string"]`). `comparedTo`는 같은 비교식의 리터럴(따옴표 제거)·`switch` case 리터럴·값을 인자로 받는 호출의 receiver 리터럴(`[...].includes(e.code)`, `/re/i.test(e.message)`)과 다른 리터럴 인자·값에 호출한 메서드의 리터럴 인자, `instanceof`면 클래스 식 소스. `method`는 값에 호출한 메서드(`e.message.includes`), 값을 인자로 받는 호출 이름(`PATTERN.test(e.message)`, `[…].includes(e.code)`), 또는 `passed-to-call`의 호출 이름. `transforms`는 값과 소비 문맥 사이의 `toLowerCase`/`toUpperCase`/`toLocaleLowerCase`/`toLocaleUpperCase`/`trim`/`toString` 체인이다(`err.message.toLowerCase().includes("x")` → method `includes`, comparedTo `["x"]`, transforms `["toLowerCase"]`). 한 단계 별칭: 값(필드·transform 포함)이 문장 `const|let v = …`/`v = …`의 우변이면 같은 범위에서 그 뒤 `v`의 쓰임(다음 재대입 전까지)을 같은 `access`/`field`, `via: "v"`, 자기 줄·code·comparedTo·method, 이어 붙인 transforms로 함께 보고한다(param 자체를 담은 별칭이면 `v`의 쓰임을 새로 분류). 직접 쓰임은 `via: null`.
  - `constructs[]`(catch param 기준, METHOD는 형식 인자 기준) `{ line, code, constructs, param, passesCause, thrown }`: 인자 하위식이 param이나 그 별칭을 참조하는 모든 `new X(…)`. `passesCause`는 위와 같고, `thrown`은 그 `new`가 THROW의 직접 피연산자일 때 true다.
  - METHOD `paramUses[]`는 위 행에 `param`, `paramIndex`(형식 인자 index ≥ 1, `this` 제외)를 더한다. METHOD `constructs[]`는 소유 본문(중첩 METHOD 제외)만 본다. 같은 이름을 다시 묶는 catch 본문은 가린다.
  - 클로저 캡처: 정의한 스코프(METHOD 본문 또는 catch 본문)에서 METHOD_REF로 참조한 람다·중첩 함수 안의 사용도, 깊이와 무관하게 정의한 쪽의 `paramUses[]`에 들어간다. param 직접 사용과 별칭 사용(별칭이 다시 대입되기 전에 참조된 람다만) 모두 해당하며, `inNestedMethodId`는 사용이 있는 METHOD id다(정의한 스코프에서는 `null`). 같은 이름의 람다 METHOD 파라미터가 있으면 그 람다 전체가, 캡처가 아닌 LOCAL(jssrc는 캡처 LOCAL에 `closureBindingId`를 붙이며 exporter가 이를 내보낸다)이 있으면 그 LOCAL을 선언한 블록이 가려진다.
  - `causeWalks[]` `{ line, code, loopId }`: `v = …v.cause…`를 도는 FOR/WHILE/DO(낮춰진 for-of/in 제외, `loopId`=반복문) 또는 `.cause` 인자로 자기 자신을 부르는 재귀 호출(`loopId: null`). `causeChain(e)` 호출은 `ownedCalls`의 `callName`으로 보인다.
- `traverse`(relation `callee`에서만 허용되는 opt-in 옵션, 기본값은 기존 동작과 동일):
  - `excludeIntrinsicOperatorStubs: true` — `isExternal`, fullName이 `<operator>.`로 시작, `bodyStatus: absent`, `calleeCount: 0`인 METHOD만 출력·확장·예산·`maxDepth` 판정에서 빼고 ID를 집계한다. 연산식 자체는 호출자 소스·CALL 노드에 그대로 있으므로 무손실이다. 이름만 비슷한 대상(예: `__ecma.Date:<operator>.new`)은 제외하지 않는다.
  - `budgetMode: excludeExternalLeafStubs` — 외부 bodyless leaf stub(`isExternal`, `absent`, `calleeCount: 0`)은 평소처럼 출력하되 `maxNodesPerRoot`를 소비하지 않는다. `maxDepth`는 그대로 적용되고, 예산 절단은 예산을 쓰는 노드를 한도 넘어 넣을 때만 일어난다. 증거는 줄지 않고 예산만 실제 헬퍼에 돌아간다.
  - `rpc: { kind: trpc, clientFactories: [...], routerFactories: [...] }` — 클라이언트 RPC 호출을 서버 procedure 핸들러 METHOD로 잇는 callee 엣지를 추가한다. 클라이언트: `clientFactories` 호출 결과에 묶인 식별자(예: `const trpc = useTRPC()`)로 시작하는 체인 `trpc.a.b.<terminal>(...)`(`mutationOptions`/`queryOptions`/`useMutation`/`useQuery`/`query`/`mutate` 등), 그리고 같은·바깥 METHOD에서 `useMutation(<체인>)` 등 wrapper 결과에 묶인 `x.mutateAsync()`/`x.mutate()`/`x.refetch()`. 경로는 terminal 앞 필드 체인(`["a","b"]`)이다. 서버: 이름이 `routerFactories`인 모든 호출(예: `root.router({...})`)의 객체 리터럴 키를 따라, 값이 `.mutation(fn)`/`.query(fn)`/`.subscription(fn)`이면 `fn` METHOD, router를 반환하는 함수 호출(`buildOrdersRouter(root)`)이면 그 함수의 `return` 식으로 재귀한다. 일치하는 핸들러는 모두 후보 엣지로 방출되며(증명 아님) `maxDepth`/`maxNodesPerRoot` 예산을 똑같이 쓴다. 해석되지 않은 RPC 호출은 버리지 않고 `unexplored`에 `reason: rpcUnresolved`(`nodeId`는 CALL)로, 루트 `incomplete.reason`에 `rpcUnresolved`로 남긴다. `METHOD` 레코드의 `calls[]`/`ownedCalls[]` 행은 `rpcPath`(첫 클라이언트 경로, 없거나 옵션이 없으면 `null`)를 갖는다.
  - `followNestedMethods: true` — 확장한 METHOD에 직접 중첩된 METHOD(`nestedMethods` relation `nested`: 람다·콜백)도 이웃으로 삼는다. callee처럼 depth+1, 예산 소비, `path`에 나온다(`limit(() => this.work())` 같은 안쪽 람다의 호출까지 닿게 함).
  - `resolveReceiverBindings: true` — 확장한 METHOD가 소유한(또는 CALL 자신의) 호출의 `bindingCandidateIds`를 이웃으로 더한다. callee처럼 depth+1, 예산 소비, `path`에 나온다. `rpc` 엣지처럼 후보다.
  - 위 옵션 외의 이유로 출력·확장되지 않은 이웃은 모두 기록된다. 무손실 집계는 내장 연산자 제외뿐이다.
- `query`(`select`/`enclosing`)도 같은 모양의 선택 옵션 `rpc`를 받는다. 주면 출력 `METHOD` 레코드의 `calls[]`/`ownedCalls[]` 행 `rpcPath`가 채워진다(엣지는 추가하지 않음). 없으면 `rpcPath`는 `null`이다.
- `traverse.coverage` 항목은 `{ rootItemId, rootNodeId, emittedNodes, budgetedNodes, skippedIntrinsicOperatorIds, unbudgetedExternalLeafIds, unexplored[{reason, fromNodeId, nodeId, depth}], incomplete }`이며 부모는 루트 item이다. `unexplored`는 중단 시점에 실제로 보류된 이웃(첫 보류 이웃 + 남은 frontier)이지 전체 후손 목록이 아니다. 결과 레코드가 0개여도 불완전 여부가 루트에 남으므로, 자식 메타 상속만으로는 사라지던 절단을 규칙이 루트 기준으로 조인할 수 있다.

### 실행 요구사항

- **Bun**과 **git**.
- **Git LFS**: `git.materialize`는 LFS 포인터를 입력 repo의 로컬 object store(`<git-common-dir>/lfs/objects`)에서만 resolve한다 — fetch하거나 repo를 변경하지 않는다. LFS asset이 있는 revision을 다루려면 실행 전에 caller가 자기 repo에서 `git lfs fetch origin <base> <head>` 등으로 object를 미리 받아 둬야 한다. object가 없거나 sha256/size 검증에 실패하면 `unsupported` error로 실패한다.
- **Joern CLI**: `joern`/`joern-parse` 실행 파일이 있는 배포 디렉터리(권장 버전: `v4.0.701` 이상 — `rust2cpg`/`gosrc2cpg` 및 [export.sc](src/providers/analyzer/exporter/export.sc) 호환 기준, JDK 21 필요). TS/JS(`JSSRC`), Rust(`RUST` / `rust2cpg`), Go(`GOLANG` / `gosrc2cpg`) 등 Joern frontend를 지원한다. exporter는 CPG를 record 단위 NDJSON 스트림으로 쓰고 provider도 스트리밍으로 읽는다. 실제 대형 CPG에서 발생한 단일 JSON 직렬화의 JVM 배열 크기 오류를 이 방식으로 해결하고 같은 입력에서 검증했다. 노드·속성·간선을 크기 때문에 잘라내지는 않는다.
- **언어별 툴체인**: `RUST`(`rust2cpg`)는 대상 디렉터리에 `Cargo.toml`과 `PATH` 상의 `cargo`/`rustc`(필요 시 `CARGO_HOME`/`RUSTUP_HOME`)가 필요하고, `GOLANG`(`gosrc2cpg`)은 `go`(필요 시 `GOPATH`/`GOMODCACHE`/`GOROOT`/`GOCACHE`)가 필요하다.
- **JDK 21**: `javaHome`을 주면 `JAVA_HOME` 설정과 `PATH` 앞쪽 추가를 provider가 처리한다.
- **macOS `greadlink`**: Joern 스크립트가 GNU `readlink -f`를 요구한다. GNU multicall 바이너리를 `greadlink`로 symlink하면 applet 이름을 인식하지 못해 동작하지 않는다 — GNU `readlink`을 exec하는 wrapper 스크립트를 만들어 `PATH`에 둔다.
- `JoernAnalyzerProvider`의 `env`는 subprocess 환경 **전체**다 — `process.env`를 상속하지 않으므로 `PATH`, `HOME` 등 필요한 변수를 직접 채운다.
- **Jev credential**: `TYPESAFE_API_KEY` 같은 key를 호출자가 명시 공급한다. 자동 로드 fallback은 없다.

### 예시: domain-logic-leakage 규칙

`rules/domain-logic-leakage.yaml`은 표현·인프라 계층 코드가 자기 계층에 허용된 책임을 넘어 업무 결정을 직접 내리는지 검사한다. `examples/run-domain.ts`가 프로젝트 프로파일을 입력으로 공급하고 DAG를 실행한다.

- 계층별 기준(규칙의 `layerResponsibility` literal 배열 `[{layer, allowed, forbidden}]`에서 `Find`로 주체 계층 항목만 상태에 싣는다):
  - presentation(UI 컴포넌트·페이지·API route·HTTP/tRPC handler·router): 입력 파싱/검증, 인증 배관, application use case/command **하나** 호출, 결과 매핑/렌더링만 허용. 업무 결정(자격·가격·권한·상태 전이), 여러 use case/query를 조합해 업무 흐름을 정하는 것, 업무 단계가 언제 일어날지 정하는 것은 금지. 인증 배관은 프레임워크 요청 신원/멤버십 검사(예: `request.session === null`)뿐이다. 도메인 query 결과(엔티티 존재·소유·상태, 예: `entity === null || entity.ownerId !== tenantId`)를 검사해 다른 use case 호출 여부를 정하는 것은 Forbidden 오류를 던지더라도 use case 조합이다. 도메인 엔티티를 업무 속성으로 걸러 어떤 것이 자격/대상인지 고르는 것(예: 항목 목록을 `!item.isArchived || item.autoPublished`로 필터)은 식 본문 콜백이라도 업무 결정이며 렌더링이 아니다. 허용되는 결과 매핑/렌더링은 형태 변환·표시에 한정한다.
  - infrastructure(repository·adapter): 조회 조건, 매핑, null 처리, 영속화, 전송 허용. 조회·매핑을 넘는 업무 결정 금지.
  - application(use case): 오케스트레이션과 일부 도메인 로직이 정상 책임이므로 판정하지 않는다. `review.excluded`에 `excludedReason`과 함께 남긴다.
  - unknown(프로파일이 분류하지 못한 계층): 판정은 하지만 기준이 없으므로 finding이 되지 않고 항상 `review.uncertain`으로 간다.
  - 입력 형태 검증, 입력 null/missing 검사, 멱등성, 영속화, 직렬화, 로깅은 모든 계층에서 기술적 관심사다.
- `rules/profiles/example-monorepo.yaml`은 모노레포 문서·소스 구조를 근거로 작성한 예시 프로파일이다. 경로 조건과 출처, 문서 근거(`documented`)와 구조 추론(`structural`)을 분리한다. 다른 저장소에는 해당 프로젝트의 프로파일을 명시해야 한다.
- DAG는 프로파일을 적용해 레이어를 분류하고 필터링한다. `domain`과 `excluded`는 각각 `review.domainScope`, `review.excluded`에 남기고, `application`은 `review.excluded`(`excludedReason`)에, 분류하지 못한 항목은 `unknown`으로 검사하면서 `review.unclassified`에도 남긴다. 상태 조립 시 주체 행에 `layer`가 없거나 null이면 오류 대신 `unknown`으로 판정한다(→ uncertain). 전체 프로파일과 적중한 matcher ID는 결과에 보존한다.
- 결정 위치: head 주체 행에 `annotatedSource`(소유 코드 각 줄 앞에 `+ N| `=이번 변경 hunk 안, `  N| `=변경 없음 문맥)를 싣고, 익명 주체에는 `enclosingContext`(가장 가까운 바깥 METHOD의 annotated 소유 코드에서 자른 두 문자열 `[before, after]` — before는 주체 첫 줄까지 앞 8줄, after는 주체 마지막 줄(한 줄 람다면 다음 줄)부터 8줄, 그 사이의 가려진 람다 본문은 싣지 않음. 문맥 전용이고 판단 범위는 주체 자기 코드)를 싣는다. `value.left.head.decisions`에는 **변경 줄에 걸친**(`IntersectsHunks`) 결정 후보만 `{label, lineStart, lineEnd, code, changed}`로 싣는다. 순서는 변경된 소유 CONTROL_STRUCTURE 전부 → 변경된 소유 CALL, 라벨 `d1`..`d20`(`Take` 20). CALL 중 내장 연산은 결정 형태(비교·동등, `logicalAnd`/`logicalOr`/`logicalNot`, `conditional`, `instanceOf` 등)면 후보로 남겨 `.filter((i) => !i.isArchived || …)` 같은 식 본문 조건도 잡고, 비결정 내장 연산(`assignment*`, `fieldAccess`, `indexAccess`, `alloc`/`new`, `spread`, `await`, `formatString`, `cast`, 산술·증감, 리터럴/초기화, iterator 등)만 뺀다. 중첩 함수 호출 지점(`nestedCallSiteIds`)은 별도 주체의 내장 지점이므로 뺀다: Joern이 JS CALL에 한 줄 범위만 주므로 호출의 실제 범위는 `lineStart`부터 놓은 `code` 텍스트로 본다. 그 범위가 relation-`nested` METHOD(`nestedMethods`는 직계 자식만 담지만 더 깊은 METHOD는 늘 어느 직계 자식 안에 있어 그 첫 줄도 함께 감싼다) 첫 줄을 감싸는 호출 K, 그리고 `[K.lineStart, K가 감싼 첫 중첩 METHOD의 lineEnd]` 영역(`nestedCallRegions`) 안에 시작·끝 줄이 모두 드는 호출(체인 receiver, 인자 하위식)이 대상이다. K에서 중첩 METHOD 뒤 꼬리(닫는 괄호, 뒤쪽 인자)는 영역에 넣지 않아 과하게 빼지 않는다. 정수 계산은 연산자만으로 한다(`AnnotateLines`로 줄 번호를 문자열 키로 만들어 `Find`, `MapLine`으로 끝−시작+1). 빠진 호출은 `ownedCalls`의 `nestedCallSite: true`로 남고, 그 호출 자체의 일(중첩 함수가 아닌)이 금지 책임이면 모델은 `unlisted`를 답해 uncertain으로 간다(예: `enqueueTask(...).catch(lambda)`의 `enqueueTask`). 더 있으면 `decisionsTruncated: true`. 변경되지 않은 코드는 annotatedSource 문맥으로만 준다.
- Jev 질문: `ownership`(`forbidden_for_layer`/`allowed_for_layer`/`unknown`, 계층 기준 적용), `change`(`new_or_worsened`/`existing`/`unknown`, `+` 표시 변경 줄의 결정만 신규성 근거), `decision`(`d1`..`d20`=계층 금지 책임이 일어나는 변경 후보 — 업무 흐름을 조합하거나 업무 결과를 고르거나 업무 단계를 수행(업무 엔티티를 만들거나 바꾸는 호출 — 예: `rpcPath`가 있는 mutation, use case/command 호출)하거나 그 시점을 정하는(그 결과로 다음 단계로 진행시키는) 조건·호출, `none`=금지 책임을 지닌 변경 후보 없음(뒤에 업무 단계를 잇지 않는 단일 use case 호출은 기술적), `unlisted`=목록 밖 — 변경 없는 기존 코드·중첩 함수 호출 지점으로 빠진 변경 호출 자체의 일·상한 초과). ownership을 변경 코드 때문에 금지로 답했다면 dN을 고르고 none을 답하지 않는다. 각 기준에는 관측 가능한 증거 문장이 붙는다.
- 익명 함수 짝짓기: Joern의 `<lambda>N` 순번으로 짝짓지 않는다. `fullName`에 `<lambda>`가 있으면 pair 키가 `{file, fullName('<lambda>N'→'<lambda>'), anchor}`이며, anchor는 `LineAnchor(diff.files, file, lineStart, side)`다: 그 쪽 hunk 범위 안의 줄이면 `H<hunk 번호>`, 밖이면 base 줄을 `MapLine`으로 옮긴 head 줄 `L<줄>`, 파일이 추가/삭제면 `null`(짝 없음, headOnly/baseOnly). 한 쪽에서 둘 이상의 주체가 같은 pair 키를 가지면(예: 한 hunk 안의 같은 이름 람다들) 짝짓기가 임의가 되므로 그 그룹 전체를 headOnly/baseOnly로 보낸다(`headAmbigGroups`/`baseAmbigGroups`가 `{key, members, pairKeyAmbiguous: true}` 그룹 모양으로 되돌려 다른 headOnly와 같은 상태 조립을 거친다). 이름 있는 메서드는 `{file, fullName}` 그대로다. base 후보 사전 선택 join도 같은 pair 키 전체로 한다(`baseJoinKeyed`가 base 쪽 키를, `headJoinKeyed`/`headJoinKeys`/`headUniqueKeys`가 유일한 head 키를 만든다). 같은 바깥 함수의 다른 람다는 선택되지 않아 baseOnly로 새지 않는다.
- Jev에는 대상의 소유 코드만 전달한다. head 소유 코드는 `annotatedSource`로 한 번만 보내고(주석을 달 수 없을 때만 원본 `ownedSourceCode`), 저장 레코드에는 `sourceCode`·`ownedSourceCode`·`annotatedSource`가 모두 남는다. 내부 콜백과 그 하위 호출 경로의 본문은 바깥 함수의 판단 입력에서 제외하지만, 화면용 원본 증거에는 남긴다. 호출·분기 메타데이터는 열 정의가 있는 행으로 표현하며, 소유 코드에 이미 있는 내장 연산자 호출은 행을 두지 않는다. 실제 호출의 후보 ID나 코드 본문을 크기 때문에 자르지 않는다.
- 판단 상태는 저장 레코드와 별개다. `head.decisions`에는 `{label, lineStart, lineEnd, changed}`만 보내고, 같은 줄의 코드는 `head.subject.annotatedSource`에서 읽는다. 저장 레코드의 `value.left.head.decisions`에는 UI에 필요한 `code`도 남는다.
  - 멤버의 본문과 다른 변경 파일의 목록은 판단 상태에서 제외한다. 호출 정보, 양쪽 주체의 소유 코드, 주체 파일의 diff와 원본 탐색 증거는 각각 판단 상태와 저장 레코드에 남긴다. 열 정의는 규칙의 `rule.evidenceEncoding`에 있다.
  - 상태가 `maxStateBytes`(68,000바이트)를 초과하면 입력을 자르지 않는다. 실행기는 `review.unjudged`에 항목을 남긴다.
- `headCallees`/`baseCallees`는 `{ relation: callee, maxDepth: 2, maxNodesPerRoot: 100, excludeIntrinsicOperatorStubs: true, budgetMode: excludeExternalLeafStubs, rpc: { kind: trpc, clientFactories: [useTRPC, useTRPCClient], routerFactories: [router] } }`를 쓰고, 각 쪽 coverage를 `traversalCoverage: { head, base }`로 레코드에 싣는다. 멤버에는 `bodyStatus`/`calleeCount`가 붙는다. `rpc`는 tRPC 클라이언트 호출(`trpc.a.b.mutationOptions(...)`, `useMutation(...)` 결과의 `mutateAsync()` 등)의 procedure 경로를 서버 `router({...})` 등록 핸들러에 잇는 callee 후보 엣지를 추가하며(증명 아님), 호출 행에 `rpcPath`가 붙는다. `headSubjects`/`baseSubjects` query에도 같은 `rpc` 옵션을 주어 주체 자신의 `ownedCalls`/`calls` 행에 `rpcPath`를 채운다(엣지는 추가하지 않음). 해석 실패는 coverage `unexplored`(`rpcUnresolved`)와 incomplete로 남아 uncertain으로 간다. factory 이름은 예시 프로젝트의 관례다.
- 결정적 diff 사실 `subjectDiff: { inPureAddition }`를 저장 레코드(`value.left.subjectDiff`)와 판단 상태(`subjectDiff`)에 같은 이름으로 싣는다. pairing과 무관하게 계산하며, 주체 파일의 head hunk 중 `oldLines == 0`이고 `newStart <= subject.lineStart`, `subject.lineEnd < newEnd`인 hunk가 있으면(주체 전체가 순수 추가 안) `true`, 없으면 `false`, 주체 행이나 주체 파일 hunk가 없으면 `null`이다. headOnly 상태에는 `unpairedInChangedHunk`도 싣는다: 모호 키로 억제된 그룹이 아니고(같은 pair 키의 base 주체가 없음) 주체 파일의 head hunk 하나(`newLines > 0`, `oldLines` 무관)가 `[lineStart, lineEnd]`를 모두 담으면 `true`(주체의 모든 줄이 이번 변경으로 쓰임), 모호 그룹이거나 그런 hunk가 없으면 `false`, 계산 불가면 `null`이다. 모델이 추론하던 신규성 대신 diff 사실을 직접 준다.
- 라우팅은 결정적이다. finding = 계층 presentation|infrastructure AND P(ownership=`forbidden_for_layer`) ≥ 0.7 AND (`subjectDiff.inPureAddition` = true 또는 `subjectDiff.unpairedInChangedHunk` = true 또는 P(change=`new_or_worsened`) ≥ 0.7) AND `decisionsTruncated` false AND decision 답이 `head.decisions`의 `changed=true` 항목 라벨. 주체 전체가 순수 추가면 신규성은 diff 사실로 결정되고 소유권·결정 위치 조건만 남는다. 모델 답은 바꾸지 않고 그대로 저장한다. finding이 아니면서 계층·소유권·신규성이 불명확하거나, 결정 위치·소유 코드·탐색 증거가 불완전하거나, 금지 책임이 임계값에 못 미치면 `review.uncertain`에 남는다. `review.uncertain`은 `policyFindings.unmatched`에서 갈라지므로 findings와 서로소다.
  - HEAD 변경 줄만 분석하는 규칙에서 삭제가 보호 장치를 없앨 수 있으면 `review.deletionCoverage`를 연결한다. 실행기는 base 또는 HEAD 경로가 프로파일 범위에 있을 때 이전 hunk 텍스트의 출현 횟수를 양쪽 파일에서 비교한다. 단어 경계를 유지하면서 공백을 정규화하고, 횟수가 줄었거나 비교할 증거가 없으면 `incomplete`에 양쪽 위치를 기록한다. 파일이 삭제된 경우 `baseFile`과 `baseLineStart`/`baseLineEnd`만 실제 줄을 가리킨다.
- 채택하지 않은 축소(각각 거짓 음성 이유):
  - 호출 지점별 후보 상한: 이름 기반 후보 중 실제 구현이 상한 뒤로 밀리면 정책 코드를 보지 못한다.
  - 해석된 간선만 탐색: DI·인터페이스 호출의 실제 구현은 fallback 후보 간선으로만 도달하는 경우가 있다.
  - 도메인 계층에서 탐색 중단: 파일 위치는 의미 경계가 아니며, 도메인 래퍼가 표현 계층 헬퍼·콜백으로 다시 내려갈 수 있다.
  - confidence 임계값으로 버리기: 보지 못한 헬퍼가 정책을 가진 경우에도 모델은 높은 confidence로 delegation을 고를 수 있다. 확률 임계 0.7은 finding 확정에만 쓰고, 미달인 금지 신호는 uncertain으로 보낸다.
  - `maxDepth`/`maxNodesPerRoot` 축소: 도달 가능한 증거가 줄어 누락 위험만 커진다.

```sh
CODICTA_REPO=/path/to/repo \
CODICTA_BASE=<base-revision> \
CODICTA_HEAD=<head-revision> \
CODICTA_PROFILE=/path/to/project-profile.yaml \
TYPESAFE_API_KEY=<key> \
bun run review:domain
```

- 필수 env: `CODICTA_REPO`(git repo 경로), `CODICTA_BASE`, `CODICTA_HEAD`(commit으로 resolve되는 revision), `TYPESAFE_API_KEY`.
- 선택 env: `CODICTA_PROFILE`(프로젝트 프로파일 YAML, 예시 기본값 `rules/profiles/example-monorepo.yaml`), `CODICTA_OUTPUT`(결과 JSON 경로, 기본 `./domain-logic-leakage-result.json`), `JOERN_HOME`/`JOERN_PATH`(Joern CLI 디렉터리 또는 실행 파일 경로), `JAVA_HOME`, `JAVA_MAX_HEAP`(예: `8g`), `TYPESAFE_BASE_URL`(기본 `https://api.typesafe.ai`).
- 예시는 요약만 출력하고 전체 `RunResult` JSON을 `CODICTA_OUTPUT`에 쓴다. `TYPESAFE_API_KEY`가 없으면 실행 전 nonzero로 종료한다.

### 예시: bounded-fan-out 규칙 (Rule A)

`rules/bounded-fan-out.yaml`은 "희소 외부 자원(DB 연결, API rate limit)을 쓰는 동시 fan-out은 batch 전체가 공유하는 limiter로 제한하라"를 검사한다. 프로젝트 이름은 그래프에 없고 `rules/profiles/example-monorepo-fan-out.yaml`의 `matchers`(kind: `excluded`/`resource`/`benign`/`limiterFactory`/`limiterHint`)가 전부 공급한다. 실행: `CODICTA_RULE=rules/bounded-fan-out.yaml CODICTA_PROFILE=rules/profiles/example-monorepo-fan-out.yaml bun examples/run-domain.ts` (입력 `repo`/`base`/`head`/`profile`/`matchers`).

- **site (구조)**: owner METHOD가 head diff와 겹치는(base는 변경 파일 안의) `Promise.all|allSettled|any|race`/`forEach` CALL. owner의 `ownedCalls` 행으로 형태를 가린다 — `map`(인자가 `.map|flatMap(cb)` 호출이거나 같은 METHOD에서 그 호출에 바인딩된 식별자), `accum`(인자 식별자에 루프 안 `push|unshift`), `forEach`(콜백 `isAsync`가 true일 때만 fan-out; false면 excluded, null이면 uncertain), `unresolved`(인자 식별자 바인딩 불명 → uncertain), `notFanOut`(그 외 → excluded).
- **per-item 루트**: map/forEach 콜백 METHOD; accum은 push된 호출의 내부 callee·lambda 인자, 또는 push된 호출이 limiter 호출(`limit(() => work())`, `limit`의 `calleeBinding.callName`이 `limiterFactory`)이면 그 lambda. site당 최대 8개(slot compose 8개 + union); 초과·미해결 루트는 불완전 근거.
- **탐색**: 루트마다 `traverse callee`(`maxDepth` 4, `maxNodesPerRoot` 80, `followNestedMethods`, `resolveReceiverBindings`) — 내부 lambda와 `new X()`에 바인딩된 receiver의 `X:<method>`까지 따라간다. 도달 METHOD의 비연산자 호출 행마다 루트→행 경로(`path`)를 붙인다.
- **limiter (구조)**: 경로가 `passedAs.calleeBinding.callName`이 `limiterFactory`인 lambda를 지나고, 그 바인딩이 per-item 작업 METHOD 밖에서, site를 감싸지 않는 루프 밖에서 만들어졌으면 `shared`(제한됨). 팩토리 바인딩이지만 그 조건을 못 채우면 `perItem`(무제한으로 셈). 이름만 limiter 같은(`limiterHint`) 래퍼는 `wrapped` — 제한으로도 무제한으로도 세지 않고 uncertain.
- **자원**: `callGlob`(`<receiver>.<name>`)·`fullNameGlob`(Joern 타입 해석 `methodFullName`, 예: `**PrismaClient**`, `@anthropic-ai/sdk:**`)에 걸리면 자원 호출. 자원·benign·limiter 호출·내부(탐색되는) 호출이 아닌 행은 목록 밖 호출이며, 공유 limiter 없이 도달하면 Jev `resource` 질문 대상이다.
- **cap**: map 컬렉션 식이나 그 바인딩에 `.slice(`/`take:`가 보이거나, 같은 파일에 스키마 상한 후보가 있으면 Jev `cap` 질문(상한이 하위 자원 한도 이하인지). 스키마 상한 후보(구조): head site 파일의 METHOD(`:program` 포함) `ownedCalls` 중 `callName`이 `max`/`length`, 첫 인자가 literal, receiver가 `Math`가 아니고 `propertyKey`(그 호출을 값으로 품은 객체 리터럴 속성 키)가 있는 행으로, 키가 컬렉션 식별자와 같거나 컬렉션·바인딩 식에 `.<key>`로 읽히면 후보가 된다(예: `z.object({ query: z.array(...).max(5) })`와 `[...new Set(input.query)]`). 이름 연결은 증명이 아니므로 그 스키마가 이 컬렉션의 입력을 실제로 검증하는지와 한도 이하인지를 Jev가 판정한다(`capEvidence.schemaCaps`). 다른 파일의 스키마는 찾지 않는다.
- **신규성 (diff 사실 우선)**: 파일 추가, owner 전체가 순수 추가 hunk, 짝 base site 없음+site 범위 변경 → new. `{headPath, callName, LineAnchor}` 키로 짝지은 base site가 하나이고 head의 무제한 호출이 모두 base에서도 무제한이면 existing(clean — 기존 위반은 finding 아님), 하나라도 base에서 제한되었거나 없었으면 new — base site가 이미 무제한 자원 fan-out이면 `worsened`로 finding이며 이유에 추가된 호출을 적는다. 단 candidate만 바뀐 경우(나열된 자원 호출 동일)는 Jev resource가 그 호출의 자원 소비를 확정할 때만 worsened — 0.7 미만이면 uncertain, 비자원으로 확정되면 existing. 짝이 없고 site가 변경되지 않았거나 짝이 여럿이면 Jev `change` 질문.
- **Jev**: `resource`/`cap`/`change`가 하나라도 필요한 site만 한 번 호출(질문마다 `not_applicable` 선택지, 상태에 `asked` 플래그). 답은 그대로 `report.answers`에 남는다.
- **라우팅**: finding = (공유 limiter 없이 도달한 자원 호출이 구조로 확인되거나 P(resource=consumes_scarce) ≥ 0.7) ∧ cap 예외 불성립(질문 안 함 또는 P(exceeds_or_unbounded) ≥ 0.7) ∧ (신규 new·worsened 사실 또는 P(new_or_worsened) ≥ 0.7). clean = cap 예외(P(within_limit) ≥ 0.7), 사실로 existing, 또는 자원 미도달(목록 밖 호출 없음 또는 P(none_scarce) ≥ 0.7)이면서 근거 완전·`wrapped` 없음. excluded = 경로 제외·`notFanOut`·동기 forEach. 나머지(확률 < 0.7, Jev 실패, 탐색 불완전, 미해결 형태)는 모두 uncertain.
- **출력** `review`: `records`(head site 전부), `findings`, `uncertain`, `clean`, `excluded`. 모든 항목의 `report`는 `{ ruleId, bucket, file, lineStart, lineEnd, subject(owner fullName), siteCode(≤1200자), clause: "A", reasons(한국어 문장), evidence[{label,text}], answers, headLink{file,line} }`이고, `facts`(판단에 쓴 전체 사실)와 `jev{status, usage}`가 함께 있다. `diagnostics.itemErrors`는 route된 item 오류.

### 예시: prisma-error-handling 규칙 (Rule B)

`rules/prisma-error-handling.yaml`은 데이터베이스 및 오류 처리 규칙(P2025·P2002 는 예상된 동시성 오류 — 코드로 좁혀 잡고, blanket catch 금지, 동기 사용자 쓰기에서 P2025 를 삼키지 말 것, cause 체인은 `causeChain()`으로만 순회, 잡은 오류로 새 오류를 만들면 `cause` 전달, 구조화된 판별자로 분류 — 상태 숫자만·메시지 텍스트 금지)을 검사한다. 프로젝트 지식은 모두 `rules/profiles/example-monorepo-errors.yaml`의 `matchers`(kind: `path`(class `excluded`/`background`/`request`)·`prismaCall`·`prismaWrite`·`prismaRead`·`opaqueCall`·`prismaErrorClass`·`causeChainDef`·`errorClass`·`nonErrorClass`)에 있고, 그래프의 리터럴은 규칙 의미(P2025/P2002, JS 문자열·컬렉션 메서드 이름, 오류 파라미터 이름, `causeChain`)뿐이다. 실행: `CODICTA_RULE=rules/prisma-error-handling.yaml CODICTA_PROFILE=rules/profiles/example-monorepo-errors.yaml bun examples/run-domain.ts` (입력 `repo`/`base`/`head`/`profile`/`matchers`).

- **clause**: B1(repo 전역) try 본문이 Prisma 에 도달하는데 모든 경로에서 삼키고 P2025/P2002 코드로 좁히지 않는 catch. B2(repo 전역) 동기 사용자 쓰기(tRPC/oRPC procedure·HTTP route·server action)에서 P2025 삼킴 — 웹훅·워커·cron 은 B2 아님(B1 만). B3 메시지 텍스트 분류(최후 fallback 포함) 또는 상태 숫자만으로 분류. B4 잡은 오류로 새 오류를 만들며 `cause` 누락. B5 `causeChain`이 base 에 있을 때 수동 `.cause` 순회. B6 code/type/typed field 판별이 최상위 오류만 봄(`causeChain()` 호출도 수동 순회도 없음) — 단 B1 이 요구하는 P2025/P2002 좁히기(그 `instanceof PrismaClientKnownRequestError` guard 포함)는 제외하고, `instanceof` 판별 대상이 모두 profile `nonErrorClass`(fetch Response 등 Error 아닌 타입)면 B6 자체가 면제(Error 가 아닌 타입은 cause 체인이 없다). 어느 목록에도 없는 클래스는 Jev `classIsError`가 Error 서브클래스 여부를 정한다(P < 0.7 → uncertain). B3–B6 은 분류 코드(오류 값을 판별해 처리를 고르는 catch·함수)에만 적용.
- **site (구조)**: `CONTROL_STRUCTURE CATCH`와 `.catch(h)`/`.then(ok, h)` CALL 을 소유 METHOD 에 `fields.methodId`로 join 해 `catchClauses` 행을 찾는다(핸들러 없는 `.then`은 탈락). 분류 함수 site 는 오류 이름 파라미터(`e`/`err`/`error`/`…Error` 등)의 `METHOD.paramUses` 중 판별 사용(`instanceof`, 리터럴 비교, `includes`/`has`/`test` 등)이 있거나 `causeWalks`가 있는 METHOD(`.catch`/`.then` 핸들러로 넘겨진 METHOD 는 promise site 에서 판단). `typeof`·null 비교는 shape guard 라 판별로 세지 않는다. 판별이 `instanceof`뿐이고 조건부 rethrow 도 없는 site 는 경계 사례라 Jev `classifies`가 분류 코드인지 정한다.
- **Prisma 도달**: try 본문 CALL(`tryCallIds`)이 profile `prismaCall` 모양(`methodFullName`/receiver)이면서 Prisma 메서드 이름이면 직접 도달. 소유 METHOD 에서 `traverse callee`(`maxDepth` 3, `maxNodesPerRoot` 150)한 멤버 중 첫 hop(`path[1]`)이 그 try 호출의 `candidateIds`인 것만 경유 도달로 센다. `opaqueCall`(workspace 패키지·타입 불명 receiver) 호출이나 잘린 탐색은 불완전 근거 → blanket swallow 면 B1 uncertain.
- **공유 판정 체인**: head·base site 를 `side` 필드만 다른 채 같은 compose 체인(`facts1`–`facts4`, `siteEval`, `siteSig`)에 흘려 clause 상태(`violation`/`uncertain`/`clean`/`na`/`judge`)와 trigger 서명(줄 번호 없는 사실 원문)을 만든다.
- **신규성 (diff 사실 우선)**: head site 는 범위(try..catch 또는 호출 줄..중첩 핸들러)가 hunk 와 겹칠 때만 판단한다. header 줄(catch 줄·`.catch` 호출 줄·함수 시작)이 바뀌었으면 new. 아니면 `{headPath, 정규화 fullName, kind, LineAnchor}`로 base site 와 짝짓고 clause 서명이 같으면 existing(→ `excluded`, "base 에 동일 위반"), 다르면 new. 짝이 없으면 ambiguous(→ uncertain, finding 아님).
- **Jev (의미 질문만)**: `syncUserWrite`(경로 분류 unknown 인 B2 후보), `p2025Swallowed`(좁혔지만 throw 가 있는 B2 후보의 P2025 경로), `statusDiscriminator`(상태 숫자가 raw Response 의 구조 판별자인지), `causeForwarded`(`{ cause }` 없는 생성자가 위치 인자로 cause 를 받는지), `unwrapped`(분류 함수 파라미터가 이미 체인에서 꺼낸 값인지), `classifies`(위 경계 site), `classIsError`(profile `errorClass`/`nonErrorClass` 어디에도 없는 `instanceof` 대상이 cause 체인을 가질 수 있는 Error 서브클래스인지). 신규가 아닌 clause 는 묻지 않는다. 필요한 site 만 한 번 호출하고 질문마다 `not_applicable`을 둔다. 답은 `report.answers`에 그대로 남고 P ≥ 0.7 만 결정하며, 나머지·호출 실패는 uncertain.
- **출력** `review`: `records`(범위 안 head site 전부), `findings`, `uncertain`, `excluded`(경로 제외·기존 위반), `clean`. `report`는 `{ ruleId, bucket, file, lineStart, lineEnd, subject, siteCode(≤1200자), clause(B1–B6, 여러 개면 가장 앞 번호), reasons(한국어), evidence[{label,text}], answers, headLink }`이고, `rows`(clause 별 상태·신규성), `head`/`base` 사실, `jevUsage`가 함께 있다. `diagnostics.itemErrors`는 route된 item 오류.

### 결과 뷰어

`scripts/review-viewer/`는 사람이 남긴 리뷰 지적과 DAG 결과를 대조해 보여 주는 읽기 전용 Bun 서버다(의존성 없음, GET/HEAD만 허용). 입력은 `--artifacts` 디렉터리의 `index.json`(PR·리뷰 코멘트·대조 결과)과 거기서 SHA-256으로 묶인 `RunResult` 파일이다.

```sh
bun run review:viewer -- --artifacts /path/to/artifacts   # http://127.0.0.1:8088/
```

홈은 PR 표 하나와 한 줄 요약(리뷰 지적 중 finding·검토 필요·놓침·대상 아님, DAG만 찾은 finding)만 보여 준다. PR 화면은 리뷰 지적, DAG만 찾은 finding, 나머지(접힘) 세 부분이고, 카드를 누르면 코드·판단 확률·검토 필요 사유·계층 근거·헬퍼 탐색을 펼친다. 모델 확률은 표시만 하고 바꾸지 않는다.

자세한 실행·접속·해석 주의 사항은 [scripts/review-viewer/README.md](scripts/review-viewer/README.md)를 참조한다.

### Artifact lifecycle

`analyzer.build`와 `git.materialize`가 만든 artifact는 그 run 안에서만 유효하다. run 종료 시 runtime이 Joern 프로세스·provider 임시 디렉터리·snapshot 디렉터리를 정리한다. 입력 repo의 checkout/branch/index/`.git` metadata는 변경하지 않는다. run 간 cache나 artifact 재사용은 없다.

## Help shape Codicta

Have an architectural rule your team keeps explaining in code review? Share the rule, a representative code example, and why the distinction matters to your project. Examples of acceptable changes, violations, and ambiguous cases are especially useful for shaping the analysis.
