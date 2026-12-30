'use strict';

// Pure review-loop policy shared by the audit and publish jobs. It has no I/O so
// `node --test policy/*.test.js` checks every rule without GitHub.

const MARKER = '<!-- go-dst-openai-bug-review -->';
const STATE_PREFIX = '<!-- go-dst-review-state:';
const BOT_LOGIN = 'github-actions[bot]';

const BLOCKING_ORIGINS = new Set(['this_change', 'fix_regression']);
const SEVERITY_RANK = { critical: 0, high: 1, medium: 2 };
const NON_PRODUCTION = [
  /_test\.go$/,
  /^tests\//,
  /(^|\/)testdata\//,
  /^docs\//,
  /^skills\//,
  /^\.github\//,
  /\.md$/,
  /^llms\.txt$/,
  /(^|\/)go\.sum$/,
];

function emptyState() {
  return { version: 1, rounds: [], last_findings: [] };
}

// findSticky returns the review's own comment. Only a comment the workflow's bot
// wrote counts. The marker alone would let anyone who can comment supply the round
// count and the earlier findings, and the bot would then write into their comment.
function findSticky(comments) {
  return (comments || []).find((c) => c && c.user && c.user.login === BOT_LOGIN &&
    typeof c.body === 'string' && c.body.includes(MARKER));
}

function validRound(r) {
  return Boolean(r) && typeof r === 'object' && Number.isInteger(r.round) && typeof r.sha === 'string' && r.sha !== '';
}

// decodeState reads the hidden block from the sticky comment. A missing or
// damaged block, or one with a damaged round, restarts at round one. It never throws.
function decodeState(body) {
  if (typeof body !== 'string') return emptyState();
  const start = body.lastIndexOf(STATE_PREFIX);
  if (start < 0) return emptyState();
  const end = body.indexOf('-->', start + STATE_PREFIX.length);
  if (end < 0) return emptyState();
  try {
    const encoded = body.slice(start + STATE_PREFIX.length, end).trim();
    const state = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    if (!state || state.version !== 1 || !Array.isArray(state.rounds) || !state.rounds.every(validRound)) return emptyState();
    if (!Array.isArray(state.last_findings) || !state.last_findings.every((f) => Boolean(f) && typeof f === 'object')) {
      state.last_findings = [];
    }
    return state;
  } catch (err) {
    return emptyState();
  }
}

// Base64 keeps `-->` inside a finding from closing the HTML comment early.
function encodeState(state) {
  return `${STATE_PREFIX}${Buffer.from(JSON.stringify(state), 'utf8').toString('base64')} -->`;
}

function isProductionPath(path) {
  return !NON_PRODUCTION.some((re) => re.test(path));
}

// scopeFiles reads `git diff --numstat` output into the list of files a round
// looks at. The reviewer gets it in the context file, so it starts from the scope
// instead of working it out. A binary file reports "-" and counts as no lines.
function scopeFiles(numstat) {
  const files = [];
  for (const line of String(numstat || '').split('\n')) {
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const count = (text) => {
      const value = Number.parseInt(text, 10);
      return Number.isFinite(value) ? value : 0;
    };
    const path = parts.slice(2).join('\t');
    files.push({ path, added: count(parts[0]), deleted: count(parts[1]), production: isProductionPath(path) });
  }
  return files;
}

// productionLinesAdded sums the added lines of production files. Deletions are
// free, so a change that mostly deletes gets the smallest finding budget.
function productionLinesAdded(numstat) {
  return scopeFiles(numstat).reduce((total, f) => total + (f.production ? f.added : 0), 0);
}

// findingBudget is how many findings one round may publish. A larger change gets
// a longer list instead of being refused: 8 for each 600 added production lines
// started, and one more for each blocking finding the round before left open, so
// a small push does not leave the reviewer too little room to report them again.
// The total stops at 24. The last round re-checks the blocking findings still open
// and reports nothing else, so its budget is their number.
const FINDINGS_PER_STEP = 8;
const PROD_LINES_PER_STEP = 600;
const MAX_FINDINGS = 24;

function findingBudget({ mode, prodLines, openBlocking }) {
  const open = Number.isInteger(openBlocking) && openBlocking > 0 ? openBlocking : 0;
  if (mode === 'verify') return Math.max(1, open);
  const steps = Math.max(1, Math.ceil((Number.isFinite(prodLines) ? prodLines : 0) / PROD_LINES_PER_STEP));
  return Math.min(MAX_FINDINGS, open + FINDINGS_PER_STEP * steps);
}

// deltaIsOwnWork says whether the commits since the reviewed one are the pull
// request's own work. They are not after a rebase or force-push, which leaves the
// reviewed commit unreachable. They are not after a merge either: the diff from the
// reviewed commit would then hold whatever the base branch brought in. An unknown
// merge count is treated as a merge.
function deltaIsOwnWork({ lastIsAncestor, mergesSince }) {
  return lastIsAncestor === true && mergesSince === 0;
}

