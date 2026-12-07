#!/usr/bin/env bun
/*
 * Codicta 리뷰 대조 뷰어 — 리뷰 지적 대비 DAG 결과를 보는 읽기 전용 zero-dependency Bun 서버.
 *
 *   bun scripts/review-viewer/server.ts --artifacts DIR [--host 127.0.0.1] [--port 8088]
 *
 * - GET/HEAD만 허용한다. 쓰기·subprocess·외부 네트워크 호출이 없다.
 * - 규칙 파일은 index.json의 rule.path와 실행별 ruleFile.path에서만 읽는다(저장소 루트 기준).
 *   GET /api/dag[?rule=<ruleId>], /api/runs/:id/dag 지원.
 *   요청 경로는 파일 시스템 경로로 쓰지 않는다.
 * - resultFile은 전체 바이트 SHA-256이 resultSha256과 같을 때만 연결한다.
 * - index.json 또는 연결된 결과 파일의 스키마가 깨져 있으면 문제 목록과 함께 시작을 실패한다.
 * - 문장은 필드에서 결정적으로 만든다. 모델 확률은 반올림 표시만 하고 바꾸지 않는다.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MISSING, OperandError, evaluateOperand } from '../../src/operand/index';

/* ------------------------------ 설정 ------------------------------ */

const VIEWER_DIR = fileURLToPath(new URL('.', import.meta.url));
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 8088;
const INDEX_FILE = 'index.json';

// index.json rule.path는 저장소 루트 기준 상대 경로다(이 파일의 ../..가 루트).
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

const STATIC_FILES: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
};

/* -------------------------- 검증 유틸리티 -------------------------- */

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function isStr(v: unknown): v is string {
  return typeof v === 'string';
}
function isNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}
function isBool(v: unknown): v is boolean {
  return typeof v === 'boolean';
}
function isArr(v: unknown): v is readonly unknown[] {
  return Array.isArray(v);
}
function typeName(v: unknown): string {
  if (v === null) return 'null';
  return Array.isArray(v) ? 'array' : typeof v;
}

function reqStr(o: Record<string, unknown>, key: string, where: string, problems: string[]): string {
  const v = o[key];
  if (isStr(v)) return v;
  problems.push(`${where}.${key}: string이어야 함 (got ${typeName(v)})`);
  return '';
}
function optStr(o: Record<string, unknown>, key: string, where: string, problems: string[]): string | null {
  const v = o[key];
  if (v === undefined || v === null) return null;
  if (isStr(v)) return v;
  problems.push(`${where}.${key}: string|null이어야 함 (got ${typeName(v)})`);
  return null;
}
function reqNum(o: Record<string, unknown>, key: string, where: string, problems: string[]): number {
  const v = o[key];
  if (isNum(v)) return v;
  problems.push(`${where}.${key}: number여야 함 (got ${typeName(v)})`);
  return 0;
}
function optNum(o: Record<string, unknown>, key: string, where: string, problems: string[]): number | null {
  const v = o[key];
  if (v === undefined || v === null) return null;
  if (isNum(v)) return v;
  problems.push(`${where}.${key}: number|null이어야 함 (got ${typeName(v)})`);
  return null;
}
function optBool(o: Record<string, unknown>, key: string, where: string, problems: string[]): boolean {
  const v = o[key];
  if (v === undefined || v === null) return false;
  if (isBool(v)) return v;
  problems.push(`${where}.${key}: boolean이어야 함 (got ${typeName(v)})`);
  return false;
}
function reqObj(v: unknown, where: string, problems: string[]): Record<string, unknown> | null {
  if (isObj(v)) return v;
  problems.push(`${where}: object여야 함 (got ${typeName(v)})`);
  return null;
}
function optObj(v: unknown, where: string, problems: string[]): Record<string, unknown> | null {
  if (v === undefined || v === null) return null;
  if (isObj(v)) return v;
  problems.push(`${where}: object|null이어야 함 (got ${typeName(v)})`);
  return null;
}
function reqArr(v: unknown, where: string, problems: string[]): readonly unknown[] {
  if (isArr(v)) return v;
  problems.push(`${where}: array여야 함 (got ${typeName(v)})`);
  return [];
}
function strArr(v: unknown, where: string, problems: string[]): readonly string[] {
  const arr = reqArr(v, where, problems);
  const out: string[] = [];
  for (let i = 0; i < arr.length; i += 1) {
    const item = arr[i];
    if (isStr(item)) out.push(item);
    else problems.push(`${where}[${i}]: string이어야 함`);
  }
  return out;
}
function numMap(v: unknown, where: string, problems: string[]): Record<string, number> {
  const o = optObj(v, where, problems);
  const out: Record<string, number> = {};
  if (!o) return out;
  for (const [k, val] of Object.entries(o)) {
    if (isNum(val)) out[k] = val;
    else problems.push(`${where}.${k}: number여야 함`);
  }
  return out;
}

/* ------------------------------ index.json ------------------------------ */

const OUTCOMES = ['finding', 'uncertain', 'clean', 'not_judged', 'not_covered'] as const;
type Outcome = (typeof OUTCOMES)[number];
const RUN_STATUSES = ['completed', 'aborted', 'failed'] as const;
type RunStatus = (typeof RUN_STATUSES)[number];

function isOutcome(v: unknown): v is Outcome {
  return OUTCOMES.some((o) => o === v);
}
function isRunStatus(v: unknown): v is RunStatus {
  return RUN_STATUSES.some((s) => s === v);
}

interface Cost {
  readonly jevCalls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly usd: number;
}

interface ReviewComment {
  readonly id: string;
  readonly url: string;
  readonly body: string;
  readonly createdAt: string;
  readonly path: string | null;
  readonly line: number | null;
  readonly startLine: number | null;
  readonly outcome: Outcome;
  readonly recordKeys: readonly string[];
  readonly note: string | null;
}

interface RunEntry {
  readonly id: string;
  readonly pr: number;
  readonly title: string;
  readonly url: string;
  readonly author: string;
  readonly base: string;
  readonly head: string;
  readonly resultFile: string | null;
  readonly resultSha256: string | null;
  readonly status: RunStatus;
  readonly error: string | null;
  readonly cost: Cost | null;
  readonly reviewComments: readonly ReviewComment[];
  readonly recordNotes: Readonly<Record<string, string>> | null;
  // 선택 필드(함께 있거나 함께 없어야 함). 없으면 최상위 rule이 이 실행의 규칙이다.
  readonly ruleId: string | null;
  readonly ruleFile: RuleFileRef | null;
}

// index.json 실행별 규칙 참조: 최상위 rule의 {path, sha256}에 id만 뺀 형태.
interface RuleFileRef {
  readonly path: string;
  readonly sha256: string;
}

interface IndexFile {
  readonly generatedAt: string;
  readonly rule: { readonly id: string; readonly path: string; readonly sha256: string };
  readonly reviewer: string;
  readonly runs: readonly RunEntry[];
}

// index.json의 필수 키는 값이 null이어도 존재해야 한다(계약상 `T | null`).
function nullableStr(o: Record<string, unknown>, key: string, where: string, problems: string[]): string | null {
  if (!(key in o)) {
    problems.push(`${where}.${key}: 키가 없음 (string|null)`);
    return null;
  }
  return optStr(o, key, where, problems);
}
function nullableNum(o: Record<string, unknown>, key: string, where: string, problems: string[]): number | null {
  if (!(key in o)) {
    problems.push(`${where}.${key}: 키가 없음 (number|null)`);
    return null;
  }
  return optNum(o, key, where, problems);
}

// 결과 파일명: 같은 디렉터리의 순수 파일명만 허용한다.
function isSafeFileName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && name !== INDEX_FILE && !name.includes('..');
}

function parseCost(v: unknown, where: string, problems: string[]): Cost | null {
  if (v === null) return null;
  const o = reqObj(v, where, problems);
  if (!o) return null;
  return {
    jevCalls: reqNum(o, 'jevCalls', where, problems),
    inputTokens: reqNum(o, 'inputTokens', where, problems),
    outputTokens: reqNum(o, 'outputTokens', where, problems),
    usd: reqNum(o, 'usd', where, problems),
  };
}

function parseComment(v: unknown, where: string, problems: string[]): ReviewComment | null {
  const o = reqObj(v, where, problems);
  if (!o) return null;
  const outcomeRaw = o.outcome;
  let outcome: Outcome = 'not_covered';
  if (isOutcome(outcomeRaw)) outcome = outcomeRaw;
  else problems.push(`${where}.outcome: ${OUTCOMES.join('|')} 중 하나여야 함 (got ${JSON.stringify(outcomeRaw)})`);
  const url = reqStr(o, 'url', where, problems);
  if (url.length > 0 && !url.startsWith('https://github.com/')) problems.push(`${where}.url: https://github.com/ URL이어야 함`);
  return {
    id: reqStr(o, 'id', where, problems),
    url,
    body: reqStr(o, 'body', where, problems),
    createdAt: reqStr(o, 'createdAt', where, problems),
    path: nullableStr(o, 'path', where, problems),
    line: nullableNum(o, 'line', where, problems),
    startLine: nullableNum(o, 'startLine', where, problems),
    outcome,
    recordKeys: strArr(o.recordKeys, `${where}.recordKeys`, problems),
    note: nullableStr(o, 'note', where, problems),
  };
}

function parseRunEntry(v: unknown, where: string, problems: string[]): RunEntry | null {
  const o = reqObj(v, where, problems);
  if (!o) return null;
  const id = reqStr(o, 'id', where, problems);
  if (id.length > 0 && !/^[A-Za-z0-9_-]+$/.test(id)) problems.push(`${where}.id: [A-Za-z0-9_-]만 허용`);
  const statusRaw = o.status;
  let status: RunStatus = 'failed';
  if (isRunStatus(statusRaw)) status = statusRaw;
  else problems.push(`${where}.status: ${RUN_STATUSES.join('|')} 중 하나여야 함 (got ${JSON.stringify(statusRaw)})`);
  const resultFile = nullableStr(o, 'resultFile', where, problems);
  if (resultFile !== null && !isSafeFileName(resultFile)) {
    problems.push(`${where}.resultFile: 같은 디렉터리의 파일명만 허용 (got ${JSON.stringify(resultFile)})`);
  }
  const resultSha256 = nullableStr(o, 'resultSha256', where, problems);
  if (resultSha256 !== null && !/^[0-9a-f]{64}$/.test(resultSha256)) {
    problems.push(`${where}.resultSha256: 소문자 SHA-256 hex여야 함`);
  }
  if ((resultFile === null) !== (resultSha256 === null)) {
    problems.push(`${where}: resultFile과 resultSha256은 함께 있거나 함께 null이어야 함`);
  }
  if (!('cost' in o)) problems.push(`${where}.cost: 키가 없음 (object|null)`);
  const rawComments = reqArr(o.reviewComments, `${where}.reviewComments`, problems);
  const reviewComments: ReviewComment[] = [];
  for (let i = 0; i < rawComments.length; i += 1) {
    const c = parseComment(rawComments[i], `${where}.reviewComments[${i}]`, problems);
    if (c) reviewComments.push(c);
  }
  let recordNotes: Record<string, string> | null = null;
  const rawNotes = o.recordNotes;
  if (rawNotes !== undefined && rawNotes !== null) {
    const no = reqObj(rawNotes, `${where}.recordNotes`, problems);
    if (no) {
      recordNotes = {};
      for (const [k, v] of Object.entries(no)) {
        if (isStr(v) && v.trim().length > 0) recordNotes[k] = v;
        else problems.push(`${where}.recordNotes.${k}: 비어있지 않은 string이어야 함`);
      }
    }
  }
  let ruleId: string | null = null;
  let ruleFile: RuleFileRef | null = null;
  if (o.ruleId !== undefined && o.ruleId !== null) {
    ruleId = reqStr(o, 'ruleId', where, problems);
  }
  if (o.ruleFile !== undefined && o.ruleFile !== null) {
    const fo = reqObj(o.ruleFile, `${where}.ruleFile`, problems);
    if (fo) {
      ruleFile = {
        path: reqStr(fo, 'path', `${where}.ruleFile`, problems),
        sha256: reqStr(fo, 'sha256', `${where}.ruleFile`, problems),
      };
      if (!/^[0-9a-f]{64}$/.test(ruleFile.sha256)) problems.push(`${where}.ruleFile.sha256: 소문자 SHA-256 hex여야 함`);
    }
  }
  if ((ruleId === null) !== (ruleFile === null)) {
    problems.push(`${where}: ruleId와 ruleFile은 함께 있거나 함께 null이어야 함`);
  }

  return {
    id,
    pr: reqNum(o, 'pr', where, problems),
    title: reqStr(o, 'title', where, problems),
    url: reqStr(o, 'url', where, problems),
    author: reqStr(o, 'author', where, problems),
    base: reqStr(o, 'base', where, problems),
    head: reqStr(o, 'head', where, problems),
    resultFile,
    resultSha256,
    status,
    error: nullableStr(o, 'error', where, problems),
    cost: 'cost' in o ? parseCost(o.cost, `${where}.cost`, problems) : null,
    reviewComments,
    recordNotes,
    ruleId,
    ruleFile,
  };
}

