'use strict';
/*
 * Codicta 리뷰 대조 뷰어 프런트엔드 (의존성 없음).
 * 라우팅: #/ (홈) · #/pr/<runId> (PR) · #/pr/<runId>/<recordKey> (카드 확장) · #/dag (규칙 DAG) · #/dag/<runId> (실행 통계) · #/dag/<runId>/<recordKey> (레코드 경로)
 * 값이 없으면 "정보 없음"으로 표시하고 추정값을 채우지 않는다. 문장은 서버가 필드에서 만든 것을 그대로 쓴다.
 */

const NA = '정보 없음';
const OLD_FORMAT = '없음(구 형식)';
const statusEl = document.getElementById('status');
const viewEl = document.getElementById('view');
const topMetaEl = document.getElementById('topbar-meta');
const navReviewEl = document.getElementById('nav-review');
const navDagEl = document.getElementById('nav-dag');

function setNav(page) {
  navReviewEl.classList.toggle('active', page !== 'dag');
  navDagEl.classList.toggle('active', page === 'dag');
}

const OUTCOME = {
  finding: { label: '찾음', cls: 'b-found' },
  uncertain: { label: '검토 필요', cls: 'b-review' },
  clean: { label: '놓침', cls: 'b-missed' },
  not_judged: { label: '대상 아님', cls: 'b-na' },
  not_covered: { label: '대상 아님', cls: 'b-na' },
};

const cache = new Map();
let current = { runId: null, key: null };

/* ------------------------------ 유틸 ------------------------------ */

function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? '' : String(v));
    }
  }
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

// 서버 문장의 `이름`을 <code>로 표시한다.
function richText(text) {
  const frag = document.createDocumentFragment();
  String(text).split('`').forEach((part, i) => {
    if (part.length === 0) return;
    frag.append(i % 2 === 1 ? el('code', null, part) : document.createTextNode(part));
  });
  return frag;
}

function orNA(v) {
  return v === null || v === undefined || v === '' ? NA : String(v);
}

function short(sha) {
  return typeof sha === 'string' && sha.length > 0 ? sha.slice(0, 7) : NA;
}

function usd(cost) {
  return cost ? `$${cost.usd.toFixed(2)}` : NA;
}

function num(n) {
  return typeof n === 'number' ? n.toLocaleString('ko-KR') : NA;
}

function lineRange(start, end) {
  if (typeof start !== 'number' && typeof end !== 'number') return NA;
  if (typeof start !== 'number' || start === end) return String(end);
  if (typeof end !== 'number') return String(start);
  return `${start}–${end}`;
}

function recordLoc(r) {
  return `${r.file}:${lineRange(r.lineStart, r.lineEnd)}`;
}

// 분석 커밋(rev)에 고정된 GitHub blob 링크. repo가 없으면 링크를 만들지 않는다.
function blobUrl(run, file, start, end, rev) {
  if (!run || typeof run.repo !== 'string' || run.repo.length === 0 || typeof file !== 'string') return null;
  const sha = typeof rev === 'string' && rev.length > 0 ? rev : run.head;
  if (typeof sha !== 'string' || sha.length === 0) return null;
  const path = file.split('/').map(encodeURIComponent).join('/');
  let frag = '';
  if (typeof start === 'number' && typeof end === 'number' && end > start) frag = `#L${start}-L${end}`;
  else if (typeof start === 'number') frag = `#L${start}`;
  else if (typeof end === 'number') frag = `#L${end}`;
  return `https://github.com/${run.repo}/blob/${encodeURIComponent(sha)}/${path}${frag}`;
}

// 레코드 위치 텍스트. 분석 커밋 기준 blob 링크가 있으면 링크로, 없으면 텍스트로 둔다.
function locLink(run, r, rev) {
  const url = blobUrl(run, r.file, r.lineStart, r.lineEnd, rev);
  if (!url) return el('span', { class: 'loc' }, recordLoc(r));
  return el('a', { class: 'loc', href: url, target: '_blank', rel: 'noopener noreferrer' }, recordLoc(r));
}

// 파일 단위 코멘트(GitHub subject_type=file): line=1, startLine=null. 줄 강조하지 않는다.
function isFileLevel(c) {
  return c.line === 1 && c.startLine === null;
}

// 메모는 3줄까지 보인다. 3줄을 넘칠 때만 '… 더보기' 토글을 보이고, 펼치면 '접기'로 바뀐다.
// 접힌 <details> 안에서는 크기가 0이라 ResizeObserver로 실제 배치 후에 넘침을 잰다.
function noteLine(note) {
  if (!note) return null;
  const p = el('p', { class: 'note' }, `확인 메모: ${note}`);
  const toggle = el('button', { type: 'button', class: 'note-toggle', hidden: true }, '… 더보기');
  const flip = (e) => {
    e.stopPropagation();
    const expanded = p.classList.toggle('expanded');
    toggle.textContent = expanded ? '접기' : '… 더보기';
  };
  toggle.addEventListener('click', flip);
  p.addEventListener('click', (e) => {
    if (!toggle.hidden) flip(e);
  });
  new ResizeObserver(() => {
    if (p.classList.contains('expanded') || p.clientHeight === 0) return;
    toggle.hidden = p.scrollHeight <= p.clientHeight + 1;
  }).observe(p);
  return el('div', { class: 'note-wrap' }, p, toggle);
}

function pctText(p) {
  return typeof p === 'number' ? `${Math.round(p * 100)}%` : NA;
}

async function getJson(url) {
  if (cache.has(url)) return cache.get(url);
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const body = await res.json();
  cache.set(url, body);
  return body;
}

function prHash(runId, key) {
  const base = `#/pr/${encodeURIComponent(runId)}`;
  return key ? `${base}/${encodeURIComponent(key)}` : base;
}

// 실행 없이 규칙만 볼 때는 '#/dag?rule=<ruleId>'(없으면 index.json 최상위 rule).
function dagHash(runId, key, rule) {
  if (!runId) return rule ? `#/dag?rule=${encodeURIComponent(rule)}` : '#/dag';
  const base = `#/dag/${encodeURIComponent(runId)}`;
  return key ? `${base}/${encodeURIComponent(key)}` : base;
}