// reviewShapeProblem says what is wrong with a reviewer's output, or '' when it has
// the shape the schema asks for. A wrong shape must never read as a clean review.
// Nor must a review whose verdict and findings disagree: `clean` means no findings
// and `bugs_found` means at least one. Which of the two is wrong cannot be known,
// and the published verdict is counted from the findings.
function reviewShapeProblem(review) {
  if (!review || typeof review !== 'object' || Array.isArray(review)) return 'it is not an object';
  if (review.verdict !== 'clean' && review.verdict !== 'bugs_found') return 'its verdict is neither clean nor bugs_found';
  if (!Array.isArray(review.findings)) return 'it has no list of findings';
  for (const [i, f] of review.findings.entries()) {
    if (!f || typeof f !== 'object') return `finding ${i + 1} is not an object`;
    for (const key of ['severity', 'category', 'origin', 'evidence', 'path', 'title', 'explanation', 'suggested_fix']) {
      if (typeof f[key] !== 'string') return `finding ${i + 1} has no ${key}`;
    }
    if (typeof f.blocking !== 'boolean') return `finding ${i + 1} does not say whether it blocks`;
  }
  if ((review.verdict === 'clean') !== (review.findings.length === 0)) {
    return `its verdict is ${review.verdict} and it lists ${review.findings.length} finding(s)`;
  }
  return '';
}

// roundMode names what round `round` of `maxRounds` does, or '' when it does not
// run. Round one reads the whole diff. The last round only re-checks the blocking
// findings still open, so it can close findings and never open one, and it does
// not run when none are open. The rounds between read the commits pushed since
// the last review. Nothing grants a round past `maxRounds`.
function roundMode({ round, maxRounds, openBlocking, lastShaReachable }) {
  if (round > maxRounds) return '';
  if (round === 1) return 'full';
  if (round === maxRounds) return openBlocking > 0 ? 'verify' : '';
  return lastShaReachable ? 'delta' : 'full_with_history';
}

// planRound decides whether this push gets a review and what the reviewer may
// look at. `lastShaReachable` says whether the commits since the previously
// reviewed one are the pull request's own (see deltaIsOwnWork). `sinceLast` says
// that those commits, and not the whole diff, are what the round reads.
function planRound({ state, headSha, maxRounds, lastShaReachable }) {
  const done = state.rounds.length;
  const last = done > 0 ? state.rounds[done - 1] : null;
  const plan = { run: false, reason: '', round: done + 1, mode: 'full', lastSha: last ? last.sha : '', sinceLast: false };
  if (last && last.sha === headSha) {
    plan.round = done;
    plan.reason = 'already_reviewed';
    return plan;
  }
  const mode = roundMode({ round: done + 1, maxRounds, openBlocking: unresolvedBlocking(state), lastShaReachable });
  if (!mode) {
    plan.reason = done >= maxRounds ? 'budget_spent' : 'nothing_to_verify';
    return plan;
  }
  plan.mode = mode;
  plan.sinceLast = mode === 'delta' || (mode === 'verify' && lastShaReachable === true);
  plan.run = true;
  return plan;
}

// priorFindings is what the reviewer is told about the round before. The first
// round has nothing before it. The last round re-checks the blocking findings and
// is not shown the backlog, which it must not reopen.
function priorFindings(state, mode) {
  if (mode === 'full') return [];
  return mode === 'verify' ? state.last_findings.filter((f) => f.blocking === true) : state.last_findings;
}