function parseIndex(root: unknown, problems: string[]): IndexFile | null {
  const o = reqObj(root, INDEX_FILE, problems);
  if (!o) return null;
  const ruleObj = reqObj(o.rule, `${INDEX_FILE}.rule`, problems);
  const rule = ruleObj
    ? {
        id: reqStr(ruleObj, 'id', `${INDEX_FILE}.rule`, problems),
        path: reqStr(ruleObj, 'path', `${INDEX_FILE}.rule`, problems),
        sha256: reqStr(ruleObj, 'sha256', `${INDEX_FILE}.rule`, problems),
      }
    : { id: '', path: '', sha256: '' };
  const rawRuns = reqArr(o.runs, `${INDEX_FILE}.runs`, problems);
  const runs: RunEntry[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < rawRuns.length; i += 1) {
    const run = parseRunEntry(rawRuns[i], `${INDEX_FILE}.runs[${i}]`, problems);
    if (!run) continue;
    if (seen.has(run.id)) problems.push(`${INDEX_FILE}.runs[${i}].id: 중복 id ${run.id}`);
    seen.add(run.id);
    runs.push(run);
  }
  return {
    generatedAt: reqStr(o, 'generatedAt', INDEX_FILE, problems),
    rule,
    reviewer: reqStr(o, 'reviewer', INDEX_FILE, problems),
    runs,
  };
}

/* --------------------------- 규칙 DAG 로딩 --------------------------- */

interface DagPortRef {
  readonly node: string;
  readonly port: string;
}

interface DagEdgeView {
  readonly from: DagPortRef;
  readonly to: DagPortRef;
}

// 원본 YAML에서 잘라낸 노드 블록(앞의 주석 줄 포함). startLine/endLine은 1-base inclusive.
interface YamlSourceBlock {
  readonly startLine: number;
  readonly endLine: number;
  readonly text: string;
}

interface DagNodeView {
  readonly id: string;
  readonly type: string;
  readonly onError: string | null;
  readonly config: unknown;
  readonly yamlSource: YamlSourceBlock | null;
}

interface DagField {
  readonly name: string;
  readonly operand: unknown;
}

interface RuleDag {
  readonly inputs: Record<string, unknown>;
  readonly nodes: readonly DagNodeView[];
  readonly edges: readonly DagEdgeView[];
  readonly judgeStatesFields: readonly DagField[];
}

interface LoadedDag {
  readonly rule: { readonly id: string; readonly path: string; readonly sha256: string };
  readonly ruleMismatch: boolean | null;
  readonly problems: readonly string[];
  readonly dag: RuleDag | null;
}

// 'nodeId.port' 엔드포인트. id와 port는 모두 '.'를 포함하지 않는다(NAME_PATTERN).
function portRef(v: unknown, where: string, problems: string[]): DagPortRef | null {
  if (!isStr(v)) {
    problems.push(`${where}: 'nodeId.port' 문자열이어야 함`);
    return null;
  }
  const at = v.indexOf('.');
  if (at <= 0 || at !== v.lastIndexOf('.') || at === v.length - 1) {
    problems.push(`${where}: 'nodeId.port' 형식이 아님 (got ${JSON.stringify(v)})`);
    return null;
  }
  return { node: v.slice(0, at), port: v.slice(at + 1) };
}

// 노드 id 정의 라벨 집합(`  - id: x` 또는 `  - { id: x }`)과 앞 주석을 잘라낸다.
function nodeBlocks(text: string): ReadonlyMap<string, YamlSourceBlock> {
  const lines = text.split('\n');
  const nodesAt = lines.findIndex((l) => /^nodes\s*:/.test(l));
  if (nodesAt < 0) return new Map();
  let sectionEnd = lines.length;
  for (let i = nodesAt + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (line.length > 0 && !/^\s/.test(line)) {
      sectionEnd = i;
      break;
    }
  }
  const itemLine = /^ {2}- *\{? *id *:/;
  const items: number[] = [];
  for (let i = nodesAt + 1; i < sectionEnd; i += 1) {
    if (itemLine.test(lines[i] ?? '')) items.push(i);
  }
  // 블록 시작: '- id' 줄 위로 올라가며 바로 앞의 주석 그룹(주석 사이의 빈 줄 포함)을 붙인다.
  const startOf = (at: number): number => {
    let s = at;
    for (let i = at - 1; i > nodesAt; i -= 1) {
      const t = (lines[i] ?? '').trim();
      if (t.startsWith('#') || t.length === 0) s = i;
      else break;
    }
    while (s < at && (lines[s] ?? '').trim().length === 0) s += 1;
    return s;
  };
  const blocks = new Map<string, YamlSourceBlock>();
  for (let k = 0; k < items.length; k += 1) {
    const at = items[k] ?? 0;
    const m = /^ {2}- *\{? *id *: *([^\s,}]+)/.exec(lines[at] ?? '');
    const id = m?.[1];
    if (id === undefined || id.length === 0 || blocks.has(id)) continue;
    const start = startOf(at);
    let end = k + 1 < items.length ? startOf(items[k + 1] ?? 0) : sectionEnd;
    while (end > at + 1 && (lines[end - 1] ?? '').trim().length === 0) end -= 1;
    blocks.set(id, { startLine: start + 1, endLine: end, text: lines.slice(start, end).join('\n') });
  }
  return blocks;
}

function buildDag(text: string, doc: unknown, where: string, problems: string[]): RuleDag | null {
  const o = reqObj(doc, where, problems);
  if (!o) return null;
  const inputsObj = reqObj(o.inputs, `${where}.inputs`, problems);
  const inputs: Record<string, unknown> = inputsObj ? { ...inputsObj } : {};
  const rawNodes = reqArr(o.nodes, `${where}.nodes`, problems);
  const rawEdges = reqArr(o.edges, `${where}.edges`, problems);
  if (!inputsObj || problems.length > 0) return null;

  const blocks = nodeBlocks(text);
  const nodes: DagNodeView[] = [];
  const ids = new Set<string>();
  for (let i = 0; i < rawNodes.length; i += 1) {
    const w = `${where}.nodes[${i}]`;
    const n = reqObj(rawNodes[i], w, problems);
    if (!n) continue;
    const before = problems.length;
    const id = reqStr(n, 'id', w, problems);
    const type = reqStr(n, 'type', w, problems);
    let onError: string | null = null;
    if (n.onError !== undefined) {
      if (n.onError === 'abort' || n.onError === 'route') onError = n.onError;
      else problems.push(`${w}.onError: 'abort'|'route'여야 함`);
    }
    if (problems.length > before) continue;
    if (ids.has(id)) {
      problems.push(`${w}.id: 중복 id ${id}`);
      continue;
    }
    ids.add(id);
    nodes.push({
      id,
      type,
      onError,
      config: 'config' in n ? n.config : {},
      yamlSource: blocks.get(id) ?? null,
    });
  }

  const edges: DagEdgeView[] = [];
  for (let i = 0; i < rawEdges.length; i += 1) {
    const w = `${where}.edges[${i}]`;
    const e = reqObj(rawEdges[i], w, problems);
    if (!e) continue;
    const before = problems.length;
    const from = portRef(e.from, `${w}.from`, problems);
    const to = portRef(e.to, `${w}.to`, problems);
    if (problems.length > before || !from || !to) continue;
    if (!ids.has(from.node)) problems.push(`${w}.from: 알 수 없는 노드 '${from.node}'`);
    if (!ids.has(to.node)) problems.push(`${w}.to: 알 수 없는 노드 '${to.node}'`);
    edges.push({ from, to });
  }

  let judgeStatesFields: DagField[] = [];
  const js = nodes.find((n) => n.id === 'judgeStates');
  if (js && isObj(js.config) && isObj(js.config.fields)) {
    judgeStatesFields = Object.entries(js.config.fields).map(([name, operand]) => ({ name, operand }));
  }
  return { inputs, nodes, edges, judgeStatesFields };
}

// index.json의 rule.path를 저장소 루트 기준으로 읽어 Bun.YAML로 파싱한다.
// 파일 문제는 시작을 막지 않고 problems로 보고한다. sha256 불일치는 경고(ruleMismatch)일 뿐 DAG는 그대로 반환한다.
// ruleMismatch: 파일을 읽지 못하면 null(비교 불가).
function loadDag(rule: IndexFile['rule']): LoadedDag {
  const problems: string[] = [];
  const abs = resolve(REPO_ROOT, rule.path);
  if (!abs.startsWith(REPO_ROOT)) {
    problems.push(`rule.path '${rule.path}': 저장소 루트를 벗어남`);
    return { rule, ruleMismatch: null, problems, dag: null };
  }
  let bytes: Buffer;
  try {
    bytes = readFileSync(abs);
  } catch (err) {
    problems.push(`${rule.path}: 읽기 실패 (${err instanceof Error ? err.message : String(err)})`);
    return { rule, ruleMismatch: null, problems, dag: null };
  }
  const ruleMismatch = createHash('sha256').update(bytes).digest('hex') !== rule.sha256;
  const text = bytes.toString('utf8');
  let doc: unknown;
  try {
    doc = Bun.YAML.parse(text);
  } catch (err) {
    problems.push(`${rule.path}: YAML 파싱 실패 (${err instanceof Error ? err.message : String(err)})`);
    return { rule, ruleMismatch, problems, dag: null };
  }
  return { rule, ruleMismatch, problems, dag: buildDag(text, doc, rule.path, problems) };
}

function dagPayload(loaded: LoadedDag) {
  return {
    rule: loaded.rule,
    ruleMismatch: loaded.ruleMismatch,
    problems: loaded.problems,
    inputs: loaded.dag ? loaded.dag.inputs : {},
    nodes: loaded.dag ? loaded.dag.nodes : [],
    edges: loaded.dag ? loaded.dag.edges : [],
  };
}

// judgeStates 노드 config.fields를 엔진의 assemble과 같은 방식으로 평가해
// Jev에 실제 들어간 judged state를 결정적으로 재구성한다.
// field = 레코드의 value.left(compose 입력 state), input = {} (judgeStates는 single 포트 없음),
// meta = 부모 item id만 복원 가능한 최소 envelope(judgeStates는 meta를 쓰지 않는다).
function reconstructJevState(
  fields: readonly DagField[],
  fullState: unknown,
  parentId: string | null,
): { value: Record<string, unknown>; error: null } | { value: null; error: string } {
  const value: Record<string, unknown> = {};
  for (const { name, operand } of fields) {
    let result: unknown;
    try {
      result = evaluateOperand(operand, {
        field: fullState,
        meta: parentId === null ? {} : { id: parentId },
        input: {},
      });
    } catch (err) {
      const detail = err instanceof OperandError ? `${err.code}: ${err.message}` : err instanceof Error ? err.message : String(err);
      return { value: null, error: `judgeStates 재구성 실패 — ${name}: ${detail}` };
    }
    if (result === MISSING) continue;
    Object.defineProperty(value, name, { value: result, enumerable: true, writable: true, configurable: true });
  }
  return { value, error: null };
}

/* --------------------------- 결과 레코드 파서 --------------------------- */

interface ChoiceAnswer {
  readonly choice: string;
  readonly probabilities: Record<string, number>;
  readonly confidence: number;
}

interface NestedMethod {
  readonly relation: string | null;
  readonly nodeId: string;
  readonly file: string | null;
  readonly lineStart: number | null;
  readonly lineEnd: number | null;
}

interface SubjectInfo {
  readonly nodeId: string;
  readonly fullName: string;
  readonly file: string;
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly sourceCode: string | null;
  readonly ownedSourcePresent: boolean;
  readonly ownedSourceCode: string | null;
  readonly annotatedSourcePresent: boolean;
  readonly annotatedSource: string | null;
  // subject ownedCalls/calls 호출 행 중 rpcPath가 non-null인 것. rpcCallsPresent=false면 호출 행에 rpcPath 키가 없음(구 형식).
  readonly rpcCallsPresent: boolean;
  readonly rpcCalls: readonly RpcCall[];
  readonly nestedMethods: readonly NestedMethod[];
  readonly layer: string | null;
  readonly matchedMatcherIds: readonly string[];
}

interface RpcCall {
  readonly candidateIds: readonly string[];
  readonly rpcPath: readonly string[];
}

// head.decisions[]: subject 소유 CONTROL_STRUCTURE/CALL 결정 후보(Jev가 판정 근거로 지목).
interface DecisionInfo {
  readonly label: string;
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly code: string | null;
  readonly changed: boolean;
}

interface MemberInfo {
  readonly role: string;
  readonly nodeId: string;
  readonly name: string | null;
  readonly fullName: string | null;
  readonly isExternal: boolean;
  readonly bodyStatus: string | null;
  readonly file: string | null;
  readonly lineStart: number | null;
  readonly lineEnd: number | null;
  readonly depth: number | null;
  readonly layer: string | null;
  // rpc 호출에서 생긴 멤버면 경로 배열, 아니면 null. 키 자체가 없으면(구 형식) undefined.
  readonly rpcPath: readonly string[] | null | undefined;
}

interface SideInfo {
  readonly subject: SubjectInfo;
  readonly members: readonly MemberInfo[];
  // head 쪽만 채워진다. 키가 없으면(구 형식) null.
  readonly decisions: readonly DecisionInfo[] | null;
  readonly decisionsTruncated: boolean;
}


interface Hunk {
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
}

interface ChangeFile {
  readonly path: string;
  readonly status: string;
  readonly oldPath: string | null;
  readonly hunks: readonly Hunk[];
}

interface ChangeInfo {
  readonly base: string;
  readonly head: string;
  readonly files: readonly ChangeFile[];
}

interface IncompleteInfo {
  readonly reason: string;
  readonly detail: string;
}

interface CoverageSide {
  readonly emittedNodes: number | null;
  readonly budgetedNodes: number | null;
  readonly skippedIntrinsicOperatorIds: readonly string[];
  readonly unbudgetedExternalLeafIds: readonly string[];
  readonly unexploredReasons: readonly string[];
  readonly incomplete: { readonly reason: string; readonly detail: string | null } | null;
}

interface TraversalCoverage {
  readonly head: CoverageSide | null;
  readonly base: CoverageSide | null;
}

type Bucket = 'finding' | 'uncertain' | 'clean' | 'unjudged' | 'domainScope' | 'excluded' | 'unclassified' | 'unanswered';

interface NormRecord {
  readonly id: string;
  readonly bucket: Bucket;
  readonly pairing: string | null;
  readonly name: string;
  readonly fullName: string;
  readonly file: string;
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly head: SideInfo;
  readonly base: SideInfo | null;
  readonly fileStatus: string | null;
  readonly hunks: readonly Hunk[];
  readonly layer: string | null;
  readonly layerProfile: unknown;
  readonly model: string | null;
  readonly answers: Readonly<Record<string, ChoiceAnswer>> | null;
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number } | null;
  readonly evidenceIncomplete: IncompleteInfo | null;
  readonly traversalCoverage: TraversalCoverage | null;
  readonly inPureAddition: boolean | null;
  // head.decisions(Jev 판정 근거 후보). 키가 없으면(구 형식) null.
  readonly decisions: readonly DecisionInfo[] | null;
  readonly decisionsTruncated: boolean;
  // excluded 레코드의 value.excludedReason 원문. 없으면 null(구 형식·사유 미저장).
  readonly excludedReason: string | null;
  // rec.meta.roots / rec.meta.parents: 레코드 추적용 DAG 루트·부모 item id. 없으면 빈 배열.
  readonly metaRoots: readonly string[];
  readonly metaParents: readonly string[];
  // join 레코드의 value.left: judgeStates에 들어간 전체 state 원본.
  readonly fullState: unknown;
  // join 레코드의 value.right.answers 원본(Jev 답 그대로).
  readonly answersRaw: unknown;
  readonly raw: unknown;
}