function parseHash() {
  const raw = location.hash.replace(/^#\/?/, '');
  const q = raw.indexOf('?');
  const path = q >= 0 ? raw.slice(0, q) : raw;
  const query = new URLSearchParams(q >= 0 ? raw.slice(q + 1) : '');
  const parts = path.split('/').filter((p) => p.length > 0);
  const page = parts[0];
  if ((page === 'pr' && parts[1]) || page === 'dag') {
    try {
      return {
        page,
        runId: parts[1] ? decodeURIComponent(parts[1]) : null,
        key: parts[2] ? decodeURIComponent(parts.slice(2).join('/')) : null,
        rule: page === 'dag' ? query.get('rule') : null,
      };
    } catch {
      return { page: 'home' };
    }
  }
  return { page: 'home' };
}

function showStatus(text, isError) {
  statusEl.textContent = text;
  statusEl.hidden = text === null;
  statusEl.classList.toggle('error', Boolean(isError));
}

/* ------------------------------ 홈 ------------------------------ */

function outcomeBar(o) {
  const segs = [
    ['b-found', '찾음', o.finding],
    ['b-review', '검토', o.uncertain],
    ['b-missed', '놓침', o.clean],
    ['b-na', '대상 아님', o.not_judged + o.not_covered],
  ];
  return el(
    'span',
    { class: 'bar' },
    ...segs.map(([cls, label, n]) => el('span', { class: `seg ${cls}${n === 0 ? ' zero' : ''}`, title: label }, `${label} ${n}`)),
  );
}

// generic report 결과의 버킷 개수(finding/검토 필요/정상/대상 아님).
const GENERIC_BUCKETS = [
  ['finding', 'finding', 'b-found'],
  ['uncertain', '검토 필요', 'b-review'],
  ['clean', '정상', 'b-clean'],
  ['excluded', '대상 아님', 'b-na'],
];

function bucketBar(b) {
  return el(
    'span',
    { class: 'bar' },
    ...GENERIC_BUCKETS.map(([k, label, cls]) => el('span', { class: `seg ${cls}${b[k] === 0 ? ' zero' : ''}`, title: label }, `${label} ${b[k]}`)),
  );
}

function runTable(runs) {
  const rows = runs.map((r) => {
    let titleCell = el('td', { class: 'title' }, r.title);
    if (r.status !== 'completed') {
      titleCell = el('td', { class: 'title' }, r.title, el('div', { class: 'fail' }, `실행 실패: ${orNA(r.error)}`));
    } else if (r.resultState !== 'bound') {
      titleCell = el('td', { class: 'title' }, r.title, el('div', { class: 'fail' }, orNA(r.resultMessage)));
    }
    return el(
      'tr',
      { class: 'row-link', tabindex: '0', onclick: () => { location.hash = prHash(r.id); }, onkeydown: (e) => { if (e.key === 'Enter') location.hash = prHash(r.id); } },
      el('td', null, el('a', { href: r.url, target: '_blank', rel: 'noopener noreferrer', onclick: (e) => e.stopPropagation() }, `#${r.pr}`)),
      titleCell,
      el('td', { class: 'num' }, String(r.commentCount)),
      el('td', null, r.buckets ? bucketBar(r.buckets) : outcomeBar(r.outcomes)),
      el('td', { class: 'num' }, r.dagOnlyFindings === null ? NA : String(r.dagOnlyFindings)),
      el('td', { class: 'num' }, usd(r.cost)),
    );
  });
  return el(
    'table',
    { class: 'pr-table' },
    el('thead', null, el('tr', null, ...['PR', '제목', '리뷰 지적', '결과', 'DAG만 찾은 finding', 'Jev 비용'].map((h) => el('th', null, h)))),
    el('tbody', null, ...rows),
  );
}

// 실행을 규칙별로 묶는다(index.json 규칙 순서, 최상위 rule 먼저). 실행이 없는 규칙은 생략한다.
function renderHome(data) {
  topMetaEl.textContent = `규칙 ${data.rules.map((r) => r.id).join(', ')} · 리뷰어 ${data.reviewer}`;
  const s = data.summary;
  const summary = s.comments + s.dagOnly > 0 || data.runs.some((r) => r.buckets === null)
    ? el(
        'p',
        { class: 'summary' },
        `도메인 누수 지적 ${s.comments}건 → DAG finding ${s.finding} · 검토 필요 ${s.uncertain} · 놓침 ${s.missed} · 분석 대상 아님 ${s.notApplicable} / DAG만 찾은 finding ${s.dagOnly}건`,
      )
    : null;
  const groups = data.rules
    .map((rule) => ({ rule, runs: data.runs.filter((r) => r.ruleId === rule.id) }))
    .filter((g) => g.runs.length > 0)
    .map((g) =>
      el(
        'section',
        { class: 'rule-group' },
        el(
          'h2',
          { class: 'rule-head' },
          el('code', null, g.rule.id),
          el('span', { class: 'count' }, `실행 ${g.runs.length}개`),
          el('a', { class: 'dag-link', href: dagHash(null, null, g.rule.id) }, '규칙 DAG ->'),
        ),
        el('p', { class: 'meta' }, `${g.rule.path} (${short(g.rule.sha256)})`),
        runTable(g.runs),
      ),
    );
  viewEl.replaceChildren(...[summary, ...groups].filter((x) => x), el('p', { class: 'foot' }, `생성 ${orNA(data.generatedAt)}`));
}

/* ------------------------------ PR 화면 ------------------------------ */

function toggleKey(runId, key) {
  location.hash = prHash(runId, current.key === key ? null : key);
}

function cardShell(runId, key, children) {
  const detail = el('div', { class: 'detail', hidden: true });
  const card = el('article', { class: key ? 'card expandable' : 'card', 'data-key': key || '' }, ...children, detail);
  if (key) {
    card.addEventListener('click', (e) => {
      if (e.target.closest('a, .detail, .comment-body, button, summary')) return;
      toggleKey(runId, key);
    });
  }
  return card;
}

function commentCard(run, c) {
  const o = OUTCOME[c.outcome];
  let loc = el('span', { class: 'loc' }, '파일 정보 없음');
  if (c.path !== null) {
    const text = isFileLevel(c) ? `${c.path} · 파일 전체` : `${c.path}:${lineRange(c.startLine, c.line)}`;
    const url = isFileLevel(c) ? blobUrl(run, c.path, null, null, run.head) : blobUrl(run, c.path, c.startLine ?? c.line, c.line, run.head);
    loc = url ? el('a', { class: 'loc', href: url, target: '_blank', rel: 'noopener noreferrer' }, text) : el('span', { class: 'loc' }, text);
  }
  const body = el('p', { class: 'comment-body clamp', title: '클릭하면 전체 보기' }, c.body);
  body.addEventListener('click', () => body.classList.toggle('clamp'));
  return cardShell(run.id, c.recordKey, [
    el(
      'div',
      { class: 'card-head' },
      el('span', { class: `badge ${o.cls}` }, o.label),
      loc,
      el('a', { class: 'loc-aux', href: c.url, target: '_blank', rel: 'noopener noreferrer' }, '리뷰 코멘트 ↗'),
    ),
    body,
    el('p', { class: 'verdict' }, richText(c.verdict)),
    noteLine(c.note),
    c.nestedNote ? el('p', { class: 'nested' }, richText(c.nestedNote)) : null,
    c.otherRecords.length > 0
      ? el('p', { class: 'nested' }, '다른 연결 레코드: ', ...c.otherRecords.flatMap((r, i) => [i > 0 ? ', ' : null, el('a', { href: prHash(run.id, r.key), title: '이 레코드 상세 열기' }, el('code', null, r.name)), ' (', locLink(run, r, run.head), ')']))
      : null,
  ]);
}

function dagOnlyCard(run, item) {
  const r = item.record;
  return cardShell(run.id, r.key, [
    el('div', { class: 'card-head' }, el('span', { class: 'badge b-found' }, 'finding'), locLink(run, r, run.head)),
    el('p', { class: 'comment-body muted' }, '리뷰 코멘트 없음'),
    el('p', { class: 'verdict' }, richText(item.verdict)),
    noteLine(item.note),
    item.nestedNote ? el('p', { class: 'nested' }, richText(item.nestedNote)) : null,
  ]);
}

function restRow(run, item) {
  const r = item.record;
  const runId = run.id;
  const line = el('div', { class: 'rest-line' }, el('code', null, r.name), locLink(run, r, run.head), el('span', { class: 'rest-verdict' }, richText(item.verdict)));
  if (!item.expandable) return el('li', { class: 'rest-row static' }, line, noteLine(item.note));
  const detail = el('div', { class: 'detail', hidden: true });
  const row = el('li', { class: 'rest-row expandable', 'data-key': r.key }, line, noteLine(item.note), detail);
  row.addEventListener('click', (e) => {
    if (e.target.closest('a, .detail, button, summary')) return;
    toggleKey(runId, r.key);
  });
  return row;
}

function section(title, count, children, emptyText) {
  return el(
    'section',
    { class: 'block' },
    el('h2', null, title, el('span', { class: 'count' }, String(count))),
    children.length > 0 ? el('div', { class: 'cards' }, ...children) : el('p', { class: 'muted' }, emptyText),
  );
}

function prHeader(r) {
  const cost = r.cost
    ? `비용 ${usd(r.cost)} · Jev 호출 ${num(r.cost.jevCalls)} · 입력 토큰 ${num(r.cost.inputTokens)}`
    : `비용 ${NA}`;
  return el(
    'div',
    { class: 'pr-head' },
    el('a', { class: 'back', href: '#/' }, '← 전체'),
    el('h1', null, `#${r.pr} ${r.title}`, ' ', el('a', { href: r.url, target: '_blank', rel: 'noopener noreferrer', class: 'gh' }, 'GitHub ↗')),
    el('p', { class: 'meta' }, `규칙 ${r.ruleId} · 분석 커밋 ${short(r.head)} ← base ${short(r.base)} · ${cost}`),
    el('p', { class: 'meta pin-note' }, '분석 커밋 기준 결과이며 이후 PR 커밋에서 코드가 바뀌었을 수 있음 — 위치 링크는 모두 분석 커밋에 고정된 GitHub 코드입니다.'),
    r.status !== 'completed' ? el('p', { class: 'fail' }, `실행 ${r.status}: ${orNA(r.error)}`) : null,
    r.resultState !== 'bound' ? el('p', { class: 'fail' }, orNA(r.resultMessage)) : null,
  );
}

function renderPr(data) {
  const r = data.run;
  topMetaEl.textContent = '';
  const header = prHeader(r);

  const a = section('A. 리뷰 지적', data.comments.length, data.comments.map((c) => commentCard(r, c)), '이 PR에 기록된 리뷰 지적이 없음');
  const b = section('B. DAG가 추가로 찾은 finding (리뷰에 없던 위치)', data.dagOnly.length, data.dagOnly.map((i) => dagOnlyCard(r, i)), '없음');
  const restBlock = (title, items) =>
    el(
      'section',
      { class: 'block' },
      el(
        'details',
        { class: 'rest' },
        el('summary', null, el('span', { class: 'h2like' }, title)),
        items.length > 0 ? el('ul', { class: 'rest-list' }, ...items.map((i) => restRow(r, i))) : el('p', { class: 'muted' }, '없음'),
      ),
    );
  const review = data.rest.items.filter((i) => i.group === 'uncertain');
  const others = data.rest.items.filter((i) => i.group !== 'uncertain');
  const c = restBlock(`C. 검토 필요 ${review.length} (증거 불완전·모델 모름)`, review);
  const d = restBlock(`D. 정상·분석 제외 ${others.length}`, others);
  viewEl.replaceChildren(header, a, b, c, d);
}

/* ------------------------- PR 화면 (generic report) ------------------------- */

const GENERIC_BADGE = Object.fromEntries(GENERIC_BUCKETS.map(([k, label, cls]) => [k, { label, cls }]));

// report.file:lineStart-lineEnd 텍스트. headLink가 있으면 그 위치로, 없으면 report 범위로 분석 커밋 blob 링크.
function reportLoc(run, rep) {
  const text = `${rep.file}:${lineRange(rep.lineStart, rep.lineEnd)}`;
  const url = rep.headLink
    ? blobUrl(run, rep.headLink.file, rep.headLink.line, null, run.head)
    : blobUrl(run, rep.file, rep.lineStart, rep.lineEnd, run.head);
  return url ? el('a', { class: 'loc', href: url, target: '_blank', rel: 'noopener noreferrer' }, text) : el('span', { class: 'loc' }, text);
}

// report의 siteCode·근거 문장·증거·Jev 답(카드와 DAG 추적 패널 공용).
function reportParts(rep) {
  return [
    el('pre', { class: 'site-code' }, rep.siteCode),
    rep.reasons.length > 0 ? el('ul', { class: 'lines reasons' }, ...rep.reasons.map((s) => el('li', null, richText(s)))) : el('p', { class: 'muted' }, `근거 문장 ${NA}`),
    rep.evidence.length > 0
      ? el('ul', { class: 'lines evidence' }, ...rep.evidence.map((e) => el('li', null, el('span', { class: 'ev-label' }, e.label), ' ', el('span', { class: 'ev-text' }, e.text))))
      : null,
    rep.answers ? answersView(rep.answers) : el('p', { class: 'muted' }, `Jev 답 ${NA}`),
  ];
}

function reportCard(run, item) {
  const rep = item.report;
  const b = GENERIC_BADGE[item.bucket];
  return cardShell(run.id, item.key, [
    el(
      'div',
      { class: 'card-head' },
      el('span', { class: `badge ${b.cls}` }, b.label),
      rep.clause !== null ? el('span', { class: 'badge b-clause' }, rep.clause) : null,
      reportLoc(run, rep),
      el('code', { class: 'subject' }, rep.subject),
    ),
    ...reportParts(rep),
    noteLine(item.note),
  ]);
}

function renderGenericPr(data) {
  const r = data.run;
  topMetaEl.textContent = '';
  const counts = el('p', { class: 'summary' }, bucketBar(data.counts));
  const blocks = GENERIC_BUCKETS.map(([k, label]) => {
    const items = data.items.filter((i) => i.bucket === k);
    const cards = items.map((i) => reportCard(r, i));
    // finding·검토 필요는 펼쳐 두고 정상·대상 아님은 접는다(카드 확장 시 자동으로 열림).
    if (k === 'finding' || k === 'uncertain') return section(label, items.length, cards, '없음');
    return el(
      'section',
      { class: 'block' },
      el(
        'details',
        { class: 'rest' },
        el('summary', null, el('span', { class: 'h2like' }, label), el('span', { class: 'count' }, String(items.length))),
        cards.length > 0 ? el('div', { class: 'cards' }, ...cards) : el('p', { class: 'muted' }, '없음'),
      ),
    );
  });
  viewEl.replaceChildren(prHeader(r), counts, ...blocks);
}

/* ------------------------------ 카드 확장 ------------------------------ */

function inRanges(line, ranges) {
  return ranges.some(([s, e]) => line >= s && line <= e);
}

function codeTable(source, startLine, hunkRanges, commentRanges) {
  if (typeof source !== 'string') return el('p', { class: 'muted' }, `소스 ${NA}`);
  const lines = source.split('\n');
  const rows = lines.map((text, i) => {
    const n = startLine + i;
    const cls = ['code-line'];
    if (inRanges(n, hunkRanges)) cls.push('hunk');
    if (inRanges(n, commentRanges)) cls.push('commented');
    return el('tr', { class: cls.join(' ') }, el('td', { class: 'ln' }, String(n)), el('td', { class: 'src' }, text));
  });
  return el('div', { class: 'code-wrap' }, el('table', { class: 'code' }, el('tbody', null, ...rows)));
}

// AnnotateLines 출력(`+ 123| code` 변경 줄 / `  123| code` 그대로)을 표로 그리고 '+' 줄을 강조한다.
const ANNOTATED_LINE = /^([+ ]) (\d+)\| (.*)$/;
function annotatedTable(annotated, commentRanges) {
  const rows = annotated.split('\n').map((raw) => {
    const m = ANNOTATED_LINE.exec(raw);
    if (!m) return el('tr', { class: 'code-line' }, el('td', { class: 'mk' }, ''), el('td', { class: 'ln' }, ''), el('td', { class: 'src' }, raw));
    const n = Number(m[2]);
    const cls = ['code-line'];
    if (m[1] === '+') cls.push('hunk', 'changed-line');
    if (inRanges(n, commentRanges)) cls.push('commented');
    return el('tr', { class: cls.join(' ') }, el('td', { class: 'mk' }, m[1] === '+' ? '+' : ''), el('td', { class: 'ln' }, m[2]), el('td', { class: 'src' }, m[3]));
  });
  return el('div', { class: 'code-wrap' }, el('table', { class: 'code annotated' }, el('tbody', null, ...rows)));
}

function codeBlock(d, run) {
  const code = d.code;
  const headHunks = code.hunks.filter((h) => h.newLines > 0).map((h) => [h.newStart, h.newStart + h.newLines - 1]);
  const baseHunks = code.hunks.filter((h) => h.oldLines > 0).map((h) => [h.oldStart, h.oldStart + h.oldLines - 1]);
  const commentRanges = d.comments
    .filter((c) => typeof c.line === 'number' && !isFileLevel(c))
    .map((c) => [typeof c.startLine === 'number' ? c.startLine : c.line, c.line]);

  const holder = el('div', null, codeTable(code.head.source, code.head.lineStart, headHunks, commentRanges));
  let mode = 'head';
  const buttons = [];
  const setMode = (next) => {
    mode = mode === next ? 'head' : next;
    if (mode === 'owned') holder.replaceChildren(codeTable(code.head.owned, code.head.lineStart, headHunks, commentRanges));
    else if (mode === 'base') holder.replaceChildren(codeTable(code.base.source, code.base.lineStart, baseHunks, []));
    else if (mode === 'annotated') holder.replaceChildren(annotatedTable(code.head.annotated, commentRanges));
    else holder.replaceChildren(codeTable(code.head.source, code.head.lineStart, headHunks, commentRanges));
    for (const b of buttons) b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
  };
  const hasAnnotated = code.head.annotatedPresent === true && typeof code.head.annotated === 'string';
  if (hasAnnotated) {
    buttons.push(el('button', { type: 'button', 'data-mode': 'annotated', 'aria-pressed': 'false', onclick: () => setMode('annotated') }, 'Jev에 보낸 변경 줄 표시(+)'));
  }
  if (typeof code.head.owned === 'string' && code.head.owned !== code.head.source) {
    buttons.push(el('button', { type: 'button', 'data-mode': 'owned', 'aria-pressed': 'false', onclick: () => setMode('owned') }, '중첩 함수 본문 가림'));
  }
  if (code.base) {
    buttons.push(el('button', { type: 'button', 'data-mode': 'base', 'aria-pressed': 'false', onclick: () => setMode('base') }, `base 보기 (${code.base.file}:${lineRange(code.base.lineStart, code.base.lineEnd)})`));
  }
  const headLoc = locLink(run, d, run ? run.head : null);
  const baseLoc = code.base ? locLink(run, code.base, run ? run.base : null) : null;
  const locs = el(
    'p',
    { class: 'code-locs' },
    '분석 커밋(head) ',
    headLoc,
    baseLoc ? ' · base ' : null,
    baseLoc,
  );
  const legend = el(
    'p',
    { class: 'legend' },
    el('span', { class: 'lg hunk' }, '변경 hunk'),
    commentRanges.length > 0 ? el('span', { class: 'lg commented' }, '코멘트 줄') : null,
    `파일 상태 ${orNA(code.fileStatus)}`,
    hasAnnotated ? el('span', { class: 'lg hunk' }, '+ = 이번 PR 변경 줄(변경 줄 표시 보기)') : el('span', { class: 'muted' }, `변경 줄 표시 소스: ${code.head.annotatedPresent === true ? NA : OLD_FORMAT}`),
  );
  return el('div', { class: 'dblock' }, el('h3', null, '코드'), locs, buttons.length > 0 ? el('div', { class: 'toggles' }, ...buttons) : null, legend, holder);
}

// 판정 근거 결정: Jev decision 답(dN|none|unlisted)을 head.decisions 항목으로 풀어 위치·코드·변경 여부를 보인다.
const DECISION_TEXT = { none: '업무 결정 없음(none)', unlisted: '목록 밖·초과 결정(unlisted)' };
function decisionBlock(d, run) {
  const dec = d.decision;
  const title = el('h3', null, '판정 근거 결정');
  if (!dec || dec.present !== true) return el('div', { class: 'dblock' }, title, el('p', { class: 'muted' }, OLD_FORMAT));
  const body = [];
  if (dec.choice === null) body.push(el('p', { class: 'muted' }, `모델 답 ${NA}`));
  else if (DECISION_TEXT[dec.choice]) body.push(el('p', null, `모델 답: ${DECISION_TEXT[dec.choice]}`));
  else {
    const hit = dec.entries.find((e) => e.label === dec.choice);
    if (!hit) body.push(el('p', { class: 'fail' }, `모델 답 ${dec.choice}: 결정 후보 목록에 같은 라벨이 없음`));
    else {
      body.push(
        el(
          'p',
          { class: 'decision-head' },
          el('code', null, hit.label),
          ' ',
          locLink(run, hit, run ? run.head : null),
          ' ',
          el('span', { class: hit.changed ? 'badge b-new' : 'badge b-old' }, hit.changed ? '이번 PR 변경' : '기존 코드'),
        ),
        typeof hit.code === 'string' ? el('pre', { class: hit.changed ? 'decision-src changed' : 'decision-src' }, hit.code) : el('p', { class: 'muted' }, `결정 코드 ${NA}`),
      );
    }
  }
  if (dec.entriesPresent !== true) body.push(el('p', { class: 'muted' }, `결정 후보 목록: ${OLD_FORMAT}`));
  else if (dec.entries.length > 0) {
    body.push(
      el(
        'details',
        { class: 'more' },
        el('summary', null, `결정 후보 ${dec.entries.length}개${dec.truncated ? ' (20개 초과분 생략됨)' : ''}`),
        el(
          'ul',
          { class: 'lines' },
          ...dec.entries.map((e) =>
            el(
              'li',
              { class: e.label === dec.choice ? 'chosen' : null },
              el('code', null, e.label),
              ' ',
              locLink(run, e, run ? run.head : null),
              ' ',
              el('span', { class: e.changed ? 'badge b-new' : 'badge b-old' }, e.changed ? '이번 PR 변경' : '기존 코드'),
            ),
          ),
        ),
      ),
    );
  } else body.push(el('p', { class: 'muted' }, `결정 후보 없음${dec.truncated ? ' (생략됨)' : ''}`));
  return el('div', { class: 'dblock' }, title, ...body);
}

// rpcPaths: 멤버 rpcPath 또는 이 멤버를 후보로 가진 subject rpc 호출 행의 경로들. 키가 어디에도 없으면 구 형식.
function rpcText(h) {
  if (h.rpcPathPresent !== true) return OLD_FORMAT;
  return Array.isArray(h.rpcPaths) && h.rpcPaths.length > 0 ? h.rpcPaths.map((p) => `tRPC ${p.join('.')} 로 연결`).join(', ') : '—';
}

// 멤버 중 rpc 경로로 연결된 procedure 핸들러 목록(규칙 DAG 레코드 패널용).
function rpcBlock(d) {
  const helpers = d.more ? d.more.helpers : [];
  const title = el('h3', null, 'tRPC 연결');
  if (!helpers.some((h) => h.rpcPathPresent === true)) {
    return el('div', { class: 'dblock' }, title, el('p', { class: 'muted' }, helpers.length === 0 ? '멤버 없음' : OLD_FORMAT));
  }
  const linked = helpers.filter((h) => Array.isArray(h.rpcPaths) && h.rpcPaths.length > 0);
  return el(
    'div',
    { class: 'dblock' },
    title,
    linked.length > 0
      ? el('ul', { class: 'lines' }, ...linked.map((h) => el('li', null, el('code', null, orNA(h.name)), ` — ${rpcText(h)}`, h.file === null ? '' : ` (${h.file}:${lineRange(h.lineStart, h.lineEnd)})`)))
      : el('p', { class: 'muted' }, 'rpc 경로로 연결된 멤버 없음'),
  );
}

function listBlock(title, lines) {
  return el('div', { class: 'dblock' }, el('h3', null, title), el('ul', { class: 'lines' }, ...lines.map((l) => el('li', null, richText(l)))));
}

function layerBlock(lb) {
  const items = lb.matchers.map((m) =>
    el(
      'li',
      null,
      el('code', null, m.id),
      ` → ${orNA(m.layer)} · ${orNA(m.pattern)} · certainty ${orNA(m.certainty)}`,
      m.evidence.length > 0 ? ` · 근거 ${m.evidence.join(', ')}` : '',
    ),
  );
  return el(
    'div',
    { class: 'dblock' },
    el('h3', null, '계층'),
    el('p', null, `계층 ${orNA(lb.layer)} · 프로파일 ${orNA(lb.profileId)}`),
    items.length > 0 ? el('ul', { class: 'lines' }, ...items) : el('p', { class: 'muted' }, `적중 matcher ${NA}`),
  );
}

function coverageLine(side, c) {
  if (!c) return `${side}: ${NA}`;
  const reasons = Object.entries(c.unexploredByReason).map(([k, n]) => `${k} ${n}`).join(', ');
  const inc = c.incomplete ? ` · 중단 ${c.incomplete.reason}` : '';
  return `${side}: 출력 노드 ${num(c.emittedNodes)} · 예산 사용 ${num(c.budgetedNodes)} · 미탐색 ${c.unexplored}${reasons ? ` (${reasons})` : ''} · 내장 연산자 제외 ${c.skippedIntrinsicOperators} · 예산 외 외부 leaf ${c.unbudgetedExternalLeaves}${inc}`;
}

function moreBlock(d) {
  const m = d.more;
  const helperRows = m.helpers.map((h) =>
    el(
      'tr',
      null,
      el('td', null, el('code', null, orNA(h.name))),
      el('td', null, h.file === null ? NA : `${h.file}:${lineRange(h.lineStart, h.lineEnd)}`),
      el('td', { class: 'num' }, orNA(h.depth)),
      el('td', null, h.isExternal ? '외부' : '내부'),
      el('td', { class: h.rpcPathPresent === true ? null : 'muted' }, rpcText(h)),
    ),
  );
  const cov = m.coverage;
  return el(
    'details',
    { class: 'dblock more' },
    el('summary', null, `더보기 · 호출 헬퍼 ${m.helpers.length}개`),
    helperRows.length > 0
      ? el(
          'div',
          { class: 'code-wrap' },
          el('table', { class: 'helpers' }, el('thead', null, el('tr', null, ...['이름', '파일:줄', '깊이', '구분', 'RPC 연결'].map((h) => el('th', null, h)))), el('tbody', null, ...helperRows)),
        )
      : el('p', { class: 'muted' }, '호출 헬퍼 없음'),
    el(
      'ul',
      { class: 'lines' },
      el('li', null, cov ? coverageLine('head', cov.head) : `탐색 커버리지 ${NA}`),
      cov ? el('li', null, coverageLine('base', cov.base)) : null,
      m.evidenceIncomplete ? el('li', null, `증거 불완전: ${m.evidenceIncomplete.reason}`) : null,
      el('li', null, `모델 ${orNA(m.model)} · 토큰 ${m.usage ? `입력 ${num(m.usage.inputTokens)} / 출력 ${num(m.usage.outputTokens)}` : NA}`),
    ),
    el('a', { href: m.rawUrl, download: '' }, 'raw 레코드 JSON 다운로드'),
  );
}

function probLine(title, a) {
  if (!a) return el('p', null, `${title}: ${NA}`);
  return el(
    'p',
    { class: 'probs' },
    `${title}: `,
    ...a.probabilities.map((p) => el('span', { class: p.key === a.choice ? 'prob chosen' : 'prob' }, `${p.label} ${pctText(p.p)}`)),
  );
}

function renderDetail(d, run) {
  const nested = [d.nested.outer, d.nested.inner].filter((x) => x);
  const judgment = el(
    'div',
    { class: 'dblock' },
    el('h3', null, '판단'),
    probLine('소유', d.judgment.ownership),
    probLine('변경', d.judgment.change),
    d.judgment.decision ? probLine('근거 결정', d.judgment.decision) : null,
    el('ul', { class: 'lines' }, ...d.judgment.sentences.map((s) => el('li', null, s))),
  );
  return [
    el(
      'p',
      { class: 'detail-title' },
      el('code', null, d.name),
      ' · ',
      locLink(run, d, run ? run.head : null),
      ` · ${d.bucketLabel} · `,
      el('a', { href: dagHash(d.runId, d.key), class: 'dag-link' }, 'DAG에서 경로 보기 →'),
    ),
    nested.length > 0 ? el('ul', { class: 'lines nested' }, ...nested.map((n) => el('li', null, richText(n)))) : null,
    codeBlock(d, run),
    judgment,
    decisionBlock(d, run),
    d.uncertainReasons ? listBlock('검토 필요 사유', d.uncertainReasons) : null,
    layerBlock(d.layerBasis),
    moreBlock(d),
  ].filter((x) => x);
}

// generic report 카드 확장: 카드에 없는 추적·원본만 보인다(report 필드는 카드에 이미 있음).
function renderGenericDetail(d, run) {
  return [
    el(
      'p',
      { class: 'detail-title' },
      el('code', null, d.name),
      ' · ',
      reportLoc(run, d.report),
      ` · ${d.bucketLabel} · `,
      el('a', { href: dagHash(d.runId, d.key), class: 'dag-link' }, 'DAG에서 경로 보기 →'),
    ),
    d.comments.length > 0
      ? listBlock('연결된 리뷰 코멘트', d.comments.map((c) => `${OUTCOME[c.outcome].label}: ${c.body}`))
      : null,
    el(
      'div',
      { class: 'dblock' },
      el('h3', null, '레코드 추적'),
      el('p', { class: 'muted' }, `meta.roots: ${d.trace.roots.length > 0 ? d.trace.roots.join(', ') : NA}`),
      el('p', { class: 'muted' }, `meta.parents: ${d.trace.parents.length > 0 ? d.trace.parents.join(', ') : NA}`),
    ),
    el('details', { class: 'dblock more' }, el('summary', null, '레코드 value 원본'), jsonTree(d.trace.fullState, 1)),
    el('p', null, el('a', { href: d.rawUrl, download: '' }, 'raw 레코드 JSON 다운로드')),
  ].filter((x) => x);
}

async function applyExpansion(runId, key) {
  for (const node of viewEl.querySelectorAll('.standalone')) node.remove();
  for (const node of viewEl.querySelectorAll('[data-key].open')) {
    node.classList.remove('open');
    const det = node.querySelector(':scope > .detail');
    if (det) {
      det.hidden = true;
      det.replaceChildren();
    }
  }
  if (!key) return;
  let target = [...viewEl.querySelectorAll('[data-key]')].find((n) => n.dataset.key === key);
  if (!target) {
    // A/B 카드의 '다른 연결 레코드'처럼 목록에 자기 카드가 없는 레코드는 머리 아래 별도 카드로 연다.
    target = el(
      'article',
      { class: 'card standalone', 'data-key': key },
      el('div', { class: 'card-head' }, el('span', { class: 'badge b-na' }, '연결 레코드'), el('code', null, key), el('button', { type: 'button', class: 'note-toggle', onclick: () => toggleKey(runId, key) }, '닫기')),
      el('div', { class: 'detail', hidden: true }),
    );
    const head = viewEl.querySelector('.pr-head');
    if (head) head.after(target);
    else viewEl.prepend(target);
  }
  const rest = target.closest('details');
  if (rest) rest.open = true;
  const det = target.querySelector(':scope > .detail');
  target.classList.add('open');
  det.hidden = false;
  det.replaceChildren(el('p', { class: 'muted' }, '불러오는 중…'));
  try {
    const [d, runData] = await Promise.all([
      getJson(`/api/runs/${encodeURIComponent(runId)}/records/${encodeURIComponent(key)}`),
      getJson(`/api/runs/${encodeURIComponent(runId)}`),
    ]);
    if (current.key !== key) return;
    det.replaceChildren(...(d.kind === 'generic' ? renderGenericDetail(d, runData.run) : renderDetail(d, runData.run)));
    target.scrollIntoView({ block: 'nearest' });
  } catch (err) {
    det.replaceChildren(el('p', { class: 'fail' }, `불러오기 실패: ${err.message}`));
  }
}

/* ------------------------------ 규칙 DAG ------------------------------ */

// 엔진 노드 카탈로그(README '노드 카탈로그' 표, src/spec/catalog.ts IMPLEMENTED_NODE_TYPES)의 한 줄 설명과 범례 색.
const NODE_TYPES = {
  input: { desc: '그래프 입력 값(repo·base·head·profile·matchers)을 value 포트로 주입한다.', color: '#8c959f' },
  'git.materialize': { desc: 'repo의 revision 스냅숏을 실행 임시 디렉터리로 추출해 dir로 내보낸다.', color: '#6e7781' },
  'git.diff': { desc: 'base와 head의 two-dot tree diff(merge-base 계산 없음)를 hunk 목록으로 만든다.', color: '#57606a' },
  'analyzer.build': { desc: '추출된 dir로 Joern CPG를 빌드해 메모리 AnalyzerGraph를 만든다.', color: '#953800' },
  query: { desc: 'graph에서 label·where·intersectsDiff 조건으로 레코드를 고르거나(select) 감싸는 노드를 찾는다(enclosing).', color: '#bc4c00' },
  traverse: { desc: 'roots에서 relation(callee 등)을 따라 BFS로 탐색해 nodes와 루트별 coverage를 낸다.', color: '#cf222e' },
  filter: { desc: 'items를 where operand로 matched/unmatched 두 흐름으로 나눈다(값과 id는 그대로).', color: '#8250df' },
  project: { desc: 'items마다 fields operand로 스칼라 필드를 다시 만든다.', color: '#6639ba' },
  join: { desc: 'left/right를 key operand로 짝지어 joined·leftUnmatched·rightUnmatched를 낸다.', color: '#0969da' },
  group: { desc: 'items를 key로 묶어 {key, members} 그룹을 만든다.', color: '#0550ae' },
  compare: { desc: 'base/head를 key로 짝지어 paired·baseOnly·headOnly로 나눈다(신규/악화 판정은 하지 않음).', color: '#1a7f37' },
  compose: { desc: 'items마다 object/array/map operand로 구조화된 state를 조립한다.', color: '#2da44e' },
  jev: { desc: 'state마다 Jev에 choice 질문을 호출하고 검증된 응답을 정규화 없이 judgments로 보존한다.', color: '#bf3989' },
  union: { desc: '선언한 포트들을 순서대로 이어 붙인다(중복 제거 없음).', color: '#768390' },
  output: { desc: '선언된 포트를 RunResult.outputs로 그대로 내보낸다.', color: '#24292f' },
};
const UNKNOWN_TYPE = { desc: NA, color: '#afb8c1' };

const SVG_NS = 'http://www.w3.org/2000/svg';
const NODE_W = 196;
const NODE_H = 46;
const GAP_X = 72;
const GAP_Y = 14;
const MARGIN = 20;

let dagCtx = null;

function isObj(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function svg(tag, attrs, ...children) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs || {})) if (v !== null && v !== undefined) node.setAttribute(k, String(v));
  for (const c of children) if (c !== null && c !== undefined) node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return node;
}