// applyPolicy enforces the blocking rules mechanically instead of trusting the
// reviewer's own flag. It returns findings with stable ids, blocking first.
//
// A blocking finding the round before left open stays open until a round no
// longer reports it. So the first finding that carries each one ranks ahead of
// everything else and is kept whatever `maxFindings` is: the cap cuts new
// findings and the backlog only. A second report of the same earlier finding
// counts as new, so repeating one cannot push another out, and the list is never
// longer than the cap or the number of earlier blocking findings.
function applyPolicy({ findings, round, mode, prior, maxFindings }) {
  const priorBlocking = new Set((prior || []).filter((p) => p.blocking).map((p) => p.id));
  const notCarriedYet = new Set(priorBlocking);
  const judged = (Array.isArray(findings) ? findings : []).map((raw, index) => {
    const item = { ...raw, index };
    let blocking = raw.blocking === true;
    let demoted = '';
    if (blocking && !BLOCKING_ORIGINS.has(raw.origin)) {
      blocking = false;
      demoted = 'predates this pull request';
    }
    if (blocking && raw.evidence !== 'reproduced') {
      blocking = false;
      demoted = 'not reproduced';
    }
    if (blocking && mode !== 'full') {
      const carried = typeof raw.prior_id === 'string' && priorBlocking.has(raw.prior_id);
      if (mode === 'verify' && !carried) {
        blocking = false;
        demoted = 'the last round only re-checks findings that were already open';
      } else if (!carried && raw.origin !== 'fix_regression') {
        blocking = false;
        demoted = 'new report on code an earlier round already reviewed';
      }
    }
    item.blocking = blocking;
    item.demoted = demoted;
    item.carried = blocking && notCarriedYet.delete(raw.prior_id);
    return item;
  });
  judged.sort((a, b) => {
    if (a.carried !== b.carried) return a.carried ? -1 : 1;
    if (a.blocking !== b.blocking) return a.blocking ? -1 : 1;
    const sa = SEVERITY_RANK[a.severity] ?? 3;
    const sb = SEVERITY_RANK[b.severity] ?? 3;
    return sa !== sb ? sa - sb : a.index - b.index;
  });
  const kept = judged.filter((item, i) => item.carried || i < maxFindings).map((item, i) => {
    const { index, carried, ...rest } = item;
    return { ...rest, id: `r${round}-${i + 1}` };
  });
  return {
    blocking: kept.filter((f) => f.blocking),
    backlog: kept.filter((f) => !f.blocking),
    dropped: judged.length - kept.length,
  };
}

// repeatedCategories lists root-cause categories seen in both the previous round and
// this one. AGENTS.md asks for a design reassessment when that happens.
function repeatedCategories(prior, current) {
  const before = new Set((prior || []).map((f) => f.category));
  return [...new Set(current.map((f) => f.category))].filter((c) => before.has(c)).sort();
}

// publishedRound is the round already published for this commit, or null. A
// commit gets one round. Publishing the same review a second time would judge it
// against its own findings, and every finding carried from the round before would
// stop blocking.
function publishedRound(state, headSha) {
  const last = state.rounds.length > 0 ? state.rounds[state.rounds.length - 1] : null;
  return last && last.sha === headSha ? last : null;
}

// publicationProblem says why a review must not be published on `state`, or ''
// when it may be. The audit job planned the review as round `round`, on a state
// whose last reviewed commit was `lastSha`. A publish job that is run again after
// a later round was published still carries that plan. Its findings would be
// judged against findings they do not continue, so every one it carries would
// stop blocking, and it would be counted as one more round. Nothing is published
// past `maxRounds` either.
function publicationProblem({ state, round, lastSha, maxRounds }) {
  if (!Number.isInteger(round) || round < 1) return 'the audit job gave it no planned round';
  const done = state.rounds.length;
  const last = done > 0 ? state.rounds[done - 1].sha : '';
  if (round !== done + 1 || lastSha !== last) {
    return `it was planned as round ${round} after ${lastSha ? lastSha.slice(0, 7) : 'no earlier round'}, ` +
      `and the review now stands at round ${done}${last ? ` (${last.slice(0, 7)})` : ''}`;
  }
  if (round > maxRounds) return `round ${round} is past the limit of ${maxRounds} rounds`;
  return '';
}

function validLinesFromPatch(patch) {
  const valid = new Set();
  let rightLine = 0;
  for (const rawLine of String(patch || '').split('\n')) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(rawLine);
    if (hunk) {
      rightLine = Number.parseInt(hunk[1], 10);
      continue;
    }
    if (rightLine <= 0) continue;
    if ((rawLine.startsWith('+') && !rawLine.startsWith('+++')) || rawLine.startsWith(' ')) {
      valid.add(rightLine);
      rightLine++;
    }
  }
  return valid;
}

// GitHub refuses a comment over 65,536 characters. These bound one finding.
// renderSticky shortens the details further when a long list would not fit.
const MAX_COMMENT = 60000;
const MAX_EXPLANATION = 2500;
const MAX_FIX = 1500;
const MAX_TITLE = 300;
const MAX_SUMMARY = 3000;

function clip(text, max) {
  const value = String(text || '');
  return value.length > max ? `${value.slice(0, max)} …` : value;
}

function tag(item) {
  return `[${String(item.severity).toUpperCase()} · \`${item.category}\`]`;
}

function inlineBody(item) {
  return [
    `**${tag(item)} ${clip(item.title, MAX_TITLE)}**`,
    '',
    clip(item.explanation, MAX_EXPLANATION),
    '',
    `**Suggested fix:** ${clip(item.suggested_fix, MAX_FIX)}`,
    '',
    `_Blocking · ${item.id} · origin: ${item.origin}_`,
  ].join('\n');
}