// layer는 문자열(현 형식) 또는 {layer|name|id} 객체를 받는다.
function parseLayer(v: unknown): string | null {
  if (isStr(v)) return v;
  if (!isObj(v)) return null;
  for (const k of ['layer', 'name', 'id']) {
    const x = v[k];
    if (isStr(x)) return x;
  }
  return null;
}

// matchedMatcherIds: layerProfile.matchers와 1:1 위치 배열. 적중 id만 남긴다.
function parseMatched(v: unknown, where: string, problems: string[]): readonly string[] {
  if (v === undefined || v === null) return [];
  const arr = reqArr(v, where, problems);
  const out: string[] = [];
  for (const m of arr) {
    if (isStr(m)) out.push(m);
    else if (m !== null) problems.push(`${where}: 문자열|null 항목이어야 함`);
  }
  return out;
}

function parseNested(v: unknown, where: string, problems: string[]): readonly NestedMethod[] {
  if (v === undefined || v === null) return [];
  const arr = reqArr(v, where, problems);
  const out: NestedMethod[] = [];
  for (let i = 0; i < arr.length; i += 1) {
    const w = `${where}[${i}]`;
    const o = reqObj(arr[i], w, problems);
    if (!o) continue;
    out.push({
      relation: optStr(o, 'relation', w, problems),
      nodeId: reqStr(o, 'nodeId', w, problems),
      file: optStr(o, 'file', w, problems),
      lineStart: optNum(o, 'lineStart', w, problems),
      lineEnd: optNum(o, 'lineEnd', w, problems),
    });
  }
  return out;
}

function parseSubject(v: unknown, where: string, problems: string[]): SubjectInfo | null {
  const o = reqObj(v, where, problems);
  if (!o) return null;
  return {
    nodeId: reqStr(o, 'nodeId', where, problems),
    fullName: reqStr(o, 'fullName', where, problems),
    file: reqStr(o, 'file', where, problems),
    lineStart: reqNum(o, 'lineStart', where, problems),
    lineEnd: reqNum(o, 'lineEnd', where, problems),
    sourceCode: optStr(o, 'sourceCode', where, problems),
    ownedSourcePresent: 'ownedSourceCode' in o,
    ownedSourceCode: optStr(o, 'ownedSourceCode', where, problems),
    annotatedSourcePresent: 'annotatedSource' in o,
    annotatedSource: optStr(o, 'annotatedSource', where, problems),
    ...parseRpcCalls(o, where, problems),
    nestedMethods: parseNested(o.nestedMethods, `${where}.nestedMethods`, problems),
    layer: parseLayer(o.layer),
    matchedMatcherIds: parseMatched(o.matchedMatcherIds, `${where}.matchedMatcherIds`, problems),
  };
}

function parseMember(v: unknown, where: string, problems: string[]): MemberInfo | null {
  const o = reqObj(v, where, problems);
  if (!o) return null;
  return {
    role: reqStr(o, 'role', where, problems),
    nodeId: reqStr(o, 'nodeId', where, problems),
    name: optStr(o, 'name', where, problems),
    fullName: optStr(o, 'fullName', where, problems),
    isExternal: optBool(o, 'isExternal', where, problems),
    bodyStatus: optStr(o, 'bodyStatus', where, problems),
    file: optStr(o, 'file', where, problems),
    lineStart: optNum(o, 'lineStart', where, problems),
    lineEnd: optNum(o, 'lineEnd', where, problems),
    depth: optNum(o, 'depth', where, problems),
    layer: parseLayer(o.layer),
    // 키가 없으면 구 형식 → undefined를 유지해 화면이 '없음(구 형식)'으로 구별한다.
    rpcPath: 'rpcPath' in o
      ? o.rpcPath === null || o.rpcPath === undefined
        ? null
        : strArr(o.rpcPath, `${where}.rpcPath`, problems)
      : undefined,
  };
}

// subject의 ownedCalls/calls 객체 행에서 rpcPath를 모은다(배열 행·null 행 등 packed 형식은 rpcPath가 없어 건너뛴다).
function parseRpcCalls(o: Record<string, unknown>, where: string, problems: string[]): { rpcCallsPresent: boolean; rpcCalls: RpcCall[] } {
  let rpcCallsPresent = false;
  const rpcCalls: RpcCall[] = [];
  for (const key of ['ownedCalls', 'calls']) {
    const rows = o[key];
    if (!isArr(rows)) continue;
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (!isObj(row) || !('rpcPath' in row)) continue;
      rpcCallsPresent = true;
      if (row.rpcPath === null) continue;
      const w = `${where}.${key}[${i}]`;
      rpcCalls.push({
        candidateIds: strArr(row.candidateIds, `${w}.candidateIds`, problems),
        rpcPath: strArr(row.rpcPath, `${w}.rpcPath`, problems),
      });
    }
  }
  return { rpcCallsPresent, rpcCalls };
}

// head.decisions[]를 검증한다. 키가 없으면(구 형식) null을 반환하고 entries만 파싱한다.
function parseDecisions(v: unknown, where: string, problems: string[]): readonly DecisionInfo[] | null {
  if (v === undefined || v === null) return null;
  const arr = reqArr(v, where, problems);
  const out: DecisionInfo[] = [];
  for (let i = 0; i < arr.length; i += 1) {
    const w = `${where}[${i}]`;
    const o = reqObj(arr[i], w, problems);
    if (!o) continue;
    const changedRaw = o.changed;
    const changed = isBool(changedRaw) ? changedRaw : false;
    if (!isBool(changedRaw)) problems.push(`${w}.changed: boolean이어야 함 (got ${typeName(changedRaw)})`);
    out.push({
      label: reqStr(o, 'label', w, problems),
      lineStart: reqNum(o, 'lineStart', w, problems),
      lineEnd: reqNum(o, 'lineEnd', w, problems),
      // 결정 코드 원문이 없으면 null(RuleSlice 계약: code|null).
      code: optStr(o, 'code', w, problems),
      changed,
    });
  }
  return out;
}

function parseSide(v: unknown, where: string, problems: string[]): SideInfo | null {
  const o = reqObj(v, where, problems);
  if (!o) return null;
  const subject = parseSubject(o.subject, `${where}.subject`, problems);
  if (!subject) return null;
  const members: MemberInfo[] = [];
  const raw = reqArr(o.members, `${where}.members`, problems);
  for (let i = 0; i < raw.length; i += 1) {
    const m = parseMember(raw[i], `${where}.members[${i}]`, problems);
    if (m) members.push(m);
  }
  const decisions = parseDecisions(o.decisions, `${where}.decisions`, problems);
  const decisionsTruncated = 'decisionsTruncated' in o && optBool(o, 'decisionsTruncated', where, problems);
  return { subject, members, decisions, decisionsTruncated };
}

function parseChange(v: unknown, where: string, problems: string[]): ChangeInfo | null {
  if (v === undefined || v === null) return null;
  const arr = reqArr(v, where, problems);
  const first = arr[0];
  if (first === undefined) return null;
  const o = reqObj(first, `${where}[0]`, problems);
  if (!o) return null;
  const files: ChangeFile[] = [];
  const rawFiles = reqArr(o.files, `${where}[0].files`, problems);
  for (let i = 0; i < rawFiles.length; i += 1) {
    const fw = `${where}[0].files[${i}]`;
    const fo = reqObj(rawFiles[i], fw, problems);
    if (!fo) continue;
    const hunks: Hunk[] = [];
    const rawHunks = reqArr(fo.hunks, `${fw}.hunks`, problems);
    for (let j = 0; j < rawHunks.length; j += 1) {
      const hw = `${fw}.hunks[${j}]`;
      const h = reqObj(rawHunks[j], hw, problems);
      if (!h) continue;
      hunks.push({
        oldStart: reqNum(h, 'oldStart', hw, problems),
        oldLines: reqNum(h, 'oldLines', hw, problems),
        newStart: reqNum(h, 'newStart', hw, problems),
        newLines: reqNum(h, 'newLines', hw, problems),
      });
    }
    files.push({
      path: reqStr(fo, 'path', fw, problems),
      status: reqStr(fo, 'status', fw, problems),
      oldPath: optStr(fo, 'oldPath', fw, problems),
      hunks,
    });
  }
  return {
    base: reqStr(o, 'base', `${where}[0]`, problems),
    head: reqStr(o, 'head', `${where}[0]`, problems),
    files,
  };
}

function parseChoice(v: unknown, where: string, problems: string[]): ChoiceAnswer | null {
  const o = optObj(v, where, problems);
  if (!o) return null;
  return {
    choice: reqStr(o, 'choice', where, problems),
    probabilities: numMap(o.probabilities, `${where}.probabilities`, problems),
    confidence: reqNum(o, 'confidence', where, problems),
  };
}

function parseIncomplete(v: unknown, where: string, problems: string[]): IncompleteInfo | null {
  const o = optObj(v, where, problems);
  if (!o) return null;
  return { reason: reqStr(o, 'reason', where, problems), detail: reqStr(o, 'detail', where, problems) };
}

function parseCoverageSide(v: unknown, where: string, problems: string[]): CoverageSide | null {
  const o = optObj(v, where, problems);
  if (!o) return null;
  const unexploredReasons: string[] = [];
  if (o.unexplored !== undefined && o.unexplored !== null) {
    const arr = reqArr(o.unexplored, `${where}.unexplored`, problems);
    for (let i = 0; i < arr.length; i += 1) {
      const u = reqObj(arr[i], `${where}.unexplored[${i}]`, problems);
      if (u) unexploredReasons.push(reqStr(u, 'reason', `${where}.unexplored[${i}]`, problems));
    }
  }
  const inc = optObj(o.incomplete, `${where}.incomplete`, problems);
  return {
    emittedNodes: optNum(o, 'emittedNodes', where, problems),
    budgetedNodes: optNum(o, 'budgetedNodes', where, problems),
    skippedIntrinsicOperatorIds:
      o.skippedIntrinsicOperatorIds === undefined
        ? []
        : strArr(o.skippedIntrinsicOperatorIds, `${where}.skippedIntrinsicOperatorIds`, problems),
    unbudgetedExternalLeafIds:
      o.unbudgetedExternalLeafIds === undefined
        ? []
        : strArr(o.unbudgetedExternalLeafIds, `${where}.unbudgetedExternalLeafIds`, problems),
    unexploredReasons,
    incomplete: inc
      ? {
          reason: reqStr(inc, 'reason', `${where}.incomplete`, problems),
          detail: optStr(inc, 'detail', `${where}.incomplete`, problems),
        }
      : null,
  };
}

function parseCoverage(v: unknown, where: string, problems: string[]): TraversalCoverage | null {
  const o = optObj(v, where, problems);
  if (!o) return null;
  return {
    head: parseCoverageSide(o.head, `${where}.head`, problems),
    base: parseCoverageSide(o.base, `${where}.base`, problems),
  };
}