function typeInfo(type) {
  return NODE_TYPES[type] || UNKNOWN_TYPE;
}

// item id '<nodeId>.<port>#<n>'의 nodeId. id·port에는 '.'·'#'이 없다.
function itemNode(id) {
  const hash = id.lastIndexOf('#');
  const base = hash >= 0 ? id.slice(0, hash) : id;
  const dot = base.indexOf('.');
  return dot > 0 ? base.slice(0, dot) : null;
}

// 위상 정렬 레벨(가장 긴 선행 경로)로 왼→오 배치. 순환이 있으면 남은 노드는 마지막 레벨 다음에 둔다.
function dagLayout(dag) {
  const ids = dag.nodes.map((n) => n.id);
  const out = new Map(ids.map((id) => [id, []]));
  const indeg = new Map(ids.map((id) => [id, 0]));
  for (const e of dag.edges) {
    if (!out.has(e.from.node) || !indeg.has(e.to.node)) continue;
    out.get(e.from.node).push(e.to.node);
    indeg.set(e.to.node, indeg.get(e.to.node) + 1);
  }
  const level = new Map(ids.map((id) => [id, 0]));
  const queue = ids.filter((id) => indeg.get(id) === 0);
  const done = new Set();
  while (queue.length > 0) {
    const id = queue.shift();
    done.add(id);
    for (const to of out.get(id)) {
      level.set(to, Math.max(level.get(to), level.get(id) + 1));
      indeg.set(to, indeg.get(to) - 1);
      if (indeg.get(to) === 0) queue.push(to);
    }
  }
  const maxLevel = Math.max(0, ...[...done].map((id) => level.get(id)));
  for (const id of ids) if (!done.has(id)) level.set(id, maxLevel + 1);
  const columns = new Map();
  for (const id of ids) {
    const l = level.get(id);
    if (!columns.has(l)) columns.set(l, []);
    columns.get(l).push(id);
  }
  const pos = new Map();
  let maxRows = 0;
  for (const [l, col] of columns) {
    col.forEach((id, i) => pos.set(id, { x: MARGIN + l * (NODE_W + GAP_X), y: MARGIN + i * (NODE_H + GAP_Y), level: l }));
    maxRows = Math.max(maxRows, col.length);
  }
  const levels = Math.max(...columns.keys()) + 1;
  return {
    pos,
    size: { w: MARGIN * 2 + levels * NODE_W + (levels - 1) * GAP_X, h: MARGIN * 2 + maxRows * NODE_H + Math.max(0, maxRows - 1) * GAP_Y },
  };
}