function listLine(item, withDetail, scale) {
  const where = `\`${item.path}:${item.line}\``;
  const note = item.demoted ? ` _(backlog: ${item.demoted})_` : '';
  const head = `- **${tag(item)}** ${where} — **${clip(item.title, MAX_TITLE)}** (${item.id})${note}`;
  if (!withDetail) return head;
  return `${head}: ${clip(item.explanation, Math.floor(MAX_EXPLANATION * scale))} *(Fix: ${clip(item.suggested_fix, Math.floor(MAX_FIX * scale))})*`;
}

function compactFinding(item) {
  return {
    id: item.id,
    blocking: item.blocking,
    severity: item.severity,
    category: item.category,
    origin: item.origin,
    path: item.path,
    line: item.line,
    title: clip(item.title, MAX_TITLE),
    explanation: String(item.explanation || '').slice(0, 400),
  };
}

// nextState appends this round and replaces the stored findings. Earlier rounds
// keep counts only, so the comment stays far below GitHub's size limit.
function nextState(state, { round, sha, mode, blocking, backlog }) {
  return {
    version: 1,
    rounds: [...state.rounds, { round, sha, mode, blocking: blocking.length, backlog: backlog.length }],
    last_findings: [...blocking, ...backlog].map(compactFinding),
  };
}

// renderSticky writes the sticky comment. The finding budget grows with the
// change, so the size is measured and not assumed: while the comment is too long
// for GitHub, the details are halved. Titles and the stored state are never cut.
function renderSticky(args) {
  let body = '';
  for (let scale = 1; scale >= 1 / 64; scale /= 2) {
    body = stickyBody(args, scale);
    if (body.length <= MAX_COMMENT) break;
  }
  return body;
}

function stickyBody({ state, round, maxRounds, sha, model, effort, mode, summary, blocking, backlog, dropped, repeated, inlineIds }, scale) {
  const short = sha.slice(0, 7);
  const verdict = blocking.length === 0 ? 'MERGE-READY (0 blocking)' : `${blocking.length} blocking`;
  const lines = [
    MARKER,
    `### OpenAI Bug Audit — **${verdict}** · ${backlog.length} backlog · round ${round} of ${maxRounds}`,
    `Commit: \`${short}\` · Model: \`${model}\` (\`effort=${effort}\`) · Scope: \`${mode}\``,
    '',
    clip(summary, MAX_SUMMARY),
  ];
  if (blocking.length > 0) {
    lines.push('', '#### Blocking — fix these in one push');
    for (const item of blocking) lines.push(listLine(item, !inlineIds.has(item.id), scale));
  }
  if (backlog.length > 0) {
    lines.push('', '#### Backlog — does not block this pull request');
    for (const item of backlog) lines.push(listLine(item, true, scale));
  }
  if (dropped > 0) {
    lines.push('', `_${dropped} lower-ranked finding(s) omitted by the per-review cap._`);
  }
  if (repeated.length > 0) {
    lines.push(
      '',
      `**Repeated root cause:** ${repeated.map((c) => `\`${c}\``).join(', ')} appeared in consecutive rounds. ` +
        'AGENTS.md asks for a design reassessment before another patch.'
    );
  }
  // What the next push gets. The author reads this to know how many tries are left.
  const next = roundMode({ round: round + 1, maxRounds, openBlocking: blocking.length, lastShaReachable: true });
  if (next === '') {
    lines.push(
      '',
      '**The review is finished.** Later pushes are not reviewed and this verdict stands.' +
        (blocking.length > 0 ? ' Report the remaining blocking findings to the human instead of pushing again.' : '')
    );
  } else if (next === 'verify') {
    lines.push(
      '',
      '**One round is left.** It only re-checks the blocking findings above, so fix all of them in one push.'
    );
  }
  if (state.rounds.length > 1) {
    lines.push('', '#### Rounds');
    for (const r of state.rounds) {
      lines.push(`- Round ${r.round} at \`${String(r.sha).slice(0, 7)}\` (\`${r.mode}\`): ${r.blocking} blocking, ${r.backlog} backlog`);
    }
  }
  lines.push('', encodeState(state));
  return lines.join('\n');
}

// unresolvedBlocking is the number of blocking findings the last published round
// left. Until another round is published, the change still has them.
function unresolvedBlocking(state) {
  const last = state.rounds.length > 0 ? state.rounds[state.rounds.length - 1] : null;
  return last && Number.isInteger(last.blocking) && last.blocking > 0 ? last.blocking : 0;
}

module.exports = {
  MARKER,
  BOT_LOGIN,
  MAX_FINDINGS,
  emptyState,
  findSticky,
  deltaIsOwnWork,
  reviewShapeProblem,
  unresolvedBlocking,
  decodeState,
  encodeState,
  isProductionPath,
  scopeFiles,
  productionLinesAdded,
  findingBudget,
  roundMode,
  planRound,
  priorFindings,
  applyPolicy,
  repeatedCategories,
  publishedRound,
  publicationProblem,
  validLinesFromPatch,
  inlineBody,
  nextState,
  renderSticky,
};