function parsePureAddition(v: unknown, where: string, problems: string[]): boolean | null {
  const o = optObj(v, where, problems);
  if (!o) return null;
  const raw = o.inPureAddition;
  if (raw === undefined || raw === null) return null;
  if (isBool(raw)) return raw;
  problems.push(`${where}.inPureAddition: boolean|null이어야 함`);
  return null;
}

// fullName = "<file>::program:<qualified>" → "<qualified>".
function subjectName(fullName: string): string {
  const marker = '::program:';
  const at = fullName.indexOf(marker);
  return at >= 0 ? fullName.slice(at + marker.length) : fullName;
}

function normalizeRecord(
  raw: unknown,
  bucketOf: (id: string, hasAnswers: boolean) => Bucket,
  where: string,
  problems: string[],
): NormRecord | null {
  const rec = reqObj(raw, where, problems);
  if (!rec) return null;
  const id = reqStr(rec, 'id', where, problems);
  const value = reqObj(rec.value, `${where}.value`, problems);
  const left = value ? reqObj(value.left, `${where}.value.left`, problems) : null;
  if (!value || !left) return null;
  const head = parseSide(left.head, `${where}.value.left.head`, problems);
  if (!head) return null;
  const base = left.base === null || left.base === undefined
    ? null
    : parseSide(left.base, `${where}.value.left.base`, problems);
  const change = parseChange(left.change, `${where}.value.left.change`, problems);

  const right = optObj(value.right, `${where}.value.right`, problems);
  let model: string | null = null;
  let answers: Record<string, ChoiceAnswer> | null = null;
  let usage: NormRecord['usage'] = null;
  if (right) {
    model = optStr(right, 'model', `${where}.value.right`, problems);
    const answersObj = optObj(right.answers, `${where}.value.right.answers`, problems);
    if (answersObj) {
      const parsed: Record<string, ChoiceAnswer> = {};
      for (const [qk, qv] of Object.entries(answersObj)) {
        const ans = parseChoice(qv, `${where}.value.right.answers.${qk}`, problems);
        if (ans) parsed[qk] = ans;
      }
      answers = parsed;
    }
    const usageObj = optObj(right.usage, `${where}.value.right.usage`, problems);
    if (usageObj) {
      usage = {
        inputTokens: reqNum(usageObj, 'input_tokens', `${where}.value.right.usage`, problems),
        outputTokens: reqNum(usageObj, 'output_tokens', `${where}.value.right.usage`, problems),
      };
    }
  }

  let metaRoots: readonly string[] = [];
  let metaParents: readonly string[] = [];
  const meta = optObj(rec.meta, `${where}.meta`, problems);
  if (meta) {
    if (meta.roots !== undefined) metaRoots = strArr(meta.roots, `${where}.meta.roots`, problems);
    if (meta.parents !== undefined) metaParents = strArr(meta.parents, `${where}.meta.parents`, problems);
  }

  const subject = head.subject;
  const subjectFile = change
    ? change.files.find((f) => f.path === subject.file || f.oldPath === subject.file)
    : undefined;
  const pairingRaw = left.pairing;

  return {
    id,
    bucket: bucketOf(id, answers !== null),
    pairing: isStr(pairingRaw) ? pairingRaw : null,
    name: subjectName(subject.fullName),
    fullName: subject.fullName,
    file: subject.file,
    lineStart: subject.lineStart,
    lineEnd: subject.lineEnd,
    head,
    base,
    fileStatus: subjectFile ? subjectFile.status : null,
    hunks: subjectFile ? subjectFile.hunks : [],
    layer: parseLayer(left.layer) ?? subject.layer,
    layerProfile: left.layerProfile ?? (isObj(left.rule) ? left.rule.layerProfile ?? null : null),
    model,
    answers,
    usage,
    evidenceIncomplete: parseIncomplete(left.evidenceIncomplete, `${where}.value.left.evidenceIncomplete`, problems),
    traversalCoverage: parseCoverage(left.traversalCoverage, `${where}.value.left.traversalCoverage`, problems),
    inPureAddition: parsePureAddition(left.subjectDiff, `${where}.value.left.subjectDiff`, problems),
    decisions: head.decisions,
    decisionsTruncated: head.decisionsTruncated,
    excludedReason: optStr(value, 'excludedReason', `${where}.value`, problems),
    metaRoots,
    metaParents,
    fullState: left,
    answersRaw: right ? right.answers ?? null : null,
    raw,
  };
}


/* --------------------------- 문장 생성(결정적) --------------------------- */

const OWNERSHIP_LABEL: Record<string, string> = {
  policy: '업무 정책을 직접 가짐',
  delegation: '정책 없음(위임)',
  forbidden_for_layer: '이 계층에 금지된 업무 책임을 가짐',
  allowed_for_layer: '이 계층에 허용된 책임만 가짐',
  unknown: '모름',
};
const OWNERSHIP_SHORT: Record<string, string> = {
  policy: '정책',
  delegation: '위임',
  forbidden_for_layer: '계층 금지',
  allowed_for_layer: '계층 허용',
  unknown: '모름',
};
// 현 형식(계층별 허용 책임) 답이면 forbidden/allowed 순서, 구 형식이면 policy/delegation 순서.
function ownershipOrder(a: ChoiceAnswer): readonly string[] {
  return 'forbidden_for_layer' in a.probabilities || 'allowed_for_layer' in a.probabilities
    ? ['forbidden_for_layer', 'allowed_for_layer', 'unknown']
    : ['policy', 'delegation', 'unknown'];
}
const CHANGE_LABEL: Record<string, string> = {
  new_or_worsened: '이번 PR에서 새로/악화',
  existing: '기존부터 있던 것',
  unknown: '변경 여부 모름',
};
const CHANGE_SHORT: Record<string, string> = { new_or_worsened: '새로·악화', existing: '기존', unknown: '모름' };
// decision 질문: 'd1'..'d20'은 head.decisions 라벨 그대로, none/unlisted만 문구로 바꾼다.
const DECISION_LABEL: Record<string, string> = {
  none: '업무 결정 없음(none)',
  unlisted: '목록 밖·초과 결정(unlisted)',
};
const DECISION_SHORT: Record<string, string> = { none: '없음', unlisted: '목록 밖' };
const GAP_LABEL: Record<string, string> = {
  maxDepth: '탐색 깊이 한도(maxDepth)',
  maxNodesPerRoot: '루트당 노드 한도(maxNodesPerRoot)',
};
const BUCKET_LABEL: Record<Bucket, string> = {
  finding: 'finding',
  uncertain: '검토 필요',
  clean: '정상',
  unjudged: '분석 제외',
  domainScope: '분석 제외',
  excluded: '분석 제외',
  unclassified: '분석 제외',
  unanswered: '분석 제외',
};

function pct(p: number | undefined): string {
  return p === undefined ? '정보 없음' : `${Math.round(p * 100)}%`;
}

function answer(r: NormRecord, key: string): ChoiceAnswer | null {
  return r.answers ? r.answers[key] ?? null : null;
}

function labelOf(map: Record<string, string>, choice: string): string {
  return map[choice] ?? choice;
}

function ownershipPhrase(a: ChoiceAnswer | null): string {
  if (!a) return '소유 판단 정보 없음';
  return `${labelOf(OWNERSHIP_LABEL, a.choice)} ${pct(a.probabilities[a.choice])}`;
}
function changePhrase(a: ChoiceAnswer | null): string {
  if (!a) return '변경 판단 정보 없음';
  return `${labelOf(CHANGE_LABEL, a.choice)} ${pct(a.probabilities[a.choice])}`;
}

function gapReasons(r: NormRecord): string[] {
  const out: string[] = [];
  const cov = r.traversalCoverage;
  const sides: Array<['head' | 'base', CoverageSide | null]> = cov ? [['head', cov.head], ['base', cov.base]] : [];
  for (const [side, c] of sides) {
    if (!c) continue;
    const reasons = new Set<string>();
    if (c.incomplete) reasons.add(c.incomplete.reason);
    for (const u of c.unexploredReasons) reasons.add(u);
    for (const reason of reasons) out.push(`${side} 쪽 ${labelOf(GAP_LABEL, reason)}`);
  }
  if (out.length === 0 && r.evidenceIncomplete) out.push(labelOf(GAP_LABEL, r.evidenceIncomplete.reason));
  const s = r.head.subject;
  if (s.nestedMethods.some((n) => n.relation === 'possible') || (s.ownedSourcePresent && s.ownedSourceCode === null)) {
    out.push('소유 코드 범위 미확정');
  }
  return out;
}

function recordVerdict(r: NormRecord, commentOutcome: Outcome | null): string {
  const own = answer(r, 'ownership');
  const chg = answer(r, 'change');
  const name = `\`${r.name}\``;
  switch (r.bucket) {
    case 'finding': {
      const pure = r.inPureAddition === true && (chg === null || chg.choice !== 'new_or_worsened');
      return `${name}가 ${ownershipPhrase(own)} · ${pure ? '순수 추가된 함수(diff 사실)' : changePhrase(chg)}`;
    }
    case 'uncertain': {
      const gaps = gapReasons(r);
      let why = gaps.length > 0 ? `증거 탐색 불완전(${gaps[0]})` : '모델 판단 애매';
      if (r.layer === 'unknown') why = '계층 unknown — 이 계층의 판정 기준이 정해지지 않아 finding으로 확정하지 않음';
      return `검토 필요: ${name} ${ownershipPhrase(own)} · ${changePhrase(chg)} — ${why}`;
    }
    case 'clean': {
      const prefix = commentOutcome === 'clean' ? '놓침' : '정상';
      const detail = own && (own.choice === 'policy' || own.choice === 'forbidden_for_layer') ? `${ownershipPhrase(own)}, ${changePhrase(chg)}` : ownershipPhrase(own);
      return `${prefix}: ${name}를 ${detail}로 봄`;
    }
    case 'domainScope':
      return `대상 아님: ${r.layer ?? 'domain'} 계층으로 분류`;
    case 'excluded':
      // 저장된 사유(excludedReason)가 있으면 그대로, 없으면 계층에서 결정적으로 만든다.
      if (r.excludedReason !== null) return `대상 아님: ${r.excludedReason}`;
      if (r.layer === 'application') {
        return '대상 아님: application 계층 — use case의 오케스트레이션과 도메인 로직 보유가 정상 책임이라 판정 대상에서 제외';
      }
      return `대상 아님: 제외 계층(${r.layer ?? '정보 없음'})으로 분류`;
    case 'unclassified':
      return '대상 아님: 계층 미분류';
    case 'unjudged':
      return '분석 제외: 판정되지 않음(unjudged)';
    case 'unanswered':
      return '분석 제외: 모델 답변 없음';
  }
}

function commentVerdict(c: ReviewComment, primary: NormRecord | null, bound: boolean): string {
  if (c.outcome === 'not_covered') return '대상 아님: 변경된 함수가 이 줄을 포함하지 않음';
  if (!bound) return '결과 파일이 연결되지 않아 판정 정보 없음';
  if (primary) return recordVerdict(primary, c.outcome);
  if (c.outcome === 'not_judged') return '대상 아님: 연결된 결과 레코드 없음';
  return '연결된 결과 레코드 없음';
}

/* --------------------------- 런 로딩 --------------------------- */

interface RecordRef {
  readonly key: string;
  readonly name: string;
  readonly file: string;
  readonly lineStart: number;
  readonly lineEnd: number;
}

// records와 짝지어지지 않은 분석기 레코드(판정 없음) — C에 판정 없이 한 줄로만 표시한다.
interface UnjudgedItem {
  readonly key: string;
  readonly bucket: Bucket;
  readonly name: string;
  readonly fullName: string;
  readonly file: string;
  readonly lineStart: number;
  readonly lineEnd: number;
  // review.excluded 항목의 value.excludedReason(예: application 계층 제외 사유). 없으면 null.
  readonly excludedReason: string | null;
}

// 결과 파일 runtime.nodes 항목(status/durationMs/retries/{input,output,error}Count)의 검증된 형태.
interface NodeRunStats {
  readonly status: string;
  readonly skippedBecause: readonly string[] | null;
  readonly durationMs: number | null;
  readonly retries: number | null;
  readonly inputCount: number | null;
  readonly outputCount: number | null;
  readonly errorCount: number | null;
}

// 결과 파일 runtime 요약(nodes/errors/incomplete). errors·incomplete 항목은 원본을 보존한다.
interface RuntimeInfo {
  readonly status: string | null;
  readonly nodes: Readonly<Record<string, NodeRunStats>>;
  readonly errors: readonly unknown[];
  readonly incomplete: readonly unknown[];
}

interface LoadedRun {
  readonly entry: RunEntry;
  readonly resultState: 'bound' | 'mismatch' | 'missing';
  readonly resultMessage: string | null;
  readonly records: ReadonlyMap<string, NormRecord>;
  // 판정된 레코드 중 unclassified 목록에 같은 nodeId로 오른 것(layer=unknown).
  readonly unclassifiedKeys: ReadonlySet<string>;
  readonly unjudgedItems: readonly UnjudgedItem[];
  // finding id → 같은 파일에서 그 범위를 엄격히 포함하는 바깥 finding들.
  readonly outerFindings: ReadonlyMap<string, readonly RecordRef[]>;
  // finding id → 그 범위 안에 있는 안쪽 finding들(있으면 이 finding은 카드에서 빠진다).
  readonly innerFindings: ReadonlyMap<string, readonly RecordRef[]>;
  readonly profileMatchers: ReadonlyMap<string, Record<string, unknown>>;
  readonly profileId: string | null;
  readonly runtime: RuntimeInfo | null;
  // 이 실행에 쓰인 규칙 id(실행의 ruleId 또는 최상위 rule.id).
  readonly ruleId: string;
  // 결과가 generic report 계약이면 채워진다(그 경우 records는 비어 있음).
  readonly generic: GenericRun | null;
}