function edgePath(a, b) {
  const x1 = a.x + NODE_W;
  const y1 = a.y + NODE_H / 2;
  const x2 = b.x;
  const y2 = b.y + NODE_H / 2;
  const dx = x2 > x1 ? Math.max(30, (x2 - x1) / 2) : 90;
  return `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`;
}

function nodeStat(ctx, id) {
  const rt = ctx.runData ? ctx.runData.runtime : null;
  return rt && rt.nodes[id] ? rt.nodes[id] : null;
}

function applyView(ctx) {
  const v = ctx.view;
  ctx.stage.setAttribute('transform', `translate(${v.x},${v.y}) scale(${v.k})`);
  updateMinimap(ctx);
}

function canvasSize(ctx) {
  const r = ctx.svg.getBoundingClientRect();
  return { w: r.width || 900, h: r.height || 600 };
}

// 그래프 좌표 상자를 화면에 맞춘다. 배율은 [minK, maxK]로 자르고, 최소 배율로도 안 들어가면 상자 왼쪽(흐름의 시작)을 보인다.
function fitBox(ctx, box, minK, maxK) {
  const { w, h } = canvasSize(ctx);
  const pad = 40;
  const fit = Math.min(w / (box.w + pad), h / (box.h + pad));
  const k = Math.min(maxK, Math.max(minK, fit));
  const x = fit < minK ? pad / 2 - box.x * k : w / 2 - (box.x + box.w / 2) * k;
  ctx.view = { k, x, y: h / 2 - (box.y + box.h / 2) * k };
  applyView(ctx);
}