/* ----------------------- generic report 계약 ----------------------- */

// rules의 output review 포트 records/findings/uncertain/excluded/clean에 실리는
// value.report 형태(공유 계약). 화면은 이 필드만으로 카드를 그린다.
type GenericBucket = 'finding' | 'uncertain' | 'clean' | 'excluded';

interface GenericReport {
  readonly ruleId: string;
  readonly bucket: GenericBucket;
  readonly file: string;
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly subject: string;
  readonly siteCode: string;
  readonly clause: string | null;
  readonly reasons: readonly string[];
  readonly evidence: readonly { readonly label: string; readonly text: string }[];
  // Jev 답 원본 {q: {choice, probabilities}}을 그대로 둔다(검증만 하고 고치지 않음).
  readonly answers: Readonly<Record<string, unknown>> | null;
  readonly headLink: { readonly file: string; readonly line: number } | null;
}

interface GenericItem {
  readonly key: string;
  readonly bucket: GenericBucket;
  readonly report: GenericReport;
  readonly metaRoots: readonly string[];
  readonly metaParents: readonly string[];
  // value 원본(report 포함). 추적 패널의 '레코드 원본'으로 쓴다.
  readonly value: Record<string, unknown>;
  readonly raw: unknown;
}

interface GenericRun {
  readonly items: ReadonlyMap<string, GenericItem>;
  readonly buckets: Record<GenericBucket, number>;
}

const GENERIC_PORTS = ['records', 'findings', 'uncertain', 'excluded', 'clean'] as const;
const GENERIC_BUCKET_LABEL: Record<GenericBucket, string> = {
  finding: 'finding',
  uncertain: '검토 필요',
  clean: '정상',
  excluded: '대상 아님',
};

function isGenericBucket(v: unknown): v is GenericBucket {
  return v === 'finding' || v === 'uncertain' || v === 'clean' || v === 'excluded';
}

// review 포트 항목 중 value.report 객체가 하나라도 있으면 generic 결과다.
// 항목이 하나도 없으면 generic 다섯 포트가 모두 배열일 때만 generic으로 본다
// (도메인 결과에는 clean 포트가 없다).
function looksGeneric(review: Record<string, unknown>): boolean {
  for (const key of GENERIC_PORTS) {
    const entries = review[key];
    if (!isArr(entries)) continue;
    for (const e of entries) {
      if (isObj(e) && isObj(e.value) && isObj(e.value.report)) return true;
    }
  }
  return GENERIC_PORTS.every((k) => isArr(review[k]));
}

function parseGenericReport(v: unknown, where: string, problems: string[]): GenericReport | null {
  const o = reqObj(v, where, problems);
  if (!o) return null;
  const before = problems.length;
  const bucketRaw = o.bucket;
  let bucket: GenericBucket = 'uncertain';
  if (isGenericBucket(bucketRaw)) bucket = bucketRaw;
  else problems.push(`${where}.bucket: finding|uncertain|clean|excluded 중 하나여야 함 (got ${JSON.stringify(bucketRaw)})`);
  const evidence: { label: string; text: string }[] = [];
  const rawEvidence = reqArr(o.evidence, `${where}.evidence`, problems);
  for (let i = 0; i < rawEvidence.length; i += 1) {
    const w = `${where}.evidence[${i}]`;
    const e = reqObj(rawEvidence[i], w, problems);
    if (!e) continue;
    evidence.push({ label: reqStr(e, 'label', w, problems), text: reqStr(e, 'text', w, problems) });
  }
  // answers: null이거나 {question: {choice: string, probabilities: {choice: number}, ...}} 여야 한다.
  // 나머지 키(confidence 등)는 원본 보존을 위해 검증하지 않는다.
  let answers: Readonly<Record<string, unknown>> | null = null;
  if (o.answers !== undefined && o.answers !== null) {
    const ao = reqObj(o.answers, `${where}.answers`, problems);
    if (ao) {
      answers = ao;
      for (const [q, av] of Object.entries(ao)) {
        const w = `${where}.answers.${q}`;
        const a = reqObj(av, w, problems);
        if (!a) continue;
        reqStr(a, 'choice', w, problems);
        numMap(a.probabilities, `${w}.probabilities`, problems);
      }
    }
  }
  let headLink: GenericReport['headLink'] = null;
  if (o.headLink !== undefined && o.headLink !== null) {
    const h = reqObj(o.headLink, `${where}.headLink`, problems);
    if (h) {
      headLink = {
        file: reqStr(h, 'file', `${where}.headLink`, problems),
        line: reqNum(h, 'line', `${where}.headLink`, problems),
      };
    }
  }
  const report: GenericReport = {
    ruleId: reqStr(o, 'ruleId', where, problems),
    bucket,
    file: reqStr(o, 'file', where, problems),
    lineStart: reqNum(o, 'lineStart', where, problems),
    lineEnd: reqNum(o, 'lineEnd', where, problems),
    subject: reqStr(o, 'subject', where, problems),
    siteCode: reqStr(o, 'siteCode', where, problems),
    clause: nullableStr(o, 'clause', where, problems),
    reasons: strArr(o.reasons, `${where}.reasons`, problems),
    evidence,
    answers,
    headLink,
  };
  return problems.length > before ? null : report;
}

function parseGenericItem(raw: unknown, where: string, problems: string[]): GenericItem | null {
  const rec = reqObj(raw, where, problems);
  if (!rec) return null;
  const before = problems.length;
  const id = reqStr(rec, 'id', where, problems);
  const value = reqObj(rec.value, `${where}.value`, problems);
  if (!value) return null;
  const report = parseGenericReport(value.report, `${where}.value.report`, problems);
  if (!report) return null;
  let metaRoots: readonly string[] = [];
  let metaParents: readonly string[] = [];
  const meta = optObj(rec.meta, `${where}.meta`, problems);
  if (meta) {
    if (meta.roots !== undefined) metaRoots = strArr(meta.roots, `${where}.meta.roots`, problems);
    if (meta.parents !== undefined) metaParents = strArr(meta.parents, `${where}.meta.parents`, problems);
  }
  if (problems.length > before) return null;
  return { key: id, bucket: report.bucket, report, metaRoots, metaParents, value, raw };
}

const PORT_BUCKET: Record<string, GenericBucket> = {
  findings: 'finding',
  uncertain: 'uncertain',
  excluded: 'excluded',
  clean: 'clean',
};

// generic 결과 로딩: 다섯 포트의 report 항목을 모아 id로 합친다. records 외 포트 항목은
// report.bucket이 포트와 일치해야 하고, records에 없는 id만 나타나면 문제다.
function loadGenericRun(
  entry: RunEntry,
  ruleId: string,
  review: Record<string, unknown>,
  runtime: RuntimeInfo | null,
  file: string,
  problems: string[],
): LoadedRun {
  const items = new Map<string, GenericItem>();
  const bucketPortOf = new Map<string, GenericBucket>();
  const inRecords = new Set<string>();
  for (const port of GENERIC_PORTS) {
    const entries = reqArr(review[port], `${file}.outputs.review.${port}`, problems);
    for (let i = 0; i < entries.length; i += 1) {
      const where = `${file}.outputs.review.${port}[${i}]`;
      const item = parseGenericItem(entries[i], where, problems);
      if (!item) continue;
      const expected = PORT_BUCKET[port];
      if (expected !== undefined && item.bucket !== expected) {
        problems.push(`${where}.value.report.bucket: '${expected}'여야 함 (got '${item.bucket}')`);
      }
      if (port === 'records') {
        if (inRecords.has(item.key)) {
          problems.push(`${where}.id: records에 중복 id ${item.key}`);
          continue;
        }
        inRecords.add(item.key);
      } else {
        const prev = bucketPortOf.get(item.key);
        if (prev !== undefined && prev !== item.bucket) {
          problems.push(`${where}.id: ${item.key}가 서로 다른 버킷 포트(${prev}, ${item.bucket})에 있음`);
        }
        bucketPortOf.set(item.key, item.bucket);
        if (!inRecords.has(item.key)) {
          problems.push(`${where}.id: ${item.key}가 outputs.review.records에 없음`);
        }
      }
      if (!items.has(item.key)) items.set(item.key, item);
    }
  }
  const buckets: Record<GenericBucket, number> = { finding: 0, uncertain: 0, clean: 0, excluded: 0 };
  for (const it of items.values()) buckets[it.bucket] += 1;
  for (const c of entry.reviewComments) {
    for (const k of c.recordKeys) {
      if (!items.has(k)) problems.push(`${INDEX_FILE}: run ${entry.id} comment ${c.id}의 recordKey ${k}가 결과에 없음`);
    }
  }
  for (const k of Object.keys(entry.recordNotes ?? {})) {
    if (!items.has(k)) problems.push(`${INDEX_FILE}: run ${entry.id} recordNotes 키 ${k}가 결과에 없음`);
  }
  return {
    entry,
    resultState: 'bound',
    resultMessage: null,
    records: new Map(),
    unclassifiedKeys: new Set(),
    unjudgedItems: [],
    outerFindings: new Map(),
    innerFindings: new Map(),
    profileMatchers: new Map(),
    profileId: null,
    runtime,
    ruleId,
    generic: { items, buckets },
  };
}

function refOf(r: NormRecord): RecordRef {
  return { key: r.id, name: r.name, file: r.file, lineStart: r.lineStart, lineEnd: r.lineEnd };
}

function strictlyContains(outer: NormRecord, inner: NormRecord): boolean {
  return (
    outer.id !== inner.id &&
    outer.file === inner.file &&
    outer.lineStart <= inner.lineStart &&
    outer.lineEnd >= inner.lineEnd &&
    (outer.lineStart !== inner.lineStart || outer.lineEnd !== inner.lineEnd)
  );
}

function bucketIds(review: Record<string, unknown>, key: string, file: string, problems: string[]): {
  ids: Set<string>;
  entries: readonly unknown[];
} {
  const v = review[key];
  const ids = new Set<string>();
  if (v === undefined || v === null) return { ids, entries: [] };
  const entries = reqArr(v, `${file}.outputs.review.${key}`, problems);
  for (const e of entries) {
    if (isObj(e) && isStr(e.id)) ids.add(e.id);
  }
  return { ids, entries };
}

// 분석기 레코드 {id, value:{nodeId, fields:{name, fullName, filename, lineNumber?, lineNumberEnd}, source?:{file, lineStart, lineEnd}}}.
function parseAnalyzerItem(
  value: Record<string, unknown>,
  key: string,
  bucket: Bucket,
  where: string,
  problems: string[],
): { item: UnjudgedItem; nodeId: string } | null {
  const before = problems.length;
  const nodeId = reqStr(value, 'nodeId', `${where}.value`, problems);
  const fields = reqObj(value.fields, `${where}.value.fields`, problems);
  const source = optObj(value.source, `${where}.value.source`, problems);
  if (!fields) return null;
  const name = reqStr(fields, 'name', `${where}.value.fields`, problems);
  const fullName = optStr(fields, 'fullName', `${where}.value.fields`, problems) ?? name;
  const file = source ? reqStr(source, 'file', `${where}.value.source`, problems) : reqStr(fields, 'filename', `${where}.value.fields`, problems);
  const lineStart = source ? reqNum(source, 'lineStart', `${where}.value.source`, problems) : reqNum(fields, 'lineNumber', `${where}.value.fields`, problems);
  const lineEnd = source ? reqNum(source, 'lineEnd', `${where}.value.source`, problems) : reqNum(fields, 'lineNumberEnd', `${where}.value.fields`, problems);
  const excludedReason = optStr(value, 'excludedReason', `${where}.value`, problems);
  if (problems.length > before) return null;
  return { item: { key, bucket, name, fullName, file, lineStart, lineEnd, excludedReason }, nodeId };
}

function emptyRun(entry: RunEntry, ruleId: string, state: LoadedRun['resultState'], message: string | null): LoadedRun {
  return {
    entry,
    resultState: state,
    resultMessage: message,
    records: new Map(),
    unclassifiedKeys: new Set(),
    unjudgedItems: [],
    outerFindings: new Map(),
    innerFindings: new Map(),
    profileMatchers: new Map(),
    profileId: null,
    runtime: null,
    ruleId,
    generic: null,
  };
}