function fitDag(ctx) {
  fitBox(ctx, { x: 0, y: 0, w: ctx.size.w, h: ctx.size.h }, 0.02, 1.5);
}

// 기본 화면: 레코드 추적이면 강조 경로 상자에 맞추되 최소 0.6, 아니면 첫 입력 노드 쪽에서 0.9로 시작한다.
function initialView(ctx) {
  const ps = ctx.trace ? [...ctx.trace.nodes].map((id) => ctx.pos.get(id)).filter((p) => p) : [];
  if (ps.length > 0) {
    const x0 = Math.min(...ps.map((p) => p.x));
    const y0 = Math.min(...ps.map((p) => p.y));
    const x1 = Math.max(...ps.map((p) => p.x + NODE_W));
    const y1 = Math.max(...ps.map((p) => p.y + NODE_H));
    fitBox(ctx, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, 0.6, 1.2);
    return;
  }
  const { h } = canvasSize(ctx);
  const k = 0.9;
  ctx.view = { k, x: 16, y: Math.max(16, (h - ctx.size.h * k) / 2) };
  applyView(ctx);
}

function updateMinimap(ctx) {
  if (!ctx.miniView) return;
  const { w, h } = canvasSize(ctx);
  const v = ctx.view;
  ctx.miniView.setAttribute('x', String(-v.x / v.k));
  ctx.miniView.setAttribute('y', String(-v.y / v.k));
  ctx.miniView.setAttribute('width', String(w / v.k));
  ctx.miniView.setAttribute('height', String(h / v.k));
}

function centerDagNode(ctx, id, k) {
  const p = ctx.pos.get(id);
  if (!p) return;
  const { w, h } = canvasSize(ctx);
  ctx.view = { k, x: w / 2 - (p.x + NODE_W / 2) * k, y: h / 2 - (p.y + NODE_H / 2) * k };
  applyView(ctx);
}

function selectDagNode(ctx, id) {
  ctx.selected = id;
  applyDagDecor(ctx);
  renderDagPanel(ctx);
}

// 노드를 선택해 패널을 열고, 배율 1.0으로 그 노드를 화면 가운데에 둔다.
function focusDagNode(ctx, id) {
  selectDagNode(ctx, id);
  centerDagNode(ctx, id, 1);
}

function nodeButton(ctx, id, label) {
  return el('button', { type: 'button', class: 'port-link', onclick: () => focusDagNode(ctx, id) }, label || id);
}

function buildDagView(dag, index, runId, runData, ruleId) {
  const { pos, size } = dagLayout(dag);
  const byId = new Map(dag.nodes.map((n) => [n.id, n]));
  const ctx = { dag, byId, pos, size, runId, ruleId, runData, view: { x: 0, y: 0, k: 1 }, nodeEls: new Map(), miniEls: new Map(), miniView: null, edgeEls: [], selected: null, key: null, trace: null, detail: null };
  const rt = runData ? runData.runtime : null;

  const stage = svg('g', null);
  const edgeLayer = svg('g', { class: 'dedges' });
  const nodeLayer = svg('g', { class: 'dnodes' });
  stage.append(edgeLayer, nodeLayer);
  const svgEl = svg(
    'svg',
    { class: 'dag-svg', role: 'img', 'aria-label': '규칙 DAG' },
    svg('defs', null, svg('marker', { id: 'dag-arrow', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' }, svg('path', { d: 'M0,0 L10,5 L0,10 z', class: 'dag-arrow' }))),
    stage,
  );

  dag.edges.forEach((e) => {
    const a = pos.get(e.from.node);
    const b = pos.get(e.to.node);
    if (!a || !b) {
      ctx.edgeEls.push(null);
      return;
    }
    const d = edgePath(a, b);
    const g = svg(
      'g',
      { class: e.from.port === 'errors' ? 'dedge err' : 'dedge' },
      svg('title', null, `${e.from.node}.${e.from.port} → ${e.to.node}.${e.to.port}`),
      svg('path', { d, class: 'dedge-line', 'marker-end': 'url(#dag-arrow)' }),
      svg('path', { d, class: 'dedge-hit' }),
    );
    edgeLayer.append(g);
    ctx.edgeEls.push(g);
  });

  for (const n of dag.nodes) {
    const p = pos.get(n.id);
    const t = typeInfo(n.type);
    const stat = nodeStat(ctx, n.id);
    const cls = ['dnode'];
    if (stat && stat.status === 'failed') cls.push('st-failed');
    if (stat && stat.status === 'skipped') cls.push('st-skipped');
    const errs = (stat && typeof stat.errorCount === 'number' ? stat.errorCount : 0) + (rt ? rt.summary.errorsByNode[n.id] || 0 : 0);
    if (errs > 0) cls.push('has-errors');
    const inc = rt ? rt.summary.incompleteByNode[n.id] || 0 : 0;
    if (inc > 0) cls.push('has-incomplete');
    const idText = svg('text', { x: 14, y: 19, class: 'dnode-id' }, n.id);
    if (n.id.length > 24) {
      idText.setAttribute('textLength', String(NODE_W - 22));
      idText.setAttribute('lengthAdjust', 'spacingAndGlyphs');
    }
    const g = svg(
      'g',
      { class: cls.join(' '), transform: `translate(${p.x},${p.y})`, 'data-id': n.id },
      svg('title', null, `${n.id} (${n.type})${stat ? ` · ${stat.status} · 출력 ${stat.outputCount ?? NA}` : ''}`),
      svg('rect', { width: NODE_W, height: NODE_H, rx: 6, class: 'dnode-box', stroke: t.color }),
      svg('rect', { width: 6, height: NODE_H, rx: 2, class: 'dnode-bar', fill: t.color }),
      idText,
      svg('text', { x: 14, y: 36, class: 'dnode-type' }, n.type),
      stat ? svg('text', { x: NODE_W - 8, y: 36, class: 'dnode-badge', 'text-anchor': 'end' }, `→ ${stat.outputCount ?? NA}`) : null,
      errs > 0 ? svg('text', { x: NODE_W - 8, y: 17, class: 'dnode-err', 'text-anchor': 'end' }, `오류 ${errs}`) : null,
      errs === 0 && inc > 0 ? svg('text', { x: NODE_W - 8, y: 17, class: 'dnode-inc', 'text-anchor': 'end' }, `불완전 ${inc}`) : null,
    );
    nodeLayer.append(g);
    ctx.nodeEls.set(n.id, g);
  }

  // 드래그 팬 · 휠 줌. 움직이지 않은 클릭만 노드 선택으로 본다.
  let drag = null;
  svgEl.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    drag = { x: e.clientX, y: e.clientY, vx: ctx.view.x, vy: ctx.view.y, moved: false, target: e.target };
    svgEl.setPointerCapture(e.pointerId);
  });
  svgEl.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    drag.moved = true;
    svgEl.classList.add('panning');
    ctx.view.x = drag.vx + dx;
    ctx.view.y = drag.vy + dy;
    applyView(ctx);
  });
  const endDrag = (e, cancelled) => {
    if (!drag) return;
    const d = drag;
    drag = null;
    svgEl.classList.remove('panning');
    if (svgEl.hasPointerCapture(e.pointerId)) svgEl.releasePointerCapture(e.pointerId);
    if (cancelled || d.moved) return;
    const g = d.target instanceof Element ? d.target.closest('.dnode') : null;
    selectDagNode(ctx, g ? g.getAttribute('data-id') : null);
  };
  svgEl.addEventListener('pointerup', (e) => endDrag(e, false));
  svgEl.addEventListener('pointercancel', (e) => endDrag(e, true));
  svgEl.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const r = svgEl.getBoundingClientRect();
      const mx = e.clientX - r.left;
      const my = e.clientY - r.top;
      const v = ctx.view;
      const k = Math.min(4, Math.max(0.1, v.k * Math.exp(-e.deltaY * 0.0015)));
      v.x = mx - (mx - v.x) * (k / v.k);
      v.y = my - (my - v.y) * (k / v.k);
      v.k = k;
      applyView(ctx);
    },
    { passive: false },
  );

  const ruleSelect = el(
    'select',
    { class: 'dag-run', 'aria-label': '규칙 선택', hidden: index.rules.length <= 1, onchange: () => { location.hash = dagHash(null, null, ruleSelect.value); } },
    ...index.rules.map((r) => el('option', { value: r.id }, `규칙 ${r.id}`)),
  );
  ruleSelect.value = ruleId;
  const runSelect = el(
    'select',
    { class: 'dag-run', 'aria-label': '실행 선택', onchange: () => { location.hash = dagHash(runSelect.value || null, null, ctx.ruleId); } },
    el('option', { value: '' }, '실행 선택 안 함 (규칙만)'),
    ...index.runs.map((r) => el('option', { value: r.id }, `#${r.pr} ${r.title}${index.rules.length > 1 ? ` [${r.ruleId}]` : ''}`)),
  );
  runSelect.value = runId || '';
  const search = el('input', { type: 'search', class: 'dag-search', placeholder: '노드 검색 (id·type)', 'aria-label': '노드 검색', autocomplete: 'off' });
  const results = el('ul', { class: 'dag-search-results', role: 'listbox', hidden: true });
  const searchHits = () => {
    const q = search.value.trim().toLowerCase();
    return q.length === 0 ? [] : dag.nodes.filter((n) => n.id.toLowerCase().includes(q) || n.type.toLowerCase().includes(q));
  };
  const showResults = () => {
    const hits = searchHits();
    const items = hits.slice(0, 10).map((n) =>
      el(
        'li',
        null,
        el(
          'button',
          {
            type: 'button',
            class: 'dag-result',
            onmousedown: (e) => e.preventDefault(),
            onclick: () => {
              results.hidden = true;
              focusDagNode(ctx, n.id);
            },
          },
          el('code', null, n.id),
          ` · ${n.type}`,
        ),
      ),
    );
    if (hits.length > 10) items.push(el('li', { class: 'more-hits muted' }, `외 ${hits.length - 10}개 — 검색어를 더 입력하세요`));
    if (search.value.trim().length > 0 && hits.length === 0) items.push(el('li', { class: 'more-hits muted' }, '일치하는 노드 없음'));
    results.replaceChildren(...items);
    results.hidden = search.value.trim().length === 0;
  };
  search.addEventListener('input', () => {
    applyDagDecor(ctx);
    showResults();
  });
  search.addEventListener('focus', showResults);
  search.addEventListener('blur', () => {
    results.hidden = true;
  });
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      results.hidden = true;
      return;
    }
    if (e.key !== 'Enter') return;
    const hit = searchHits()[0];
    if (!hit) return;
    results.hidden = true;
    focusDagNode(ctx, hit.id);
  });
  ctx.search = search;

  // 미니맵: 전체 그래프(가로로 긴 그래프라 비율은 늘려 그림)와 현재 뷰포트 사각형. 클릭·드래그로 이동한다.
  const mini = svg('svg', { class: 'dag-minimap', viewBox: `0 0 ${size.w} ${size.h}`, preserveAspectRatio: 'none', role: 'img', 'aria-label': '전체 그래프 미니맵' });
  for (const n of dag.nodes) {
    const p = pos.get(n.id);
    const r = svg('rect', { x: p.x, y: p.y, width: NODE_W, height: NODE_H, fill: typeInfo(n.type).color, class: 'mini-node' });
    mini.append(r);
    ctx.miniEls.set(n.id, r);
  }
  ctx.miniView = svg('rect', { class: 'mini-view', 'vector-effect': 'non-scaling-stroke' });
  mini.append(ctx.miniView);
  let miniDrag = false;
  const miniMove = (e) => {
    const r = mini.getBoundingClientRect();
    const gx = ((e.clientX - r.left) / (r.width || 1)) * size.w;
    const gy = ((e.clientY - r.top) / (r.height || 1)) * size.h;
    const { w, h } = canvasSize(ctx);
    ctx.view.x = w / 2 - gx * ctx.view.k;
    ctx.view.y = h / 2 - gy * ctx.view.k;
    applyView(ctx);
  };
  const miniEnd = (e) => {
    miniDrag = false;
    if (mini.hasPointerCapture(e.pointerId)) mini.releasePointerCapture(e.pointerId);
  };
  mini.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    miniDrag = true;
    mini.setPointerCapture(e.pointerId);
    miniMove(e);
  });
  mini.addEventListener('pointermove', (e) => {
    if (miniDrag) miniMove(e);
  });
  mini.addEventListener('pointerup', miniEnd);
  mini.addEventListener('pointercancel', miniEnd);

  const present = [...new Set(dag.nodes.map((n) => n.type))];
  const legend = el(
    'div',
    { class: 'dag-legend' },
    ...present.map((type) => {
      const sw = el('span', { class: 'sw' });
      sw.style.background = typeInfo(type).color;
      return el('span', { class: 'lg-item', title: typeInfo(type).desc }, sw, type);
    }),
    el('span', { class: 'lg-item' }, el('span', { class: 'sw-line err' }), 'errors 포트'),
    runData ? el('span', { class: 'lg-item' }, el('span', { class: 'sw-box failed' }), '실패·오류') : null,
    runData ? el('span', { class: 'lg-item' }, el('span', { class: 'sw-box inc' }), '불완전') : null,
  );

  const runRowData = runData ? runData.run : null;
  const head = el(
    'div',
    { class: 'dag-head' },
    el('h1', null, '규칙 DAG ', el('code', null, orNA(dag.rule.id))),
    el('p', { class: 'meta' }, `${orNA(dag.rule.path)} · sha256 ${short(dag.rule.sha256)} · 노드 ${dag.nodes.length} · 엣지 ${dag.edges.length}`),
    dag.ruleMismatch === true ? el('p', { class: 'fail' }, '경고: 현재 규칙 파일이 index.json에 기록된 sha256과 다릅니다(ruleMismatch). 실행 결과와 규칙 정의가 어긋날 수 있습니다.') : null,
    dag.problems.length > 0 ? el('ul', { class: 'lines fail' }, ...dag.problems.map((p) => el('li', null, p))) : null,
    runRowData
      ? el(
          'p',
          { class: 'meta' },
          `#${runRowData.pr} · 분석 커밋 ${short(runRowData.head)} ← base ${short(runRowData.base)} · `,
          rt ? `실행 ${orNA(rt.status)} · 런타임 오류 ${rt.errors.length} · 불완전 ${rt.incomplete.length}` : `실행 통계 ${NA} (${orNA(runRowData.resultMessage)})`,
          ' · ',
          el('a', { href: prHash(runRowData.id, null) }, '리뷰 대조 화면'),
        )
      : null,
  );
  // 오른쪽 패널 너비: splitter 드래그(최소 320px, 최대 본문 70%, localStorage 기억)와 '넓게 보기'(70%) 토글.
  const PANEL_KEY = 'codicta.dagPanelWidth';
  let storedW = NaN;
  try {
    storedW = Number(localStorage.getItem(PANEL_KEY));
  } catch {
    storedW = NaN;
  }
  ctx.panelW = Number.isFinite(storedW) && storedW > 0 ? storedW : 460;
  ctx.wide = false;
  const wideBtn = el('button', { type: 'button', class: 'dag-btn', 'aria-pressed': 'false', onclick: () => { ctx.wide = !ctx.wide; ctx.applyPanel(); } }, '넓게 보기');
  const toolbar = el(
    'div',
    { class: 'dag-toolbar' },
    ruleSelect,
    runSelect,
    el('div', { class: 'dag-search-wrap' }, search, results),
    el('button', { type: 'button', class: 'dag-btn', onclick: () => fitDag(ctx) }, '맞춤'),
    wideBtn,
    legend,
  );
  ctx.panel = el('aside', { class: 'dag-panel' });
  ctx.svg = svgEl;
  ctx.stage = stage;
  const canvas = el('div', { class: 'dag-canvas' }, svgEl, mini);
  const splitter = el('div', { class: 'dag-splitter', role: 'separator', 'aria-orientation': 'vertical', 'aria-label': '패널 너비 조절 (←/→)', tabindex: '0' });
  const bodyEl = el('div', { class: 'dag-body' }, canvas, splitter, ctx.panel);
  const clampW = (px) => {
    const max = bodyEl.getBoundingClientRect().width * 0.7;
    return Math.round(max > 320 ? Math.min(Math.max(320, px), max) : Math.max(320, px));
  };
  let lastCols = '';
  ctx.applyPanel = () => {
    const cols = `minmax(0, 1fr) 8px ${ctx.wide ? '70%' : `${clampW(ctx.panelW)}px`}`;
    wideBtn.setAttribute('aria-pressed', String(ctx.wide));
    if (cols === lastCols) return;
    lastCols = cols;
    bodyEl.style.gridTemplateColumns = cols;
    updateMinimap(ctx);
  };
  const savePanel = () => {
    try {
      localStorage.setItem(PANEL_KEY, String(ctx.panelW));
    } catch {
      // 저장소를 못 쓰면 이번 화면에서만 유지한다.
    }
  };
  let splitDrag = false;
  splitter.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    splitDrag = true;
    splitter.setPointerCapture(e.pointerId);
    bodyEl.classList.add('resizing');
  });
  splitter.addEventListener('pointermove', (e) => {
    if (!splitDrag) return;
    ctx.wide = false;
    ctx.panelW = clampW(bodyEl.getBoundingClientRect().right - e.clientX);
    ctx.applyPanel();
  });
  const splitEnd = (e) => {
    if (!splitDrag) return;
    splitDrag = false;
    if (splitter.hasPointerCapture(e.pointerId)) splitter.releasePointerCapture(e.pointerId);
    bodyEl.classList.remove('resizing');
    savePanel();
  };
  splitter.addEventListener('pointerup', splitEnd);
  splitter.addEventListener('pointercancel', splitEnd);
  splitter.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    ctx.wide = false;
    ctx.panelW = clampW(ctx.panelW + (e.key === 'ArrowLeft' ? 24 : -24));
    ctx.applyPanel();
    savePanel();
  });
  new ResizeObserver(() => {
    ctx.applyPanel();
    updateMinimap(ctx);
  }).observe(bodyEl);
  ctx.root = el('div', { class: 'dag-page' }, head, toolbar, bodyEl);
  return ctx;
}

function reach(start, adj) {
  const seen = new Set(start);
  const queue = [...start];
  while (queue.length > 0) {
    const n = queue.shift();
    for (const m of adj.get(n) || []) {
      if (seen.has(m)) continue;
      seen.add(m);
      queue.push(m);
    }
  }
  return seen;
}

// roots/parents 접두사 노드에서 레코드 노드까지 가는 모든 경로 위 노드·엣지.
function computeTrace(dag, trace, key) {
  const ids = new Set(dag.nodes.map((n) => n.id));
  const lineage = [...trace.roots, ...trace.parents];
  const sources = new Set(lineage.map(itemNode).filter((n) => n !== null && ids.has(n)));
  const target = itemNode(key);
  const dest = target !== null && ids.has(target) ? target : 'records';
  const out = new Map();
  const inc = new Map();
  for (const e of dag.edges) {
    if (!out.has(e.from.node)) out.set(e.from.node, []);
    out.get(e.from.node).push(e.to.node);
    if (!inc.has(e.to.node)) inc.set(e.to.node, []);
    inc.get(e.to.node).push(e.from.node);
  }
  const fwd = reach([...sources], out);
  const bwd = reach([dest], inc);
  const nodes = new Set([...fwd].filter((n) => bwd.has(n)));
  const edges = new Set();
  dag.edges.forEach((e, i) => {
    if (fwd.has(e.from.node) && bwd.has(e.to.node)) edges.add(i);
  });
  const missing = lineage.filter((id) => {
    const n = itemNode(id);
    return n === null || !ids.has(n);
  });
  return { sources, dest, nodes, edges, missing };
}

function applyDagDecor(ctx) {
  const q = ctx.search.value.trim().toLowerCase();
  const t = ctx.trace;
  const match = new Set();
  if (q.length > 0) for (const n of ctx.dag.nodes) if (n.id.toLowerCase().includes(q) || n.type.toLowerCase().includes(q)) match.add(n.id);
  for (const [id, g] of ctx.nodeEls) {
    g.classList.toggle('match', match.has(id));
    g.classList.toggle('dim', (t !== null && !t.nodes.has(id)) || (q.length > 0 && !match.has(id)));
    g.classList.toggle('on-path', t !== null && t.nodes.has(id));
    g.classList.toggle('source', t !== null && t.sources.has(id));
    g.classList.toggle('selected', ctx.selected === id);
    const m = ctx.miniEls.get(id);
    if (m) {
      m.classList.toggle('dim', (t !== null && !t.nodes.has(id)) || (q.length > 0 && !match.has(id)));
      m.classList.toggle('selected', ctx.selected === id);
    }
  }
  ctx.edgeEls.forEach((g, i) => {
    if (!g) return;
    const e = ctx.dag.edges[i];
    const onPath = t !== null && t.edges.has(i);
    const touchesMatch = match.has(e.from.node) || match.has(e.to.node);
    g.classList.toggle('on-path', onPath);
    g.classList.toggle('adj', ctx.selected !== null && (e.from.node === ctx.selected || e.to.node === ctx.selected));
    g.classList.toggle('dim', (t !== null && !onPath) || (q.length > 0 && !touchesMatch));
  });
}