function loadRun(entry: RunEntry, defaultRuleId: string, artifactsDir: string, problems: string[]): LoadedRun {
  const ruleId = entry.ruleId ?? defaultRuleId;
  if (entry.resultFile === null || entry.resultSha256 === null) {
    return emptyRun(entry, ruleId, 'missing', '결과 파일 없음');
  }
  let bytes: Buffer;
  try {
    bytes = readFileSync(join(artifactsDir, entry.resultFile));
  } catch (err) {
    problems.push(`${entry.resultFile}: 읽기 실패 (${err instanceof Error ? err.message : String(err)})`);
    return emptyRun(entry, ruleId, 'missing', '결과 파일 읽기 실패');
  }
  const sha = createHash('sha256').update(bytes).digest('hex');
  if (sha !== entry.resultSha256) return emptyRun(entry, ruleId, 'mismatch', '결과 파일 불일치');

  let root: unknown;
  try {
    root = JSON.parse(bytes.toString('utf8'));
  } catch (err) {
    problems.push(`${entry.resultFile}: JSON 파싱 실패 (${err instanceof Error ? err.message : String(err)})`);
    return emptyRun(entry, ruleId, 'missing', '결과 파일 파싱 실패');
  }
  const file = entry.resultFile;
  const o = reqObj(root, file, problems);
  const outputs = o ? reqObj(o.outputs, `${file}.outputs`, problems) : null;
  const review = outputs ? reqObj(outputs.review, `${file}.outputs.review`, problems) : null;
  if (!review) return emptyRun(entry, ruleId, 'missing', '결과 파일 형식 오류');
  if (looksGeneric(review)) return loadGenericRun(entry, ruleId, review, parseRuntime(o ?? {}, file, problems), file, problems);

  const findings = bucketIds(review, 'findings', file, problems);
  const uncertain = bucketIds(review, 'uncertain', file, problems);
  const unjudged = bucketIds(review, 'unjudged', file, problems);
  const domainScope = bucketIds(review, 'domainScope', file, problems);
  const excluded = bucketIds(review, 'excluded', file, problems);
  const unclassified = bucketIds(review, 'unclassified', file, problems);
  const bucketOf = (id: string, hasAnswers: boolean): Bucket => {
    if (findings.ids.has(id)) return 'finding';
    if (uncertain.ids.has(id)) return 'uncertain';
    if (unjudged.ids.has(id)) return 'unjudged';
    if (domainScope.ids.has(id)) return 'domainScope';
    if (excluded.ids.has(id)) return 'excluded';
    if (unclassified.ids.has(id)) return 'unclassified';
    return hasAnswers ? 'clean' : 'unanswered';
  };

  const records = new Map<string, NormRecord>();
  const rawRecords = reqArr(review.records, `${file}.outputs.review.records`, problems);
  for (let i = 0; i < rawRecords.length; i += 1) {
    const r = normalizeRecord(rawRecords[i], bucketOf, `${file}.records[${i}]`, problems);
    if (r) records.set(r.id, r);
  }
  const judgedByNode = new Map<string, string>();
  for (const r of records.values()) {
    if (!judgedByNode.has(r.head.subject.nodeId)) judgedByNode.set(r.head.subject.nodeId, r.id);
  }
  // 버킷 목록 항목은 joined 레코드(value.left/right) 또는 분석기 레코드(value.nodeId/fields/source)다.
  const listBuckets: Array<[string, Bucket, readonly unknown[]]> = [
    ['findings', 'finding', findings.entries],
    ['uncertain', 'uncertain', uncertain.entries],
    ['unjudged', 'unjudged', unjudged.entries],
    ['domainScope', 'domainScope', domainScope.entries],
    ['excluded', 'excluded', excluded.entries],
    ['unclassified', 'unclassified', unclassified.entries],
  ];
  const unclassifiedKeys = new Set<string>();
  const unjudgedItems: UnjudgedItem[] = [];
  const unjudgedSeen = new Set<string>();
  for (const [name, bucket, entries] of listBuckets) {
    for (let i = 0; i < entries.length; i += 1) {
      const where = `${file}.outputs.review.${name}[${i}]`;
      const e = reqObj(entries[i], where, problems);
      if (!e) continue;
      const value = reqObj(e.value, `${where}.value`, problems);
      if (!value) continue;
      if (value.left !== undefined || value.right !== undefined) {
        if (isStr(e.id) && records.has(e.id)) continue;
        const r = normalizeRecord(e, bucketOf, where, problems);
        if (r) {
          records.set(r.id, r);
          if (!judgedByNode.has(r.head.subject.nodeId)) judgedByNode.set(r.head.subject.nodeId, r.id);
        }
        continue;
      }
      if (value.nodeId === undefined && value.fields === undefined) {
        problems.push(`${where}.value: joined 레코드(left/right)도 분석기 레코드(nodeId/fields)도 아님`);
        continue;
      }
      const key = `${name}:${isStr(e.id) ? e.id : `#${i}`}`;
      const parsed = parseAnalyzerItem(value, key, bucket, where, problems);
      if (!parsed) continue;
      const judged = judgedByNode.get(parsed.nodeId);
      if (judged !== undefined) {
        if (bucket === 'unclassified') unclassifiedKeys.add(judged);
        continue;
      }
      const dedupe = `${bucket}:${parsed.nodeId}`;
      if (unjudgedSeen.has(dedupe)) continue;
      unjudgedSeen.add(dedupe);
      unjudgedItems.push(parsed.item);
    }
  }
  const unjudgedKeys = new Set(unjudgedItems.map((u) => u.key));

  for (const c of entry.reviewComments) {
    for (const k of c.recordKeys) {
      if (!records.has(k)) problems.push(`${INDEX_FILE}: run ${entry.id} comment ${c.id}의 recordKey ${k}가 결과에 없음`);
    }
  }
  for (const k of Object.keys(entry.recordNotes ?? {})) {
    if (!records.has(k) && !unjudgedKeys.has(k)) problems.push(`${INDEX_FILE}: run ${entry.id} recordNotes 키 ${k}가 결과에 없음`);
  }

  const findingRecords = [...records.values()].filter((r) => r.bucket === 'finding');
  const outerFindings = new Map<string, RecordRef[]>();
  const innerFindings = new Map<string, RecordRef[]>();
  for (const f of findingRecords) {
    const outers = findingRecords.filter((g) => strictlyContains(g, f)).map(refOf);
    const inners = findingRecords.filter((g) => strictlyContains(f, g)).map(refOf);
    if (outers.length > 0) outerFindings.set(f.id, outers);
    if (inners.length > 0) innerFindings.set(f.id, inners);
  }

  const profileMatchers = new Map<string, Record<string, unknown>>();
  let profileId: string | null = null;
  const firstWithProfile = [...records.values()].find((r) => isObj(r.layerProfile));
  const profile = firstWithProfile ? firstWithProfile.layerProfile : null;
  if (isObj(profile)) {
    profileId = isStr(profile.id) ? profile.id : null;
    if (isArr(profile.matchers)) {
      for (const m of profile.matchers) {
        if (isObj(m) && isStr(m.id)) profileMatchers.set(m.id, m);
      }
    }
  }

// runtime.nodes 항목은 값 하나가 깨져도 시작을 막지 않고 그 노드만 버린다.
function parseNodeStats(v: unknown, where: string, problems: string[]): NodeRunStats | null {
  const o = reqObj(v, where, problems);
  if (!o) return null;
  const before = problems.length;
  const stat: NodeRunStats = {
    status: reqStr(o, 'status', where, problems),
    skippedBecause: o.skippedBecause === undefined ? null : strArr(o.skippedBecause, `${where}.skippedBecause`, problems),
    durationMs: optNum(o, 'durationMs', where, problems),
    retries: optNum(o, 'retries', where, problems),
    inputCount: optNum(o, 'inputCount', where, problems),
    outputCount: optNum(o, 'outputCount', where, problems),
    errorCount: optNum(o, 'errorCount', where, problems),
  };
  return problems.length > before ? null : stat;
}

function parseRuntime(root: Record<string, unknown>, file: string, problems: string[]): RuntimeInfo | null {
  const where = `${file}.runtime`;
  const rt = reqObj(root.runtime, where, problems);
  if (!rt) return null;
  const nodesObj = reqObj(rt.nodes, `${where}.nodes`, problems);
  const nodes: Record<string, NodeRunStats> = {};
  if (nodesObj) {
    for (const [id, raw] of Object.entries(nodesObj)) {
      const stat = parseNodeStats(raw, `${where}.nodes.${id}`, problems);
      if (stat) nodes[id] = stat;
    }
  }
  return {
    status: optStr(rt, 'status', where, problems),
    nodes,
    errors: reqArr(rt.errors, `${where}.errors`, problems),
    incomplete: reqArr(rt.incomplete, `${where}.incomplete`, problems),
  };
}


  return {
    entry,
    resultState: 'bound',
    resultMessage: null,
    records,
    unclassifiedKeys,
    unjudgedItems,
    outerFindings,
    innerFindings,
    profileMatchers,
    profileId,
    runtime: parseRuntime(o ?? {}, file, problems),
    ruleId,
    generic: null,
  };
}

/* --------------------------- API 페이로드 --------------------------- */

function outcomeCounts(comments: readonly ReviewComment[]): Record<Outcome, number> {
  const counts: Record<Outcome, number> = { finding: 0, uncertain: 0, clean: 0, not_judged: 0, not_covered: 0 };
  for (const c of comments) counts[c.outcome] += 1;
  return counts;
}

function commentedKeys(run: LoadedRun): Set<string> {
  const keys = new Set<string>();
  for (const c of run.entry.reviewComments) for (const k of c.recordKeys) keys.add(k);
  return keys;
}

// DAG만 찾은 finding: 어떤 코멘트 recordKeys에도 없는 finding 중 안쪽 finding이 없는 것(중첩 중 가장 안쪽만).
function dagOnlyFindings(run: LoadedRun): NormRecord[] {
  const commented = commentedKeys(run);
  return [...run.records.values()]
    .filter((r) => r.bucket === 'finding' && !commented.has(r.id) && !run.innerFindings.has(r.id))
    .sort((a, b) => a.file.localeCompare(b.file) || a.lineStart - b.lineStart);
}


// run.url(https://github.com/<owner>/<repo>/pull/<n>)에서 owner/repo를 추출해 blob 링크 기준으로 쓴다.
function repoSlug(url: string): string | null {
  const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\//.exec(url);
  return m?.[1] ?? null;
}

function runRow(run: LoadedRun) {
  const e = run.entry;
  return {
    id: e.id,
    pr: e.pr,
    title: e.title,
    url: e.url,
    author: e.author,
    repo: repoSlug(e.url),
    base: e.base,
    head: e.head,
    status: e.status,
    error: e.error,
    cost: e.cost,
    resultState: run.resultState,
    resultMessage: run.resultMessage,
    commentCount: e.reviewComments.length,
    outcomes: outcomeCounts(e.reviewComments),
    dagOnlyFindings: run.resultState === 'bound' && run.generic === null ? dagOnlyFindings(run).length : null,
    ruleId: run.ruleId,
    kind: run.generic === null ? 'domain' : 'generic',
    buckets: run.generic === null ? null : run.generic.buckets,
  };
}

function summaryOf(run: LoadedRun, r: NormRecord) {
  const unclassified = run.unclassifiedKeys.has(r.id);
  return {
    key: r.id,
    name: r.name,
    fullName: r.fullName,
    file: r.file,
    lineStart: r.lineStart,
    lineEnd: r.lineEnd,
    bucket: r.bucket,
    bucketLabel: BUCKET_LABEL[r.bucket],
    layer: unclassified ? 'unknown' : r.layer,
    unclassified,
  };
}

const UNCLASSIFIED_MARK = ' · 계층 미분류';

function markVerdict(run: LoadedRun, r: NormRecord | null, verdict: string): string {
  return r && run.unclassifiedKeys.has(r.id) ? `${verdict}${UNCLASSIFIED_MARK}` : verdict;
}