/* --- 패널 --- */

function stringView(s) {
  const q = JSON.stringify(s);
  if (q.length <= 200) return el('span', { class: 'jt-lit str' }, q);
  const text = el('span', { class: 'jt-lit str' }, `${q.slice(0, 160)}…`);
  const btn = el('button', { type: 'button', class: 'mini' }, `펼치기 (${s.length.toLocaleString('ko-KR')}자)`);
  let open = false;
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    open = !open;
    text.textContent = open ? q : `${q.slice(0, 160)}…`;
    text.classList.toggle('full', open);
    btn.textContent = open ? '접기' : `펼치기 (${s.length.toLocaleString('ko-KR')}자)`;
  });
  return el('span', { class: 'jt-str' }, text, ' ', btn);
}

// 접을 수 있는 JSON 트리. 하위 항목은 처음 펼칠 때 만든다.
function jsonTree(v, openDepth, depth = 0) {
  if (Array.isArray(v) || isObj(v)) {
    const entries = Array.isArray(v) ? v.map((x, i) => [String(i), x]) : Object.entries(v);
    if (entries.length === 0) return el('span', { class: 'jt-lit' }, Array.isArray(v) ? '[]' : '{}');
    const d = el('details', { class: 'jt' }, el('summary', null, Array.isArray(v) ? `배열 ${entries.length}` : `객체 {${entries.slice(0, 4).map(([k]) => k).join(', ')}${entries.length > 4 ? ', …' : ''}}`));
    let filled = false;
    const fill = () => {
      if (filled) return;
      filled = true;
      d.append(el('ul', { class: 'jt-list' }, ...entries.map(([k, x]) => el('li', null, el('span', { class: 'jt-key' }, `${k}: `), jsonTree(x, openDepth, depth + 1)))));
    };
    if (depth < openDepth) {
      d.open = true;
      fill();
    }
    d.addEventListener('toggle', () => {
      if (d.open) fill();
    });
    return d;
  }
  if (typeof v === 'string') return stringView(v);
  return el('span', { class: 'jt-lit' }, v === undefined ? NA : JSON.stringify(v));
}

// config 안의 operand 식(RFC §4)을 알아본다. 최상위 config 자체는 operand로 보지 않는다.
function isOperandNode(v) {
  if (!isObj(v)) return false;
  const keys = Object.keys(v);
  const k = keys[0];
  if (typeof v.op === 'string' && Array.isArray(v.operands)) return true;
  if (keys.length !== 1) return false;
  if (['field', 'meta', 'elem', 'node'].includes(k)) return Array.isArray(v[k]);
  if (k === 'input') return typeof v.input === 'string';
  if (k === 'literal') return true;
  if (k === 'object') return isObj(v.object);
  if (k === 'array') return Array.isArray(v.array);
  if (k === 'map') return isObj(v.map) && 'over' in v.map && 'to' in v.map;
  return false;
}

function opBox(name, ...items) {
  return el('div', { class: 'opd' }, el('span', { class: 'opd-name' }, name), el('ul', { class: 'opd-list' }, ...items));
}

function operandView(v) {
  const k = Object.keys(v)[0];
  if (typeof v.op === 'string') return opBox(v.op, ...v.operands.map((o) => el('li', null, configValue(o))));
  if (['field', 'meta', 'elem', 'node'].includes(k)) return el('span', { class: 'opd-path' }, `${k}.${v[k].join('.')}`);
  if (k === 'input') return el('span', { class: 'opd-path' }, `input.${v.input}`);
  if (k === 'literal') {
    const x = v.literal;
    if (Array.isArray(x) || isObj(x)) return el('div', { class: 'opd' }, el('span', { class: 'opd-name' }, 'literal'), jsonTree(x, 1));
    return typeof x === 'string' ? stringView(x) : el('span', { class: 'jt-lit' }, JSON.stringify(x));
  }
  if (k === 'object') return opBox('object', ...Object.entries(v.object).map(([key, x]) => el('li', null, el('span', { class: 'opd-key' }, `${key}: `), configValue(x))));
  if (k === 'array') return opBox('array', ...v.array.map((x) => el('li', null, configValue(x))));
  return opBox('map', el('li', null, el('span', { class: 'opd-key' }, 'over: '), configValue(v.map.over)), el('li', null, el('span', { class: 'opd-key' }, 'to: '), configValue(v.map.to)));
}

function configValue(v) {
  if (isOperandNode(v)) return operandView(v);
  if (Array.isArray(v)) return v.length === 0 ? el('span', { class: 'jt-lit' }, '[]') : el('ul', { class: 'opd-list' }, ...v.map((x) => el('li', null, configValue(x))));
  if (isObj(v)) return kvList(v);
  if (typeof v === 'string') return stringView(v);
  return el('span', { class: 'jt-lit' }, v === undefined ? NA : JSON.stringify(v));
}

function kvList(o, skip) {
  const entries = Object.entries(o).filter(([k]) => !(skip && skip.includes(k)));
  if (entries.length === 0) return el('span', { class: 'jt-lit' }, '{}');
  return el('ul', { class: 'opd-list top' }, ...entries.map(([k, x]) => el('li', null, el('span', { class: 'opd-key' }, `${k}: `), configValue(x))));
}