function outerLine(run: LoadedRun, key: string): string | null {
  const outers = run.outerFindings.get(key);
  if (!outers || outers.length === 0) return null;
  return `같은 위치를 포함하는 바깥 함수 ${outers.map((o) => `\`${o.name}\``).join(', ')}도 finding`;
}
function innerLine(run: LoadedRun, key: string): string | null {
  const inners = run.innerFindings.get(key);
  if (!inners || inners.length === 0) return null;
  return `안쪽 함수 ${inners.map((o) => `\`${o.name}\``).join(', ')}도 finding — 카드는 안쪽 하나만 표시`;
}

function indexPayload(index: IndexFile, runs: readonly LoadedRun[], rules: readonly IndexFile['rule'][]) {
  const all = runs.flatMap((r) => r.entry.reviewComments);
  const counts = outcomeCounts(all);
  return {
    generatedAt: index.generatedAt,
    rule: index.rule,
    reviewer: index.reviewer,
    summary: {
      comments: all.length,
      finding: counts.finding,
      uncertain: counts.uncertain,
      missed: counts.clean,
      notApplicable: counts.not_judged + counts.not_covered,
      dagOnly: runs.reduce((n, r) => n + (r.resultState === 'bound' ? dagOnlyFindings(r).length : 0), 0),
    },
    // 규칙 목록(최상위 rule 먼저). 실행의 ruleId는 이 목록의 id 중 하나다.
    rules,
    runs: runs.map(runRow),
  };
}

const OUTCOME_ORDER: Record<Outcome, number> = { finding: 0, uncertain: 1, clean: 2, not_judged: 3, not_covered: 4 };

function runPayload(run: LoadedRun) {
  const bound = run.resultState === 'bound';
  const comments = [...run.entry.reviewComments]
    .sort((a, b) => OUTCOME_ORDER[a.outcome] - OUTCOME_ORDER[b.outcome] || a.createdAt.localeCompare(b.createdAt))
    .map((c) => {
      const resolved: NormRecord[] = [];
      for (const k of c.recordKeys) {
        const rec = run.records.get(k);
        if (rec) resolved.push(rec);
      }
      const primary = resolved[0] ?? null;
      return {
        id: c.id,
        url: c.url,
        body: c.body,
        createdAt: c.createdAt,
        path: c.path,
        line: c.line,
        startLine: c.startLine,
        outcome: c.outcome,
        note: c.note,
        recordKey: primary ? primary.id : null,
        otherRecords: resolved.slice(1).map((o) => summaryOf(run, o)),
        record: primary ? summaryOf(run, primary) : null,
        verdict: markVerdict(run, primary, commentVerdict(c, primary, bound)),
        nestedNote: primary ? outerLine(run, primary.id) ?? innerLine(run, primary.id) : null,
      };
    });

  const notes = run.entry.recordNotes ?? {};
  const dagOnly = dagOnlyFindings(run).map((r) => ({
    record: summaryOf(run, r),
    verdict: markVerdict(run, r, recordVerdict(r, null)),
    nestedNote: outerLine(run, r.id),
    note: notes[r.id] ?? null,
  }));

  const commented = commentedKeys(run);
  type RestGroup = 'uncertain' | 'clean' | 'excluded' | 'unclassified';
  const group = (b: Bucket): RestGroup => (b === 'uncertain' || b === 'finding' ? 'uncertain' : b === 'clean' ? 'clean' : 'excluded');
  const judgedRest = [...run.records.values()]
    .filter((r) => r.bucket !== 'finding' && !commented.has(r.id))
    .map((r) => ({
      record: summaryOf(run, r),
      group: group(r.bucket),
      verdict: markVerdict(run, r, recordVerdict(r, null)),
      note: notes[r.id] ?? null,
      expandable: true,
    }));
  const unjudgedRest = run.unjudgedItems.map((u) => {
    const unclassified = u.bucket === 'unclassified';
    return {
      record: {
        key: u.key,
        name: u.name,
        fullName: u.fullName,
        file: u.file,
        lineStart: u.lineStart,
        lineEnd: u.lineEnd,
        bucket: u.bucket,
        bucketLabel: BUCKET_LABEL[u.bucket],
        layer: unclassified ? 'unknown' : null,
        unclassified,
      },
      group: unclassified ? 'unclassified' : group(u.bucket),
      verdict: unclassified
        ? '계층 미분류(판정 없음)'
        : u.excludedReason !== null
          ? `대상 아님: ${u.excludedReason}`
          : `${BUCKET_LABEL[u.bucket]}(판정 없음)`,
      note: notes[u.key] ?? null,
      expandable: false,
    };
  });
  const restItems = [...judgedRest, ...unjudgedRest].sort(
    (a, b) => a.record.file.localeCompare(b.record.file) || a.record.lineStart - b.record.lineStart,
  );
  const countOf = (g: RestGroup) => restItems.filter((i) => i.group === g).length;

  return {
    run: runRow(run),
    comments,
    dagOnly,
    rest: {
      counts: {
        uncertain: countOf('uncertain'),
        clean: countOf('clean'),
        excluded: countOf('excluded'),
        unclassified: countOf('unclassified'),
      },
      items: restItems,
    },
  };
}

const GENERIC_ORDER: Record<GenericBucket, number> = { finding: 0, uncertain: 1, clean: 2, excluded: 3 };

function genericSummary(run: LoadedRun, it: GenericItem) {
  return {
    key: it.key,
    bucket: it.bucket,
    bucketLabel: GENERIC_BUCKET_LABEL[it.bucket],
    report: it.report,
    note: run.entry.recordNotes?.[it.key] ?? null,
  };
}

// generic 결과의 PR 화면: 버킷 순서 → 파일 → 줄 순으로 모든 항목(report 원본)을 싣는다.
function genericRunPayload(run: LoadedRun, gen: GenericRun) {
  const items = [...gen.items.values()]
    .sort(
      (a, b) =>
        GENERIC_ORDER[a.bucket] - GENERIC_ORDER[b.bucket] ||
        a.report.file.localeCompare(b.report.file) ||
        a.report.lineStart - b.report.lineStart,
    )
    .map((it) => genericSummary(run, it));
  return { kind: 'generic', run: runRow(run), counts: gen.buckets, items };
}

function genericDetailPayload(run: LoadedRun, it: GenericItem) {
  return {
    kind: 'generic',
    runId: run.entry.id,
    name: it.report.subject,
    ...genericSummary(run, it),
    comments: run.entry.reviewComments
      .filter((c) => c.recordKeys.includes(it.key))
      .map((c) => ({ id: c.id, url: c.url, body: c.body, outcome: c.outcome, note: c.note })),
    trace: {
      roots: it.metaRoots,
      parents: it.metaParents,
      fullState: it.value,
      answers: it.report.answers,
    },
    rawUrl: `/api/runs/${encodeURIComponent(run.entry.id)}/records/${encodeURIComponent(it.key)}/raw`,
  };
}

/* --------------------------- DAG API 페이로드 --------------------------- */

// runtime.incomplete 원본에서 노드별 item 수만 집계한다(itemIds 원본은 보존).
function dagRunPayload(run: LoadedRun) {
  const rt = run.runtime;
  const errorsByNode: Record<string, number> = {};
  const incompleteByNode: Record<string, number> = {};
  if (rt) {
    for (const e of rt.errors) {
      if (isObj(e) && isStr(e.nodeId)) errorsByNode[e.nodeId] = (errorsByNode[e.nodeId] ?? 0) + 1;
    }
    for (const e of rt.incomplete) {
      if (!isObj(e) || !isStr(e.nodeId)) continue;
      const items = isArr(e.itemIds) ? e.itemIds.length : 0;
      incompleteByNode[e.nodeId] = (incompleteByNode[e.nodeId] ?? 0) + items;
    }
  }
  return {
    run: runRow(run),
    runtime: rt
      ? {
          status: rt.status,
          nodes: rt.nodes,
          errors: rt.errors,
          incomplete: rt.incomplete,
          summary: { errorsByNode, incompleteByNode },
        }
      : null,
  };
}

// item id '<nodeId>.<port>#<index>'의 nodeId(id/port 모두 '.'·'#' 없음).
function nodeOfItemId(id: string): string | null {
  const hash = id.lastIndexOf('#');
  const base = hash >= 0 ? id.slice(0, hash) : id;
  const dot = base.indexOf('.');
  if (dot <= 0) return null;
  return base.slice(0, dot);
}

// 레코드 추적: meta.roots/parents 원본 + Jev에 실제 보낸 state(judgeStates로 재구성) + 답 원본.
function traceOf(r: NormRecord, dag: LoadedDag) {
  const parentState = r.metaParents.find((p) => nodeOfItemId(p) === 'states') ?? r.metaParents[0] ?? null;
  const judge = dag.dag ? dag.dag.judgeStatesFields : [];
  const jev = judge.length > 0 ? reconstructJevState(judge, r.fullState, parentState) : null;
  return {
    roots: r.metaRoots,
    parents: r.metaParents,
    jevInput: jev === null ? null : jev.value,
    jevInputError: jev === null ? (judge.length === 0 ? 'judgeStates 노드를 규칙에서 찾지 못함' : null) : jev.error,
    fullState: r.fullState,
    answers: r.answersRaw,
    usage: r.usage,
  };
}

function answerView(a: ChoiceAnswer | null, order: readonly string[], shortMap: Record<string, string>) {
  if (!a) return null;
  const keys = [...order, ...Object.keys(a.probabilities).filter((k) => !order.includes(k))];
  return {
    choice: a.choice,
    confidence: a.confidence,
    probabilities: keys.map((k) => ({ key: k, label: labelOf(shortMap, k), p: a.probabilities[k] ?? null })),
  };
}

function judgmentSentences(r: NormRecord): string[] {
  const own = answer(r, 'ownership');
  const chg = answer(r, 'change');
  const dist = (a: ChoiceAnswer, order: readonly string[], map: Record<string, string>) =>
    order.map((k) => `${labelOf(map, k)} ${pct(a.probabilities[k])}`).join(' · ');
  const out: string[] = [];
  out.push(
    own
      ? `소유: ${labelOf(OWNERSHIP_LABEL, own.choice)} — ${dist(own, ownershipOrder(own), OWNERSHIP_SHORT)}`
      : '소유: 모델 답변 정보 없음',
  );
  out.push(
    chg
      ? `변경: ${labelOf(CHANGE_LABEL, chg.choice)} — ${dist(chg, ['new_or_worsened', 'existing', 'unknown'], CHANGE_SHORT)}`
      : '변경: 모델 답변 정보 없음',
  );
  const dec = answer(r, 'decision');
  if (dec !== null) {
    out.push('finding = 판정 계층(presentation·infrastructure) AND 계층 금지 책임 확률 ≥0.7 AND 신규·악화 확률 ≥0.7 AND 결정 후보 목록 생략 없음 AND 판정 근거 결정이 이번 PR 변경 줄에 있음');
    const shown = dec.choice === 'none' || dec.choice === 'unlisted' ? ['none', 'unlisted'] : [dec.choice, 'none', 'unlisted'];
    out.push(`근거 결정: ${labelOf(DECISION_LABEL, dec.choice)} — ${dist(dec, shown, DECISION_SHORT)}`);
  } else {
    out.push('finding = 정책 소유 AND (신규·악화 OR 순수 추가된 함수)');
  }
  if (r.inPureAddition === true) {
    out.push('diff 사실: 이 함수는 이번 PR에서 통째로 추가됨(순수 추가)');
    if (dec === null && r.bucket === 'finding' && (chg === null || chg.choice !== 'new_or_worsened')) {
      out.push('이 finding은 변경 답변이 아니라 순수 추가 diff 사실로 성립');
    }
  } else if (r.inPureAddition === null) {
    out.push('순수 추가 여부: 정보 없음');
  }
  return out;
}

function uncertainReasons(r: NormRecord): string[] | null {
  if (r.bucket !== 'uncertain') return null;
  const out: string[] = [];
  if (r.layer === 'unknown') {
    out.push('계층 unknown: 이 계층의 판정 기준이 정해지지 않아 finding으로 확정하지 않음(검토 필요)');
  }
  for (const g of gapReasons(r)) out.push(`증거 공백: ${g} — 자동 정상 처리하지 않음`);
  const own = answer(r, 'ownership');
  const chg = answer(r, 'change');
  if (own && own.choice === 'unknown') out.push(`모델이 소유를 모름으로 답함 (${pct(own.probabilities.unknown)})`);
  if (chg && chg.choice === 'unknown') out.push(`모델이 변경을 모름으로 답함 (${pct(chg.probabilities.unknown)})`);
  if (r.decisionsTruncated) out.push('결정 후보가 20개를 넘어 목록이 잘림 — finding으로 확정하지 않음');
  if (r.decisions !== null && answer(r, 'decision') === null) out.push('판정 근거 결정 답이 없음 — finding으로 확정하지 않음');
  const dec = answer(r, 'decision');
  if (dec !== null) {
    if (dec.choice === 'none') out.push(`모델이 판정 근거가 되는 업무 결정 없음으로 답함 (${pct(dec.probabilities.none)})`);
    else if (dec.choice === 'unlisted') out.push(`모델이 고른 결정이 후보 목록에 없음(목록 초과 또는 누락)`);
    else if (r.decisions !== null) {
      const hit = r.decisions.find((d) => d.label === dec.choice);
      if (hit && !hit.changed) {
        out.push('모델이 고른 판정 근거 결정이 이번 PR 변경 줄이 아니라 기존 코드 — finding 조건 불충족');
      }
    }
  }
  if (out.length === 0) {
    out.push(`모델 판단 애매: 소유 ${ownershipPhrase(own)} · 변경 ${changePhrase(chg)} — 자동 판정 기준에 못 미침`);
  }
  return out;
}


function matcherPattern(m: Record<string, unknown>): string | null {
  for (const k of ['prefix', 'contains', 'suffix', 'glob', 'pattern', 'path']) {
    const v = m[k];
    if (isStr(v)) return `${k}: ${v}`;
  }
  return null;
}

function coverageView(c: CoverageSide | null) {
  if (!c) return null;
  const tally: Record<string, number> = {};
  for (const r of c.unexploredReasons) tally[r] = (tally[r] ?? 0) + 1;
  return {
    emittedNodes: c.emittedNodes,
    budgetedNodes: c.budgetedNodes,
    skippedIntrinsicOperators: c.skippedIntrinsicOperatorIds.length,
    unbudgetedExternalLeaves: c.unbudgetedExternalLeafIds.length,
    unexplored: c.unexploredReasons.length,
    unexploredByReason: tally,
    incomplete: c.incomplete,
  };
}

export function detailPayload(run: LoadedRun, r: NormRecord, dag: LoadedDag) {
  const comments = run.entry.reviewComments
    .filter((c) => c.recordKeys.includes(r.id))
    .map((c) => ({
      id: c.id,
      url: c.url,
      body: c.body,
      startLine: c.startLine,
      line: c.line,
      outcome: c.outcome,
      note: c.note,
    }));
  const own = answer(r, 'ownership');
  const chg = answer(r, 'change');
  const matchers = r.head.subject.matchedMatcherIds.map((id) => {
    const m = run.profileMatchers.get(id);
    return {
      id,
      layer: m && isStr(m.layer) ? m.layer : null,
      certainty: m && isStr(m.certainty) ? m.certainty : null,
      evidence: m && isArr(m.evidence) ? m.evidence.filter(isStr) : [],
      pattern: m ? matcherPattern(m) : null,
    };
  });
  const helpers = r.head.members
    .filter((m) => m.role !== 'subject')
    .map((m) => ({
      name: m.name,
      fullName: m.fullName,
      file: m.file,
      lineStart: m.lineStart,
      lineEnd: m.lineEnd,
      depth: m.depth,
      isExternal: m.isExternal,
      bodyStatus: m.bodyStatus,
      layer: m.layer,
      // 멤버 rpcPath 키가 있으면 그 값, 없으면 subject 호출 행 중 이 멤버를 candidateIds로 가진 rpc 호출의 경로.
      // rpcPathPresent=false면 구 형식(어디에도 rpcPath 키 없음), rpcPaths=[]면 rpc 연결 없음.
      rpcPathPresent: m.rpcPath !== undefined || r.head.subject.rpcCallsPresent,
      rpcPaths: m.rpcPath !== undefined
        ? m.rpcPath === null ? [] : [m.rpcPath]
        : r.head.subject.rpcCalls.filter((c) => c.candidateIds.includes(m.nodeId)).map((c) => c.rpcPath),
    }))
    .sort((a, b) => (a.depth ?? 99) - (b.depth ?? 99));
  const baseSubject = r.base ? r.base.subject : null;
  const dec = answer(r, 'decision');
  return {
    ...summaryOf(run, r),
    runId: run.entry.id,
    verdict: markVerdict(run, r, recordVerdict(r, null)),
    pairing: r.pairing,
    comments,
    nested: { outer: outerLine(run, r.id), inner: innerLine(run, r.id) },
    trace: traceOf(r, dag),
    code: {
      fileStatus: r.fileStatus,
      hunks: r.hunks,
      head: {
        lineStart: r.lineStart,
        source: r.head.subject.sourceCode,
        owned: r.head.subject.ownedSourceCode,
        // annotatedPresent=false면 구 형식. 줄 형식은 `${'+'|' '} ${줄}| ${코드}`(AnnotateLines).
        annotatedPresent: r.head.subject.annotatedSourcePresent,
        annotated: r.head.subject.annotatedSource,
      },
      base: baseSubject
        ? {
            file: baseSubject.file,
            lineStart: baseSubject.lineStart,
            lineEnd: baseSubject.lineEnd,
            source: baseSubject.sourceCode,
          }
        : null,
    },
    judgment: {
      ownership: own ? answerView(own, ownershipOrder(own), OWNERSHIP_SHORT) : null,
      change: answerView(chg, ['new_or_worsened', 'existing', 'unknown'], CHANGE_SHORT),
      sentences: judgmentSentences(r),
      decision: answerView(dec, [], DECISION_SHORT),
    },
    // 판정 근거 결정: answer.choice가 dN이면 entries에서 같은 label을 찾는다. present=false면 구 형식.
    decision: {
      present: r.decisions !== null || dec !== null,
      choice: dec ? dec.choice : null,
      choiceLabel: dec ? labelOf(DECISION_LABEL, dec.choice) : null,
      entries: (r.decisions ?? []).map((d) => ({ ...d, file: r.file })),
      entriesPresent: r.decisions !== null,
      truncated: r.decisionsTruncated,
    },
    uncertainReasons: uncertainReasons(r),
    layerBasis: { layer: r.layer, profileId: run.profileId, matchers },
    more: {
      helpers,
      coverage: r.traversalCoverage
        ? { head: coverageView(r.traversalCoverage.head), base: coverageView(r.traversalCoverage.base) }
        : null,
      evidenceIncomplete: r.evidenceIncomplete,
      model: r.model,
      usage: r.usage,
      rawUrl: `/api/runs/${encodeURIComponent(run.entry.id)}/records/${encodeURIComponent(r.id)}/raw`,
    },
  };
}

/* ------------------------------ 로딩 ------------------------------ */

interface Loaded {
  readonly indexBody: string;
  // ruleId → DAG. 최상위 rule(index.rule.id)이 기본이며 /api/dag가 그것을 준다.
  readonly defaultRuleId: string;
  readonly dags: ReadonlyMap<string, { readonly dag: LoadedDag; readonly body: string }>;
  readonly runs: ReadonlyMap<string, { readonly run: LoadedRun; readonly body: string; readonly dagBody: string }>;
  readonly staticBodies: ReadonlyMap<string, { body: string; type: string }>;
}

// 최상위 rule과 실행별 ruleId/ruleFile을 모아 규칙 목록을 만든다. 같은 id가 다른 파일(path/sha256)을
// 가리키면 문제로 보고한다(최상위 rule id를 재사용하는 실행도 같은 파일이어야 함).
function collectRules(index: IndexFile, problems: string[]): IndexFile['rule'][] {
  const byId = new Map<string, IndexFile['rule']>([[index.rule.id, index.rule]]);
  index.runs.forEach((run, i) => {
    if (run.ruleId === null || run.ruleFile === null) return;
    const prev = byId.get(run.ruleId);
    if (prev === undefined) {
      byId.set(run.ruleId, { id: run.ruleId, path: run.ruleFile.path, sha256: run.ruleFile.sha256 });
    } else if (prev.path !== run.ruleFile.path || prev.sha256 !== run.ruleFile.sha256) {
      problems.push(
        `${INDEX_FILE}.runs[${i}].ruleFile: ruleId ${run.ruleId}가 이미 다른 규칙 파일(${prev.path} ${prev.sha256.slice(0, 7)})을 가리킴`,
      );
    }
  });
  return [...byId.values()];
}

export function loadAll(artifactsDir: string): Loaded {
  const problems: string[] = [];
  let indexRoot: unknown = null;
  try {
    indexRoot = JSON.parse(readFileSync(join(artifactsDir, INDEX_FILE), 'utf8'));
  } catch (err) {
    problems.push(`${INDEX_FILE}: 읽기/파싱 실패 (${err instanceof Error ? err.message : String(err)})`);
  }
  const index = problems.length === 0 ? parseIndex(indexRoot, problems) : null;
  const rules = index && problems.length === 0 ? collectRules(index, problems) : [];
  const loadedRuns: LoadedRun[] = [];
  if (index && problems.length === 0) {
    for (const entry of index.runs) loadedRuns.push(loadRun(entry, index.rule.id, artifactsDir, problems));
  }
  if (!index || problems.length > 0) {
    const shown = problems.slice(0, 40).map((p) => `  - ${p}`).join('\n');
    const more = problems.length > 40 ? `\n  ... 외 ${problems.length - 40}건` : '';
    throw new Error(`아티팩트 검증 실패 (${problems.length}건, ${resolve(artifactsDir)}):\n${shown}${more}`);
  }

  const dags = new Map<string, { dag: LoadedDag; body: string }>();
  for (const rule of rules) {
    const dag = loadDag(rule);
    dags.set(rule.id, { dag, body: JSON.stringify(dagPayload(dag)) });
  }
  const runs = new Map<string, { run: LoadedRun; body: string; dagBody: string }>();
  for (const run of loadedRuns) {
    const body = JSON.stringify(run.generic ? genericRunPayload(run, run.generic) : runPayload(run));
    runs.set(run.entry.id, { run, body, dagBody: JSON.stringify(dagRunPayload(run)) });
  }

  const staticBodies = new Map<string, { body: string; type: string }>();
  for (const [route, def] of Object.entries(STATIC_FILES)) {
    staticBodies.set(route, { body: readFileSync(join(VIEWER_DIR, def.file), 'utf8'), type: def.type });
  }
  return {
    indexBody: JSON.stringify(indexPayload(index, loadedRuns, rules)),
    defaultRuleId: index.rule.id,
    dags,
    runs,
    staticBodies,
  };
}

/* ------------------------------ HTTP ------------------------------ */

const JSON_TYPE = 'application/json; charset=utf-8';

function respond(req: Request, body: string, type: string, status = 200, extra: Record<string, string> = {}): Response {
  const headers: Record<string, string> = {
    ...SECURITY_HEADERS,
    'Content-Type': type,
    'Content-Length': String(Buffer.byteLength(body)),
    ...extra,
  };
  return new Response(req.method === 'HEAD' ? null : body, { status, headers });
}

function json(req: Request, obj: unknown, status = 200): Response {
  return respond(req, JSON.stringify(obj), JSON_TYPE, status);
}

export function route(req: Request, loaded: Loaded): Response {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return new Response(JSON.stringify({ error: 'method_not_allowed' }), {
      status: 405,
      headers: { ...SECURITY_HEADERS, Allow: 'GET, HEAD', 'Content-Type': JSON_TYPE },
    });
  }
  let url: URL;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    return json(req, { error: 'bad_request' }, 400);
  }
  const pathname = url.pathname;
  const staticFile = loaded.staticBodies.get(pathname);
  if (staticFile) return respond(req, staticFile.body, staticFile.type);
  if (pathname === '/api/index') return respond(req, loaded.indexBody, JSON_TYPE);
  if (pathname === '/api/dag') {
    // ?rule=<ruleId>가 없으면 최상위 rule의 DAG.
    const dag = loaded.dags.get(url.searchParams.get('rule') ?? loaded.defaultRuleId);
    return dag ? respond(req, dag.body, JSON_TYPE) : json(req, { error: 'not_found' }, 404);
  }

  let parts: string[];
  try {
    parts = pathname.split('/').filter((p) => p.length > 0).map((p) => decodeURIComponent(p));
  } catch {
    return json(req, { error: 'bad_request' }, 400);
  }
  if (parts[0] !== 'api' || parts[1] !== 'runs' || parts.length < 3) return json(req, { error: 'not_found' }, 404);
  const entry = loaded.runs.get(parts[2] ?? '');
  if (!entry) return json(req, { error: 'not_found' }, 404);
  if (parts.length === 3) return respond(req, entry.body, JSON_TYPE);
  if (parts.length === 4 && parts[3] === 'dag') return respond(req, entry.dagBody, JSON_TYPE);
  if (parts[3] !== 'records' || parts.length < 5 || parts.length > 6) return json(req, { error: 'not_found' }, 404);
  const key = parts[4] ?? '';
  const rec = entry.run.records.get(key);
  const gen = entry.run.generic?.items.get(key);
  if (!rec && !gen) return json(req, { error: 'not_found' }, 404);
  if (parts.length === 5) {
    if (gen) return json(req, genericDetailPayload(entry.run, gen));
    const dag = loaded.dags.get(entry.run.ruleId);
    if (!rec || !dag) return json(req, { error: 'not_found' }, 404);
    return json(req, detailPayload(entry.run, rec, dag.dag));
  }
  if (parts[5] !== 'raw') return json(req, { error: 'not_found' }, 404);
  const fileName = `${entry.run.entry.id}-${key.replace(/[^A-Za-z0-9._-]/g, '_')}.json`;
  return respond(req, JSON.stringify(gen ? gen.raw : rec?.raw, null, 2), JSON_TYPE, 200, {
    'Content-Disposition': `attachment; filename="${fileName}"`,
  });
}

/* ------------------------------ 진입점 ------------------------------ */

interface Args {
  host: string;
  port: number;
  artifacts: string | null;
}

function usage(): never {
  console.error('사용법: bun scripts/review-viewer/server.ts --artifacts DIR [--host 127.0.0.1] [--port 8088]');
  process.exit(2);
}

function parseArgs(argv: readonly string[]): Args {
  const args: Args = { host: DEFAULT_HOST, port: DEFAULT_PORT, artifacts: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i] ?? '';
    const take = (flag: string): string | undefined => {
      if (a === flag) {
        i += 1;
        return argv[i];
      }
      if (a.startsWith(`${flag}=`)) return a.slice(flag.length + 1);
      return undefined;
    };
    const host = take('--host');
    if (host !== undefined) {
      args.host = host;
      continue;
    }
    const port = take('--port');
    if (port !== undefined) {
      args.port = Number(port);
      continue;
    }
    const artifacts = take('--artifacts');
    if (artifacts !== undefined) {
      args.artifacts = artifacts;
      continue;
    }
    console.error(`알 수 없는 인자: ${a}`);
    usage();
  }
  if (!Number.isInteger(args.port) || args.port < 0 || args.port > 65535) {
    console.error(`유효하지 않은 포트: ${args.port}`);
    usage();
  }
  if (args.artifacts === null) usage();
  return args;
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const artifactsDir = resolve(args.artifacts ?? '');
  let loaded: Loaded;
  try {
    loaded = loadAll(artifactsDir);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
  const server = Bun.serve({ hostname: args.host, port: args.port, fetch: (req) => route(req, loaded) });
  console.log(`Codicta 리뷰 대조 뷰어: http://${args.host}:${server.port}`);
  console.log(`아티팩트 디렉터리: ${artifactsDir}`);
  for (const [ruleId, { dag }] of loaded.dags) {
    if (dag.ruleMismatch === true) console.error(`  경고: 규칙 ${ruleId} 파일이 index.json의 sha256과 다름(ruleMismatch)`);
    for (const p of dag.problems) console.error(`  규칙 ${ruleId} DAG 문제: ${p}`);
  }
  for (const { run } of loaded.runs.values()) {
    const size = run.generic ? run.generic.items.size : run.records.size;
    console.log(`  ${run.entry.id}: ${run.resultState} rule=${run.ruleId} records=${size} comments=${run.entry.reviewComments.length}`);
  }
}

if (import.meta.main) main();