function yamlBlock(src) {
  if (!src) return el('p', { class: 'muted' }, `원본 YAML ${NA}`);
  const lines = src.text.split('\n');
  const table = el(
    'div',
    { class: 'code-wrap' },
    el('table', { class: 'code' }, el('tbody', null, ...lines.map((t, i) => el('tr', { class: /^\s*#/.test(t) ? 'code-line yaml-comment' : 'code-line' }, el('td', { class: 'ln' }, String(src.startLine + i)), el('td', { class: 'src' }, t))))),
  );
  return el('details', { class: 'dblock more', open: lines.length <= 80 }, el('summary', null, `원본 YAML (${src.startLine}–${src.endLine}줄, 주석 포함)`), table);
}

function questionsView(config) {
  const qs = isObj(config) && isObj(config.questions) ? Object.entries(config.questions) : [];
  if (qs.length === 0) return el('p', { class: 'muted' }, `질문 ${NA}`);
  return el(
    'div',
    null,
    ...qs.map(([name, q]) =>
      el(
        'div',
        { class: 'question' },
        el('h4', null, el('code', null, name), ` · ${isObj(q) ? orNA(q.type) : NA}`),
        el('p', { class: 'q-instr' }, isObj(q) ? orNA(q.instructions) : NA),
        isObj(q) && isObj(q.criteria)
          ? el('dl', { class: 'q-criteria' }, ...Object.entries(q.criteria).flatMap(([k, c]) => [el('dt', null, el('code', null, k)), el('dd', null, orNA(c))]))
          : el('p', { class: 'muted' }, `criteria ${NA}`),
      ),
    ),
  );
}

function answersView(answers) {
  if (!isObj(answers)) return el('p', { class: 'muted' }, `모델 답 ${NA}`);
  return el(
    'div',
    null,
    ...Object.entries(answers).map(([name, a]) => {
      if (!isObj(a)) return el('p', null, el('code', null, name), `: ${NA}`);
      const probs = isObj(a.probabilities) ? Object.entries(a.probabilities) : [];
      return el(
        'div',
        { class: 'answer' },
        el('p', null, el('code', null, name), ' → 선택 ', el('strong', null, orNA(a.choice)), ` · confidence ${typeof a.confidence === 'number' ? a.confidence : NA}`),
        probs.length > 0
          ? el('p', { class: 'probs' }, ...probs.map(([k, p]) => el('span', { class: k === a.choice ? 'prob chosen' : 'prob' }, `${k} ${typeof p === 'number' ? `${p} (${pctText(p)})` : NA}`)))
          : el('p', { class: 'muted' }, `확률 ${NA}`),
      );
    }),
  );
}

function statsBlock(ctx, id) {
  if (!ctx.runData) return el('p', { class: 'muted' }, '실행을 선택하면 이 노드의 실행 통계를 표시합니다.');
  const rt = ctx.runData.runtime;
  const s = nodeStat(ctx, id);
  if (!rt || !s) return el('p', { class: 'muted' }, `실행 통계 ${NA}`);
  const errors = rt.errors.filter((e) => isObj(e) && e.nodeId === id);
  const incomplete = rt.incomplete.filter((e) => isObj(e) && e.nodeId === id);
  return el(
    'div',
    null,
    el(
      'ul',
      { class: 'lines' },
      el('li', null, `상태 ${orNA(s.status)}${s.skippedBecause ? ` (건너뜀: ${s.skippedBecause.join(', ')})` : ''}`),
      el('li', null, `시간 ${typeof s.durationMs === 'number' ? `${s.durationMs.toFixed(1)} ms` : NA} · 재시도 ${num(s.retries)}`),
      el('li', null, `입력 ${num(s.inputCount)} · 출력 ${num(s.outputCount)} · 오류 ${num(s.errorCount)}`),
    ),
    errors.length > 0 ? el('ul', { class: 'lines fail' }, ...errors.map((e) => el('li', null, `${orNA(e.kind)}: ${orNA(e.message)}${e.itemId ? ` (${e.itemId})` : ''}${e.routed ? ' · routed' : ''}`))) : null,
    incomplete.length > 0
      ? el('ul', { class: 'lines' }, ...incomplete.map((e) => el('li', null, `불완전 ${orNA(e.reason)} · 루트 ${orNA(e.rootItemId)} · item ${Array.isArray(e.itemIds) ? e.itemIds.length : NA}개`)))
      : null,
  );
}

function dagNodePanel(ctx, id) {
  const n = ctx.byId.get(id);
  if (!n) return [el('p', { class: 'fail' }, `노드 ${id}를 규칙에서 찾지 못함`)];
  const t = typeInfo(n.type);
  const ins = ctx.dag.edges.filter((e) => e.to.node === id);
  const outs = ctx.dag.edges.filter((e) => e.from.node === id);
  const isJev = n.type === 'jev';
  return [
    el('h2', null, el('code', null, n.id), ' ', el('span', { class: 'type-chip' }, n.type)),
    el('p', null, t.desc),
    el('p', { class: 'muted' }, `onError ${n.onError === null ? '미지정(엔진 기본값 abort)' : n.onError}`),
    el(
      'div',
      { class: 'dblock' },
      el('h3', null, `입력 ${ins.length}`),
      ins.length > 0
        ? el('ul', { class: 'lines' }, ...ins.map((e) => el('li', null, el('code', null, e.to.port), ' ← ', nodeButton(ctx, e.from.node, `${e.from.node}.${e.from.port}`))))
        : el('p', { class: 'muted' }, '없음'),
    ),
    el(
      'div',
      { class: 'dblock' },
      el('h3', null, `출력 ${outs.length}`),
      outs.length > 0
        ? el('ul', { class: 'lines' }, ...outs.map((e) => el('li', null, el('code', null, e.from.port), ' → ', nodeButton(ctx, e.to.node, `${e.to.node}.${e.to.port}`))))
        : el('p', { class: 'muted' }, '없음'),
    ),
    el('div', { class: 'dblock' }, el('h3', null, '실행 통계'), statsBlock(ctx, id)),
    isJev ? el('div', { class: 'dblock' }, el('h3', null, '질문 전문'), questionsView(n.config)) : null,
    el('div', { class: 'dblock' }, el('h3', null, isJev ? '그 밖의 config' : 'config'), isObj(n.config) ? kvList(n.config, isJev ? ['questions'] : null) : configValue(n.config)),
    yamlBlock(n.yamlSource),
  ];
}

// 레코드 추적의 그래프 경로 블록(도메인·generic 공용).
function dagPathBlock(ctx) {
  const t = ctx.trace;
  const tr = ctx.detail.trace;
  return el(
    'div',
    { class: 'dblock' },
    el('h3', null, '그래프 경로'),
    el('p', null, '출발(roots/parents 접두사): ', ...[...t.sources].flatMap((id, i) => [i > 0 ? ', ' : null, nodeButton(ctx, id)])),
    el('p', null, '도착: ', nodeButton(ctx, t.dest), ` · 경로 위 노드 ${t.nodes.size}개 · 엣지 ${t.edges.size}개`),
    t.sources.size === 0 ? el('p', { class: 'fail' }, 'roots/parents가 규칙의 어떤 노드도 가리키지 않아 경로를 그릴 수 없음') : null,
    t.missing.length > 0 ? el('p', { class: 'fail' }, `규칙에 없는 노드를 가리키는 id: ${t.missing.join(', ')}`) : null,
    el('p', { class: 'muted' }, `meta.roots: ${tr.roots.length > 0 ? tr.roots.join(', ') : NA}`),
    el('p', { class: 'muted' }, `meta.parents: ${tr.parents.length > 0 ? tr.parents.join(', ') : NA}`),
  );
}

function genericTracePanel(ctx) {
  const d = ctx.detail;
  const jev = ctx.dag.nodes.find((n) => n.type === 'jev');
  const run = ctx.runData ? ctx.runData.run : null;
  return [
    el('h2', null, '레코드 경로'),
    el('p', null, el('code', null, d.key), ' · ', el('code', null, d.name), ` · ${d.bucketLabel}`, d.report.clause !== null ? ` · ${d.report.clause}` : ''),
    el('p', null, reportLoc(run, d.report), ' · ', el('a', { href: prHash(d.runId, d.key) }, '리뷰 대조 카드로')),
    dagPathBlock(ctx),
    el('div', { class: 'dblock' }, el('h3', null, 'report'), ...reportParts(d.report)),
    el('details', { class: 'dblock more' }, el('summary', null, '레코드 value 원본'), jsonTree(d.trace.fullState, 1)),
    el('div', { class: 'dblock' }, el('h3', null, '질문 전문'), jev ? questionsView(jev.config) : el('p', { class: 'muted' }, `jev 노드 ${NA}`)),
  ];
}

function dagTracePanel(ctx) {
  const d = ctx.detail;
  if (d.kind === 'generic') return genericTracePanel(ctx);
  const tr = d.trace;
  const jev = ctx.dag.nodes.find((n) => n.type === 'jev');
  const run = ctx.runData ? ctx.runData.run : null;
  return [
    el('h2', null, '레코드 경로'),
    el('p', null, el('code', null, d.key), ' · ', el('code', null, d.name), ` · ${d.bucketLabel}`),
    el('p', null, locLink(run, d, run ? run.head : null), ' · ', el('a', { href: prHash(d.runId, d.key) }, '리뷰 대조 카드로')),
    dagPathBlock(ctx),
    el(
      'div',
      { class: 'dblock' },
      el('h3', null, 'Jev 입력(규칙 judgeStates 설정으로 재구성)'),
      el('p', { class: 'muted' }, '결과 파일에는 Jev 입력이 저장되지 않습니다. 레코드 전체 state(value.left)에 judgeStates 노드의 config.fields를 엔진과 같은 operand 평가기로 적용해 서버가 결정적으로 재구성한 값입니다.'),
      tr.jevInputError ? el('p', { class: 'fail' }, tr.jevInputError) : tr.jevInput === null ? el('p', { class: 'muted' }, NA) : jsonTree(tr.jevInput, 1),
    ),
    el('details', { class: 'dblock more' }, el('summary', null, '레코드 전체 state(저장값) — value.left'), jsonTree(tr.fullState, 1)),
    el('div', { class: 'dblock' }, el('h3', null, '질문 전문'), jev ? questionsView(jev.config) : el('p', { class: 'muted' }, `jev 노드 ${NA}`)),
    el('div', { class: 'dblock' }, el('h3', null, '원본 답 확률 (value.right.answers)'), answersView(tr.answers)),
    decisionBlock(d, run),
    rpcBlock(d),
    el('div', { class: 'dblock' }, el('h3', null, '토큰 사용량'), el('p', null, tr.usage ? `입력 ${num(tr.usage.inputTokens)} · 출력 ${num(tr.usage.outputTokens)}` : NA)),
  ];
}

function dagOverviewPanel(ctx) {
  const out = [
    el('h2', null, '안내'),
    el(
      'ul',
      { class: 'lines' },
      el('li', null, '노드를 누르면 설명·입출력·config·원본 YAML을 봅니다. 엣지에 마우스를 올리면 포트 이름이 보입니다.'),
      el('li', null, '드래그로 이동, 휠로 확대/축소, "맞춤"으로 전체 보기.'),
      el('li', null, '레코드 경로는 리뷰 대조 화면 카드 확장 영역의 "DAG에서 경로 보기"로 엽니다.'),
    ),
  ];
  if (!ctx.runData) {
    out.push(el('p', { class: 'muted' }, '실행을 선택하면 노드별 출력 수와 실패·오류를 표시합니다.'));
    return out;
  }
  const rt = ctx.runData.runtime;
  if (!rt) {
    out.push(el('p', { class: 'muted' }, `실행 통계 ${NA} (결과 파일 미연결)`));
    return out;
  }
  out.push(el('h3', null, `런타임 오류 ${rt.errors.length}`));
  out.push(
    rt.errors.length > 0
      ? el('ul', { class: 'lines' }, ...rt.errors.map((e) => el('li', null, isObj(e) && typeof e.nodeId === 'string' ? nodeButton(ctx, e.nodeId) : NA, ` ${isObj(e) ? orNA(e.kind) : NA}: ${isObj(e) ? orNA(e.message) : NA}`)))
      : el('p', { class: 'muted' }, '없음'),
  );
  const tally = new Map();
  for (const e of rt.incomplete) {
    if (!isObj(e) || typeof e.nodeId !== 'string') continue;
    const k = `${e.nodeId}\u0000${orNA(e.reason)}`;
    const prev = tally.get(k) || { nodeId: e.nodeId, reason: orNA(e.reason), roots: 0, items: 0 };
    prev.roots += 1;
    prev.items += Array.isArray(e.itemIds) ? e.itemIds.length : 0;
    tally.set(k, prev);
  }
  out.push(el('h3', null, `불완전(incomplete) ${rt.incomplete.length}`));
  out.push(
    tally.size > 0
      ? el('ul', { class: 'lines' }, ...[...tally.values()].map((x) => el('li', null, nodeButton(ctx, x.nodeId), ` ${x.reason} · 루트 ${x.roots}개 · item ${x.items}개`)))
      : el('p', { class: 'muted' }, '없음'),
  );
  return out;
}

function renderDagPanel(ctx) {
  let content;
  if (ctx.selected !== null) {
    const back = ctx.key ? el('button', { type: 'button', class: 'dag-btn', onclick: () => selectDagNode(ctx, null) }, '← 레코드 경로로') : null;
    content = [back, ...dagNodePanel(ctx, ctx.selected)];
  } else if (ctx.key && ctx.traceError) {
    content = [el('p', { class: 'fail' }, ctx.traceError)];
  } else if (ctx.key && !ctx.trace) {
    content = [el('p', { class: 'muted' }, '레코드 추적 불러오는 중…')];
  } else if (ctx.trace) {
    content = dagTracePanel(ctx);
  } else {
    content = dagOverviewPanel(ctx);
  }
  ctx.panel.replaceChildren(...content.filter((x) => x));
  ctx.panel.scrollTop = 0;
}

async function renderDag(h) {
  topMetaEl.textContent = '';
  const index = await getJson('/api/index');
  const runRow = h.runId ? index.runs.find((r) => r.id === h.runId) : null;
  if (h.runId && !runRow) throw new Error(`실행 ${h.runId}을(를) index.json에서 찾지 못함`);
  // 실행이 있으면 그 실행의 규칙, 없으면 ?rule= 또는 최상위 rule.
  const ruleId = runRow ? runRow.ruleId : h.rule || index.rule.id;
  const dag = await getJson(`/api/dag?rule=${encodeURIComponent(ruleId)}`);
  const runData = h.runId ? await getJson(`/api/runs/${encodeURIComponent(h.runId)}/dag`) : null;
  const reuse = dagCtx !== null && dagCtx.runId === h.runId && dagCtx.ruleId === ruleId && viewEl.contains(dagCtx.root);
  if (!reuse) {
    dagCtx = buildDagView(dag, index, h.runId, runData, ruleId);
    viewEl.replaceChildren(dagCtx.root);
    dagCtx.applyPanel();
    initialView(dagCtx);
  }
  const ctx = dagCtx;
  if (ctx.key !== h.key) ctx.selected = null;
  ctx.key = h.key;
  ctx.trace = null;
  ctx.detail = null;
  ctx.traceError = null;
  applyDagDecor(ctx);
  renderDagPanel(ctx);
  if (!h.key) return;
  try {
    const d = await getJson(`/api/runs/${encodeURIComponent(h.runId)}/records/${encodeURIComponent(h.key)}`);
    if (dagCtx !== ctx || ctx.key !== h.key) return;
    ctx.detail = d;
    ctx.trace = computeTrace(ctx.dag, d.trace, h.key);
  } catch (err) {
    if (dagCtx !== ctx || ctx.key !== h.key) return;
    ctx.traceError = `레코드 추적 불러오기 실패: ${err.message}`;
  }
  applyDagDecor(ctx);
  renderDagPanel(ctx);
  if (ctx.trace) initialView(ctx);
}

/* ------------------------------ 라우터 ------------------------------ */

async function route() {
  const h = parseHash();
  showStatus(null);
  setNav(h.page);
  document.body.classList.toggle('dag-mode', h.page === 'dag');
  try {
    if (h.page === 'dag') {
      current = { runId: null, key: null };
      await renderDag(h);
      return;
    }
    if (h.page === 'home') {
      current = { runId: null, key: null };
      renderHome(await getJson('/api/index'));
      return;
    }
    const sameRun = current.runId === h.runId && viewEl.querySelector('.pr-head');
    current = { runId: h.runId, key: h.key };
    if (!sameRun) {
      const data = await getJson(`/api/runs/${encodeURIComponent(h.runId)}`);
      if (data.kind === 'generic') renderGenericPr(data);
      else renderPr(data);
    }
    await applyExpansion(h.runId, h.key);
  } catch (err) {
    viewEl.replaceChildren();
    showStatus(`불러오기 실패: ${err.message}`, true);
  }
}

window.addEventListener('hashchange', route);
route();
