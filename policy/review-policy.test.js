'use strict';

// Run with `node --test policy/*.test.js`. Every rule has a passing case and a
// planted violation that must be rejected.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const policy = require('./review-policy.js');
const planReview = require('./review-plan.js');
const publishReview = require('./review-publish.js');

function finding(overrides) {
  return {
    severity: 'high',
    category: 'wrong_verdict',
    origin: 'this_change',
    evidence: 'reproduced',
    blocking: true,
    prior_id: '',
    path: 'internal/engine/explorer/explorer.go',
    line: 12,
    title: 'Exploration reports success after a timeout',
    explanation: 'A timed-out first timeline is counted as completed.',
    suggested_fix: 'Return an incomplete outcome.',
    ...overrides,
  };
}

const PATCH = '@@ -10,3 +10,4 @@\n context\n+added\n context\n context';
const BOT = { login: 'github-actions[bot]' };

// fakeGitHub records every write so tests can assert on what would be posted.
function fakeGitHub({ comments = [], files = [], reviews = [] } = {}) {
  const calls = { created: [], updated: [], reviews: [] };
  const rest = {
    issues: {
      listComments: 'listComments',
      createComment: async (args) => { calls.created.push(args); comments.push({ id: 900 + comments.length, body: args.body, user: BOT }); },
      updateComment: async (args) => { calls.updated.push(args); comments.find((c) => c.id === args.comment_id).body = args.body; },
    },
    pulls: {
      listFiles: 'listFiles',
      listReviews: 'listReviews',
      createReview: async (args) => { calls.reviews.push(args); reviews.push({ body: args.body }); },
    },
  };
  // An unknown route throws, so a step that asks GitHub for anything else fails its test.
  const paginate = async (route) => {
    const pages = { listComments: comments, listFiles: files, listReviews: reviews };
    if (!(route in pages)) throw new Error(`unexpected GitHub request: ${String(route)}`);
    return pages[route];
  };
  return { github: { rest, paginate }, calls, comments };
}

function fakeCore() {
  const core = { outputs: {}, failed: '', warnings: [], summaryText: '' };
  core.setOutput = (k, v) => { core.outputs[k] = v; };
  core.setFailed = (m) => { core.failed = m; };
  core.warning = (m) => { core.warnings.push(m); };
  core.summary = { addRaw(t) { core.summaryText += t; return this; }, async write() {} };
  return core;
}

const context = { repo: { owner: 'o', repo: 'r' }, payload: { pull_request: { number: 7 } } };

function withEnv(env, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v; }
  return fn().finally(() => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });
}

test('state survives a round trip and damaged state restarts at round one', () => {
  const state = { version: 1, rounds: [{ round: 1, sha: 'a'.repeat(40), mode: 'full', blocking: 1, backlog: 2 }], last_findings: [{ id: 'r1-1', title: 'contains --> and <!--' }] };
  const body = `${policy.MARKER}\nvisible text\n${policy.encodeState(state)}`;
  assert.deepEqual(policy.decodeState(body), state);
  assert.equal(body.split('-->').length, 3, 'encoded state must not contain a comment terminator');

  for (const damaged of ['', policy.MARKER, `${policy.MARKER}\n<!-- go-dst-review-state:not-base64!! -->`, `<!-- go-dst-review-state:${Buffer.from('{"version":2}').toString('base64')} -->`, null]) {
    assert.deepEqual(policy.decodeState(damaged), policy.emptyState());
  }
});

test('production line count ignores tests, docs, fixtures and deletions', () => {
  const numstat = [
    '120\t5\tinternal/engine/explorer/explorer.go',
    '80\t0\tcmd/go-dst/main.go',
    '900\t0\tinternal/engine/explorer/session_test.go',
    '400\t0\ttests/e2e/timeline_test.go',
    '300\t0\tdocs/WALKTHROUGH.md',
    '50\t0\t.github/workflows/ci.yml',
    '70\t0\tinternal/platform/harness/testdata/sample.go',
    '-\t-\tinternal/blob.bin',
    '0\t1041\tinternal/services/redis/commands.go',
  ].join('\n');
  assert.equal(policy.productionLinesAdded(numstat), 200);
  assert.equal(policy.productionLinesAdded(''), 0);
  // The same lines are the reviewer's list of files, each marked production or not.
  const files = policy.scopeFiles(numstat);
  assert.equal(files.length, 9);
  assert.deepEqual(files[0], { path: 'internal/engine/explorer/explorer.go', added: 120, deleted: 5, production: true });
  assert.deepEqual(files[2], { path: 'internal/engine/explorer/session_test.go', added: 900, deleted: 0, production: false });
  assert.deepEqual(files[7], { path: 'internal/blob.bin', added: 0, deleted: 0, production: true });
  assert.deepEqual(policy.scopeFiles('not numstat\n\n'), []);
  // Must-fail: a production file must never be classified as exempt.
  assert.equal(policy.isProductionPath('internal/triage/bundle/bundle.go'), true);
  assert.equal(policy.isProductionPath('internal/toolchain/overlay/rtfiles/sim_dst.go.tmpl'), true);
});

const round = (n, sha, mode, blocking) => ({ round: n, sha, mode, blocking, backlog: 0 });
const stateOf = (...rounds) => ({ version: 1, rounds, last_findings: [] });

test('planRound gives three rounds, the last only to re-check open findings, and nothing after', () => {
  const base = { maxRounds: 3, lastShaReachable: true };
  const none = policy.emptyState();
  const one = stateOf(round(1, 'aaa', 'full', 2));
  const oneClean = stateOf(round(1, 'aaa', 'full', 0));
  const twoOpen = stateOf(round(1, 'aaa', 'full', 2), round(2, 'bbb', 'delta', 1));
  const twoClean = stateOf(round(1, 'aaa', 'full', 2), round(2, 'bbb', 'delta', 0));
  const three = stateOf(...twoOpen.rounds, round(3, 'ccc', 'verify', 1));

  assert.deepEqual(pick(policy.planRound({ ...base, state: none, headSha: 'aaa' })), { run: true, round: 1, mode: 'full', reason: '' });
  // Round two reads the new commits whatever round one said.
  for (const state of [one, oneClean]) {
    assert.deepEqual(pick(policy.planRound({ ...base, state, headSha: 'bbb' })), { run: true, round: 2, mode: 'delta', reason: '' });
  }
  assert.deepEqual(pick(policy.planRound({ ...base, state: one, headSha: 'bbb', lastShaReachable: false })), { run: true, round: 2, mode: 'full_with_history', reason: '' });
  assert.equal(policy.planRound({ ...base, state: one, headSha: 'bbb' }).sinceLast, true);
  assert.equal(policy.planRound({ ...base, state: one, headSha: 'bbb', lastShaReachable: false }).sinceLast, false);
  // The same commit is never reviewed twice.
  assert.deepEqual(pick(policy.planRound({ ...base, state: one, headSha: 'aaa' })), { run: false, round: 1, mode: 'full', reason: 'already_reviewed' });

  // Round three runs only while a blocking finding is open, and only re-checks.
  assert.deepEqual(pick(policy.planRound({ ...base, state: twoOpen, headSha: 'ccc' })), { run: true, round: 3, mode: 'verify', reason: '' });
  assert.equal(policy.planRound({ ...base, state: twoOpen, headSha: 'ccc' }).sinceLast, true);
  const rebased = policy.planRound({ ...base, state: twoOpen, headSha: 'ccc', lastShaReachable: false });
  assert.deepEqual([rebased.mode, rebased.sinceLast], ['verify', false]);
  // Must-fail: with nothing open the last round would be a third look for new defects.
  assert.deepEqual(pick(policy.planRound({ ...base, state: twoClean, headSha: 'ccc' })), { run: false, round: 3, mode: 'full', reason: 'nothing_to_verify' });

  // Must-fail: a fourth round would restart the endless loop. Nothing grants one,
  // the label that used to grant it included.
  for (const head of ['ddd', 'eee']) {
    const fourth = policy.planRound({ ...base, state: three, headSha: head, lastShaReachable: head === 'ddd', labels: ['re-review'] });
    assert.deepEqual([fourth.run, fourth.reason], [false, 'budget_spent']);
  }
  // The same label does not buy a second review of a commit either.
  assert.equal(policy.planRound({ ...base, state: one, headSha: 'aaa', labels: ['re-review'] }).run, false);

  // roundMode is the one rule behind all of the above, for any cap.
  assert.equal(policy.roundMode({ round: 1, maxRounds: 1, openBlocking: 0, lastShaReachable: false }), 'full');
  assert.equal(policy.roundMode({ round: 2, maxRounds: 1, openBlocking: 5, lastShaReachable: true }), '');
  assert.equal(policy.roundMode({ round: 2, maxRounds: 2, openBlocking: 5, lastShaReachable: true }), 'verify');
  assert.equal(policy.roundMode({ round: 2, maxRounds: 2, openBlocking: 0, lastShaReachable: true }), '');
  assert.equal(policy.roundMode({ round: 3, maxRounds: 4, openBlocking: 0, lastShaReachable: true }), 'delta');
});

test('no pull request is refused for its size: the finding budget grows instead', () => {
  const budget = (prodLines) => policy.findingBudget({ mode: 'full', prodLines, openBlocking: 0 });
  assert.deepEqual([0, 1, 600].map(budget), [8, 8, 8]);
  assert.deepEqual([601, 1200].map(budget), [16, 16]);
  assert.deepEqual([1201, 5000, 1e9].map(budget), [24, 24, 24]);
  assert.equal(policy.MAX_FINDINGS, 24);
  // An unreadable line count gets the smallest budget, never none and never an unbounded one.
  assert.deepEqual([NaN, undefined, -5].map(budget), [8, 8, 8]);
  assert.equal(policy.findingBudget({ mode: 'delta', prodLines: 700, openBlocking: 0 }), 16);
  // The last round reports the open blocking findings and nothing else.
  assert.equal(policy.findingBudget({ mode: 'verify', prodLines: 5000, openBlocking: 3 }), 3);
  assert.equal(policy.findingBudget({ mode: 'verify', prodLines: 5000, openBlocking: 0 }), 1);

  // Must-fail: the plan has no size input, so no size can stop a review.
  const huge = policy.planRound({ state: policy.emptyState(), headSha: 'aaa', maxRounds: 3, lastShaReachable: false, prodLines: 1e9, maxProdLines: 600 });
  assert.deepEqual(pick(huge), { run: true, round: 1, mode: 'full', reason: '' });
  assert.equal('oversize' in huge, false);
});

function pick(plan) {
  return { run: plan.run, round: plan.round, mode: plan.mode, reason: plan.reason };
}

test('applyPolicy blocks only reproduced defects this pull request introduced', () => {
  const out = policy.applyPolicy({
    round: 1, mode: 'full', prior: [], maxFindings: 8,
    findings: [
      finding({ title: 'ok' }),
      finding({ title: 'old code', origin: 'pre_existing' }),
      finding({ title: 'reasoned only', evidence: 'reasoned' }),
      finding({ title: 'reviewer said backlog', blocking: false }),
      finding({ title: 'truthy is not true', blocking: 'true' }),
    ],
  });
  assert.deepEqual(out.blocking.map((f) => f.title), ['ok']);
  assert.deepEqual(out.backlog.map((f) => [f.title, f.demoted]), [
    ['old code', 'predates this pull request'],
    ['reasoned only', 'not reproduced'],
    ['reviewer said backlog', ''],
    ['truthy is not true', ''],
  ]);
  assert.deepEqual([...out.blocking, ...out.backlog].map((f) => f.id), ['r1-1', 'r1-2', 'r1-3', 'r1-4', 'r1-5']);
});

test('applyPolicy stops round two from opening new fronts on reviewed code', () => {
  const prior = [{ id: 'r1-1', blocking: true, category: 'wrong_verdict' }, { id: 'r1-2', blocking: false, category: 'fork_isolation' }];
  const out = policy.applyPolicy({
    round: 2, mode: 'delta', prior, maxFindings: 8,
    findings: [
      finding({ title: 'still broken', prior_id: 'r1-1' }),
      finding({ title: 'fix broke something', origin: 'fix_regression' }),
      finding({ title: 'missed in round one' }),
      finding({ title: 'carries a backlog item', prior_id: 'r1-2' }),
      finding({ title: 'invents an id', prior_id: 'r1-9' }),
    ],
  });
  assert.deepEqual(out.blocking.map((f) => f.title), ['still broken', 'fix broke something']);
  // Must-fail: none of these may block in a delta round.
  for (const f of out.backlog) {
    assert.equal(f.demoted, 'new report on code an earlier round already reviewed', f.title);
  }
  assert.equal(out.backlog.length, 3);
  // The same findings in a full round all block, which proves the rule above is what demoted them.
  const full = policy.applyPolicy({ round: 1, mode: 'full', prior, maxFindings: 8, findings: [finding({ title: 'missed in round one' })] });
  assert.equal(full.blocking.length, 1);
});

test('applyPolicy lets the last round close findings and never open one', () => {
  const prior = [{ id: 'r2-1', blocking: true, category: 'wrong_verdict' }, { id: 'r2-2', blocking: false, category: 'fork_isolation' }];
  const findings = [
    finding({ title: 'still broken', prior_id: 'r2-1' }),
    finding({ title: 'fix broke something', origin: 'fix_regression' }),
    finding({ title: 'new report' }),
    finding({ title: 'carries a backlog item', prior_id: 'r2-2' }),
    finding({ title: 'invents an id', prior_id: 'r2-9' }),
  ];
  const out = policy.applyPolicy({ round: 3, mode: 'verify', prior, maxFindings: 8, findings });
  assert.deepEqual(out.blocking.map((f) => f.title), ['still broken']);
  // Must-fail: nothing else may block in the last round, a regression included.
  assert.equal(out.backlog.length, 4);
  for (const f of out.backlog) {
    assert.equal(f.demoted, 'the last round only re-checks findings that were already open', f.title);
  }
  // The same regression blocks in a delta round, which proves the rule above is what demoted it.
  const delta = policy.applyPolicy({ round: 2, mode: 'delta', prior, maxFindings: 8, findings });
  assert.deepEqual(delta.blocking.map((f) => f.title), ['still broken', 'fix broke something']);
  // A carried finding that is not reproduced does not block in any round.
  const weak = policy.applyPolicy({ round: 3, mode: 'verify', prior, maxFindings: 8, findings: [finding({ prior_id: 'r2-1', evidence: 'reasoned' })] });
  assert.deepEqual([weak.blocking.length, weak.backlog[0].demoted], [0, 'not reproduced']);

  // The last round is shown the open blocking findings only.
  const state = { version: 1, rounds: [], last_findings: prior };
  assert.deepEqual(policy.priorFindings(state, 'verify').map((f) => f.id), ['r2-1']);
  assert.deepEqual(policy.priorFindings(state, 'delta').map((f) => f.id), ['r2-1', 'r2-2']);
  assert.deepEqual(policy.priorFindings(state, 'full_with_history').map((f) => f.id), ['r2-1', 'r2-2']);
  assert.deepEqual(policy.priorFindings(state, 'full'), []);
});

test('applyPolicy caps volume and keeps blocking findings first', () => {
  const findings = [];
  for (let i = 0; i < 6; i++) findings.push(finding({ title: `backlog ${i}`, blocking: false, severity: 'medium' }));
  for (let i = 0; i < 6; i++) findings.push(finding({ title: `blocking ${i}`, severity: i % 2 ? 'medium' : 'high' }));
  const out = policy.applyPolicy({ round: 1, mode: 'full', prior: [], maxFindings: 8, findings });
  assert.equal(out.blocking.length, 6);
  assert.equal(out.backlog.length, 2);
  assert.equal(out.dropped, 4);
  assert.deepEqual(out.blocking.map((f) => f.severity), ['high', 'high', 'high', 'medium', 'medium', 'medium']);
  assert.deepEqual(policy.applyPolicy({ round: 1, mode: 'full', prior: [], maxFindings: 8, findings: undefined }), { blocking: [], backlog: [], dropped: 0 });
});

test('repeatedCategories reports a root cause seen in consecutive rounds', () => {
  const prior = [{ category: 'run_settings_lost' }, { category: 'wrong_verdict' }];
  assert.deepEqual(policy.repeatedCategories(prior, [{ category: 'run_settings_lost' }, { category: 'fork_isolation' }, { category: 'run_settings_lost' }]), ['run_settings_lost']);
  assert.deepEqual(policy.repeatedCategories(prior, [{ category: 'fork_isolation' }]), []);
});

test('validLinesFromPatch accepts added and context lines only', () => {
  assert.deepEqual([...policy.validLinesFromPatch(PATCH)], [10, 11, 12, 13]);
  assert.deepEqual([...policy.validLinesFromPatch('@@ -1,2 +1,1 @@\n-removed\n kept')], [1]);
  assert.equal(policy.validLinesFromPatch(undefined).size, 0);
});

test('plan step writes reviewer context and reports the round', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'review-plan-'));
  const state = { version: 1, rounds: [{ round: 1, sha: 'aaa', mode: 'full', blocking: 1, backlog: 1 }], last_findings: [{ id: 'r1-1', blocking: true, title: 'earlier' }, { id: 'r1-2', blocking: false, title: 'backlog' }] };
  const gh = fakeGitHub({ comments: [{ id: 1, user: BOT, body: `${policy.MARKER}\n${policy.encodeState(state)}` }] });
  const core = fakeCore();
  // The delta has 700 added production lines; the whole diff has 40.
  const diffs = [];
  const exec = { getExecOutput: async (cmd, args) => {
    if (args[0] === 'diff') diffs.push(args[2]);
    const numstat = args[2] === 'aaa...bbb' ? '700\t2\tinternal/a.go\n30\t0\tinternal/a_test.go\n' : '40\t2\tinternal/a.go\n';
    return { exitCode: 0, stdout: { diff: numstat, 'rev-list': '0\n' }[args[0]] || '' };
  } };
  await withEnv({ GITHUB_WORKSPACE: workspace, HEAD_SHA: 'bbb', BASE_SHA: 'base', REVIEW_MAX_ROUNDS: '3' }, () => planReview({ github: gh.github, context, core, exec }));
  assert.deepEqual(core.outputs, { should_run: 'true', round: '2', last_sha: 'aaa', mode: 'delta', reason: '', max_findings: '17' });
  assert.deepEqual(diffs, ['aaa...bbb'], 'a delta round measures the commits since the last review');
  const written = JSON.parse(fs.readFileSync(path.join(workspace, '.codex-review', 'context.json'), 'utf8'));
  assert.deepEqual(written, {
    round: 2, max_rounds: 3, mode: 'delta', max_findings: 17, base_sha: 'base', head_sha: 'bbb', last_reviewed_sha: 'aaa',
    files: [
      { path: 'internal/a.go', added: 700, deleted: 2, production: true },
      { path: 'internal/a_test.go', added: 30, deleted: 0, production: false },
    ],
    prior_findings: state.last_findings,
  });
  assert.match(core.summaryText, /round 2 of 3 \(`delta`\): 2 file\(s\), 700 added production lines, at most 17 finding\(s\)/);

  // The last round: the open blocking finding only, and a budget of one.
  const open = { version: 1, rounds: [...state.rounds, { round: 2, sha: 'bbb', mode: 'delta', blocking: 1, backlog: 1 }], last_findings: [{ id: 'r2-1', blocking: true, title: 'still open' }, { id: 'r2-2', blocking: false, title: 'backlog' }] };
  const gh3 = fakeGitHub({ comments: [{ id: 1, user: BOT, body: `${policy.MARKER}\n${policy.encodeState(open)}` }] });
  const core3 = fakeCore();
  const workspace3 = fs.mkdtempSync(path.join(os.tmpdir(), 'review-plan-'));
  await withEnv({ GITHUB_WORKSPACE: workspace3, HEAD_SHA: 'ccc', BASE_SHA: 'base', REVIEW_MAX_ROUNDS: '3' }, () => planReview({ github: gh3.github, context, core: core3, exec }));
  assert.deepEqual(core3.outputs, { should_run: 'true', round: '3', last_sha: 'bbb', mode: 'verify', reason: '', max_findings: '1' });
  const written3 = JSON.parse(fs.readFileSync(path.join(workspace3, '.codex-review', 'context.json'), 'utf8'));
  assert.deepEqual([written3.mode, written3.max_findings, written3.last_reviewed_sha], ['verify', 1, 'bbb']);
  assert.deepEqual(written3.prior_findings, [{ id: 'r2-1', blocking: true, title: 'still open' }]);

  // Must-fail: once the rounds are spent the step must not run the reviewer.
  const spent = { version: 1, rounds: [...open.rounds, { round: 3, sha: 'ccc', mode: 'verify', blocking: 1, backlog: 0 }], last_findings: [] };
  const gh2 = fakeGitHub({ comments: [{ id: 1, user: BOT, body: `${policy.MARKER}\n${policy.encodeState(spent)}` }] });
  const core2 = fakeCore();
  const workspace2 = fs.mkdtempSync(path.join(os.tmpdir(), 'review-plan-'));
  await withEnv({ GITHUB_WORKSPACE: workspace2, HEAD_SHA: 'ddd', BASE_SHA: 'base', REVIEW_MAX_ROUNDS: '3' }, () => planReview({ github: gh2.github, context, core: core2, exec }));
  assert.equal(core2.outputs.should_run, 'false');
  assert.equal(core2.outputs.reason, 'budget_spent');
  assert.equal(core2.outputs.max_findings, '0');
  assert.match(core2.summaryText, /The review is finished: all 3 rounds are spent/);
  assert.equal(fs.existsSync(path.join(workspace2, '.codex-review')), false);
});

test('publish posts blocking findings inline, records state and fails the job', async () => {
  const gh = fakeGitHub({ files: [{ filename: 'internal/engine/explorer/explorer.go', patch: PATCH }] });
  const core = fakeCore();
  const review = { verdict: 'bugs_found', summary: 'Two issues.', findings: [finding(), finding({ title: 'backlog item', blocking: false, line: 11 })] };
  const sha = 'a'.repeat(40);
  const out = await withEnv(publishEnv(sha, review, 'full'), () => publishReview({ github: gh.github, context, core }));

  assert.equal(out.round, 1);
  assert.equal(gh.calls.created.length, 1);
  const body = gh.calls.created[0].body;
  assert.match(body, /\*\*1 blocking\*\* · 1 backlog · round 1 of 3/);
  assert.match(body, /#### Blocking/);
  assert.match(body, /#### Backlog/);
  assert.doesNotMatch(body, /The review is finished|One round is left/);
  assert.equal(gh.calls.reviews.length, 1);
  assert.equal(gh.calls.reviews[0].comments.length, 1, 'only blocking findings are posted inline');
  assert.equal(gh.calls.reviews[0].comments[0].line, 12);
  assert.match(core.failed, /1 blocking finding/);
  const state = policy.decodeState(body);
  assert.deepEqual(state.rounds, [{ round: 1, sha, mode: 'full', blocking: 1, backlog: 1 }]);
  assert.deepEqual(state.last_findings.map((f) => f.id), ['r1-1', 'r1-2']);

  // Round two on the stored state: the finding is still there, so one round is left.
  const core2 = fakeCore();
  const sha2 = 'b'.repeat(40);
  const still = { verdict: 'bugs_found', summary: 'Not fixed.', findings: [finding({ prior_id: 'r1-1', line: 500 })] };
  const out2 = await withEnv(publishEnv(sha2, still, 'delta', 8, state), () => publishReview({ github: gh.github, context, core: core2 }));
  assert.equal(out2.round, 2);
  assert.match(core2.failed, /1 blocking finding/);
  assert.equal(gh.calls.updated.length, 1, 'the sticky comment is updated in place');
  const body2 = gh.calls.updated[0].body;
  assert.match(body2, /\*\*1 blocking\*\* · 0 backlog · round 2 of 3/);
  assert.match(body2, /\*\*One round is left\.\*\* It only re-checks the blocking findings above/);
  assert.doesNotMatch(body2, /The review is finished/);

  // Round three, the last: a clean re-check turns the verdict green and ends the review.
  const core3 = fakeCore();
  const sha3 = 'c'.repeat(40);
  const out3 = await withEnv(publishEnv(sha3, { verdict: 'clean', summary: 'Fixed.', findings: [] }, 'verify', 8, policy.decodeState(body2)), () => publishReview({ github: gh.github, context, core: core3 }));
  assert.equal(out3.round, 3);
  assert.equal(core3.failed, '');
  const body3 = gh.calls.updated[1].body;
  assert.match(body3, /MERGE-READY \(0 blocking\)\*\* · 0 backlog · round 3 of 3/);
  assert.match(body3, /\*\*The review is finished\.\*\* Later pushes are not reviewed and this verdict stands\.$/m);
  assert.deepEqual(policy.decodeState(body3).rounds.map((r) => [r.round, r.mode, r.blocking]), [[1, 'full', 1], [2, 'delta', 1], [3, 'verify', 0]]);
  // Nothing in any comment asks a person to add anything to the pull request.
  for (const text of [body, body2, body3]) assert.doesNotMatch(text, /label/i);
});

test('a clean second round ends the review, and a last round that still blocks goes to the human', async () => {
  const one = { version: 1, rounds: [{ round: 1, sha: 'a'.repeat(40), mode: 'full', blocking: 1, backlog: 0 }], last_findings: [{ id: 'r1-1', blocking: true, category: 'wrong_verdict' }] };
  const gh = fakeGitHub({ comments: [{ id: 1, user: BOT, body: stickyWith(one) }], files: [] });
  await withEnv(publishEnv('b'.repeat(40), { verdict: 'clean', summary: '', findings: [] }, 'delta', 8, one), () => publishReview({ github: gh.github, context, core: fakeCore() }));
  assert.match(gh.calls.updated[0].body, /round 2 of 3/);
  assert.match(gh.calls.updated[0].body, /\*\*The review is finished\.\*\* Later pushes are not reviewed and this verdict stands\.$/m);

  const two = { version: 1, rounds: [...one.rounds, { round: 2, sha: 'b'.repeat(40), mode: 'delta', blocking: 1, backlog: 0 }], last_findings: [{ id: 'r2-1', blocking: true, category: 'wrong_verdict' }] };
  const gh2 = fakeGitHub({ comments: [{ id: 1, user: BOT, body: stickyWith(two) }], files: [] });
  const core2 = fakeCore();
  const review = { verdict: 'bugs_found', summary: '', findings: [finding({ prior_id: 'r2-1' }), finding({ title: 'late idea' })] };
  const out = await withEnv(publishEnv('c'.repeat(40), review, 'verify', 1, two), () => publishReview({ github: gh2.github, context, core: core2 }));
  assert.deepEqual([out.blocking.length, out.backlog.length, out.dropped], [1, 0, 1], 'the last round publishes the open finding and nothing else');
  assert.match(gh2.calls.updated[0].body, /The review is finished\.\*\* Later pushes are not reviewed and this verdict stands\. Report the remaining blocking findings to the human instead of pushing again\./);
  assert.match(core2.failed, /1 blocking finding/);
});

test('publish flags a repeated root cause and never trusts an unreadable review', async () => {
  const prior = { version: 1, rounds: [{ round: 1, sha: 'a'.repeat(40), mode: 'full', blocking: 1, backlog: 0 }], last_findings: [{ id: 'r1-1', blocking: true, category: 'wrong_verdict' }] };
  const stickyBody = `${policy.MARKER}\n${policy.encodeState(prior)}`;
  const gh = fakeGitHub({ comments: [{ id: 1, user: BOT, body: stickyBody }], files: [] });
  const core = fakeCore();
  const review = { verdict: 'bugs_found', summary: '', findings: [finding({ origin: 'fix_regression' })] };
  const out = await withEnv(publishEnv('b'.repeat(40), review, 'delta', 8, prior), () => publishReview({ github: gh.github, context, core }));
  assert.deepEqual(out.repeated, ['wrong_verdict']);
  assert.match(gh.calls.updated[0].body, /Repeated root cause:\*\* `wrong_verdict`/);
  assert.match(gh.calls.updated[0].body, /One round is left/);
  assert.equal(gh.calls.reviews.length, 0, 'a finding outside the diff hunks is listed in the sticky comment instead');
  assert.match(gh.calls.updated[0].body, /A timed-out first timeline is counted as completed/);

  // Must-fail: broken reviewer output must not consume a round or overwrite findings.
  const gh2 = fakeGitHub({ comments: [{ id: 1, user: BOT, body: stickyBody }] });
  const core2 = fakeCore();
  await withEnv(publishEnv('c'.repeat(40), '{not json', 'delta', 8, prior), () => publishReview({ github: gh2.github, context, core: core2 }));
  assert.equal(gh2.calls.updated.length, 0);
  assert.equal(gh2.comments[0].body, stickyBody);
  assert.match(core2.failed, /no usable review: it is not JSON/);
});

// spentState is a pull request whose three rounds are used, the last one leaving
// `blocking` findings open.
const spentState = (blocking) => ({
  version: 1,
  rounds: [
    { round: 1, sha: 'a'.repeat(40), mode: 'full', blocking: 1, backlog: 0 },
    { round: 2, sha: 'b'.repeat(40), mode: 'delta', blocking: 1, backlog: 0 },
    { round: 3, sha: 'c'.repeat(40), mode: 'verify', blocking, backlog: 0 },
  ],
  last_findings: [],
});
function stickyWith(state) { return `${policy.MARKER}\n${policy.encodeState(state)}`; }
function planEnv(head) { return { GITHUB_WORKSPACE: fs.mkdtempSync(path.join(os.tmpdir(), 'review-plan-')), HEAD_SHA: head, BASE_SHA: 'base', REVIEW_MAX_ROUNDS: '3' }; }
// publishEnv is the publish job's environment for a round the audit job planned on
// the stored state `on`.
function publishEnv(head, review, mode, maxFindings = 8, on = policy.emptyState()) {
  const last = on.rounds.length > 0 ? on.rounds[on.rounds.length - 1].sha : '';
  return wiredEnv({ round: String(on.rounds.length + 1), last_sha: last, mode, max_findings: String(maxFindings) }, head, review);
}
// wiredEnv hands the plan step's outputs to the publish job under the names
// openai-review.yml gives them.
function wiredEnv(outputs, head, review) {
  return {
    HEAD_SHA: head, CODEX_REVIEW_JSON: typeof review === 'string' ? review : JSON.stringify(review), REVIEW_MAX_ROUNDS: '3',
    REVIEW_ROUND: outputs.round, REVIEW_LAST_SHA: outputs.last_sha, REVIEW_MODE: outputs.mode, REVIEW_MAX_FINDINGS: outputs.max_findings,
  };
}
const gitExec = (merges) => ({ getExecOutput: async (cmd, args) => ({ exitCode: 0, stdout: { diff: '40\t2\tinternal/a.go\n', 'rev-list': `${merges}\n` }[args[0]] || '' }) });

test('only the bot\'s own comment holds the review state', async () => {
  const forged = { id: 5, user: { login: 'mallory' }, body: stickyWith(spentState(0)) };
  const real = { id: 9, user: BOT, body: stickyWith(policy.emptyState()) };
  assert.equal(policy.findSticky([forged, real]), real);
  assert.equal(policy.findSticky([forged]), undefined);
  assert.equal(policy.findSticky([{ id: 1, body: policy.MARKER }, null]), undefined);

  // Must-fail: a comment that claims the rounds are spent does not stop the review,
  // and the verdict is not written into that comment.
  const gh = fakeGitHub({ comments: [forged], files: [] });
  const core = fakeCore();
  await withEnv(planEnv('d'.repeat(40)), () => planReview({ github: gh.github, context, core, exec: gitExec(0) }));
  assert.deepEqual([core.outputs.should_run, core.outputs.round, core.outputs.mode], ['true', '1', 'full']);
  await withEnv(publishEnv('d'.repeat(40), { verdict: 'clean', summary: '', findings: [] }, 'full'), () => publishReview({ github: gh.github, context, core: fakeCore() }));
  assert.equal(gh.calls.updated.length, 0);
  assert.equal(gh.calls.created.length, 1);
  assert.equal(forged.body, stickyWith(spentState(0)));
});

test('a damaged round or finding in the stored state restarts cleanly', async () => {
  const damagedRounds = { version: 1, rounds: [null], last_findings: [] };
  const damagedFindings = { version: 1, rounds: [{ round: 1, sha: 'aaa', mode: 'full', blocking: 0, backlog: 0 }], last_findings: [null] };
  assert.deepEqual(policy.decodeState(policy.encodeState(damagedRounds)), policy.emptyState());
  assert.deepEqual(policy.decodeState(policy.encodeState({ version: 1, rounds: [{ round: 1 }] })), policy.emptyState());
  assert.deepEqual(policy.decodeState(policy.encodeState(damagedFindings)).last_findings, []);
  assert.equal(policy.decodeState(policy.encodeState(damagedFindings)).rounds.length, 1);

  // Must-fail: the plan and publish steps used to throw on these.
  for (const state of [damagedRounds, damagedFindings]) {
    const gh = fakeGitHub({ comments: [{ id: 1, user: BOT, body: stickyWith(state) }], files: [] });
    const core = fakeCore();
    await withEnv(planEnv('d'.repeat(40)), () => planReview({ github: gh.github, context, core, exec: gitExec(0) }));
    assert.equal(core.outputs.should_run, 'true');
    await withEnv(publishEnv('d'.repeat(40), { verdict: 'bugs_found', summary: '', findings: [finding()] }, 'delta', 8, policy.decodeState(stickyWith(state))), () => publishReview({ github: gh.github, context, core: fakeCore() }));
    assert.equal(gh.calls.updated.length, 1);
  }
});

test('round two looks at the delta only when it is the pull request\'s own work', async () => {
  assert.equal(policy.deltaIsOwnWork({ lastIsAncestor: true, mergesSince: 0 }), true);
  assert.equal(policy.deltaIsOwnWork({ lastIsAncestor: false, mergesSince: 0 }), false);
  assert.equal(policy.deltaIsOwnWork({ lastIsAncestor: true, mergesSince: 1 }), false);
  assert.equal(policy.deltaIsOwnWork({ lastIsAncestor: true, mergesSince: NaN }), false);

  const state = { version: 1, rounds: [{ round: 1, sha: 'aaa', mode: 'full', blocking: 1, backlog: 0 }], last_findings: [{ id: 'r1-1', blocking: true, title: 'earlier' }] };
  const modeAfter = async (merges) => {
    const gh = fakeGitHub({ comments: [{ id: 1, user: BOT, body: stickyWith(state) }] });
    const core = fakeCore();
    const env = planEnv('bbb');
    await withEnv(env, () => planReview({ github: gh.github, context, core, exec: gitExec(merges) }));
    const written = JSON.parse(fs.readFileSync(path.join(env.GITHUB_WORKSPACE, '.codex-review', 'context.json'), 'utf8'));
    return [core.outputs.mode, written.last_reviewed_sha];
  };
  assert.deepEqual(await modeAfter(0), ['delta', 'aaa']);
  // Must-fail: after the base branch is merged in, the diff from the reviewed commit
  // holds other people's work, so the reviewer is not pointed at it.
  assert.deepEqual(await modeAfter(1), ['full_with_history', '']);
});

test('a review of the wrong shape is never published as a clean verdict', async () => {
  assert.equal(policy.reviewShapeProblem({ verdict: 'clean', summary: '', findings: [] }), '');
  assert.equal(policy.reviewShapeProblem({ verdict: 'bugs_found', summary: '', findings: [finding()] }), '');
  const wrong = ['some text', [], {}, { error: 'rate limited' }, null, { verdict: 'clean', findings: 'none' },
    { verdict: 'clean', findings: [null] }, { verdict: 'bugs_found', findings: [{ ...finding(), blocking: 'yes' }] },
    { verdict: 'bugs_found', findings: [{ title: 'only a title' }] }];
  const prior = { version: 1, rounds: [{ round: 1, sha: 'a'.repeat(40), mode: 'full', blocking: 1, backlog: 0 }], last_findings: [{ id: 'r1-1', blocking: true, category: 'wrong_verdict' }] };
  for (const review of wrong) {
    assert.notEqual(policy.reviewShapeProblem(review), '', JSON.stringify(review));
    // Must-fail: nothing is written, no round is spent and the job is red.
    const gh = fakeGitHub({ comments: [{ id: 1, user: BOT, body: stickyWith(prior) }] });
    const core = fakeCore();
    await withEnv(publishEnv('c'.repeat(40), review, 'delta', 8, prior), () => publishReview({ github: gh.github, context, core }));
    assert.equal(gh.calls.updated.length + gh.calls.created.length, 0, JSON.stringify(review));
    assert.match(core.failed, /no usable review/);
  }
});

test('the check stays red while blocking findings are open and no review runs', async () => {
  const run = async (state, head) => {
    const gh = fakeGitHub({ comments: [{ id: 1, user: BOT, body: stickyWith(state) }] });
    const core = fakeCore();
    await withEnv(planEnv(head), () => planReview({ github: gh.github, context, core, exec: gitExec(0) }));
    return core;
  };
  const fourth = await run(spentState(2), 'd'.repeat(40));
  assert.equal(fourth.outputs.reason, 'budget_spent');
  assert.match(fourth.failed, /2 blocking finding\(s\) from the last reviewed commit are still open\. The review is finished: all 3 rounds are spent/);
  assert.doesNotMatch(fourth.failed, /label/i);
  const rerun = await run(spentState(1), 'c'.repeat(40));
  assert.equal(rerun.outputs.reason, 'already_reviewed');
  assert.match(rerun.failed, /1 blocking finding/);

  // Must-fail the other way: spent rounds with a clean last round are not red.
  assert.equal((await run(spentState(0), 'd'.repeat(40))).failed, '');
  // A clean second round ends the review without a third, and is not red either.
  const twoClean = { version: 1, rounds: spentState(0).rounds.slice(0, 2).map((r) => ({ ...r, blocking: r.round === 2 ? 0 : r.blocking })), last_findings: [] };
  const done = await run(twoClean, 'c'.repeat(40));
  assert.deepEqual([done.outputs.should_run, done.outputs.reason, done.failed], ['false', 'nothing_to_verify', '']);
  assert.match(done.summaryText, /none are open/);
});

test('a commit is published once: running the publish job again cannot change the verdict', async () => {
  const one = { version: 1, rounds: [{ round: 1, sha: 'a'.repeat(40), mode: 'full', blocking: 1, backlog: 0 }], last_findings: [{ id: 'r1-1', blocking: true, category: 'wrong_verdict' }] };
  const gh = fakeGitHub({ comments: [{ id: 1, user: BOT, body: stickyWith(one) }], files: [] });
  const sha = 'b'.repeat(40);
  const review = { verdict: 'bugs_found', summary: '', findings: [finding({ prior_id: 'r1-1' })] };
  const first = fakeCore();
  await withEnv(publishEnv(sha, review, 'delta', 8, one), () => publishReview({ github: gh.github, context, core: first }));
  assert.match(first.failed, /1 blocking finding/);
  const published = gh.comments[0].body;
  assert.equal(policy.decodeState(published).rounds.length, 2);

  // Must-fail: published a second time, the review would be judged against its own
  // findings (r2-1), the carried finding (r1-1) would stop blocking, and a red round
  // would turn green by re-running a failed job.
  assert.equal(policy.applyPolicy({ round: 2, mode: 'delta', prior: policy.decodeState(published).last_findings, maxFindings: 8, findings: review.findings }).blocking.length, 0);
  const again = fakeCore();
  const out = await withEnv(publishEnv(sha, review, 'delta', 8, one), () => publishReview({ github: gh.github, context, core: again }));
  assert.deepEqual(out, { round: 2, alreadyPublished: true });
  assert.match(again.failed, /1 blocking finding\(s\) at bbbbbbb \(round 2\)/);
  assert.equal(gh.comments[0].body, published, 'the sticky comment is untouched');
  assert.equal(gh.calls.updated.length, 1);

  // A clean round published once stays green on a re-run, even with unusable input.
  const clean = fakeGitHub({ comments: [{ id: 1, user: BOT, body: stickyWith(spentState(0)) }] });
  const core = fakeCore();
  await withEnv(publishEnv('c'.repeat(40), '{not json', 'verify'), () => publishReview({ github: clean.github, context, core }));
  assert.equal(core.failed, '');
  assert.equal(clean.calls.updated.length, 0);
  assert.deepEqual([policy.publishedRound(spentState(0), 'c'.repeat(40)).round, policy.publishedRound(spentState(0), 'd'.repeat(40)), policy.publishedRound(policy.emptyState(), 'a')], [3, null, null]);
});

test('a blocking finding always has its details somewhere', async () => {
  const sha = 'a'.repeat(40);
  const files = [{ filename: 'internal/engine/explorer/explorer.go', patch: PATCH }];
  const review = { verdict: 'bugs_found', summary: '', findings: [finding()] };
  const detail = /A timed-out first timeline is counted as completed/;

  // First look: the details are inline, the sticky comment has the title.
  const gh = fakeGitHub({ files });
  await withEnv(publishEnv(sha, review, 'full'), () => publishReview({ github: gh.github, context, core: fakeCore() }));
  assert.equal(gh.calls.reviews.length, 1);
  assert.doesNotMatch(gh.calls.created[0].body, detail);

  // An earlier run posted the inline review and stopped before it recorded the
  // round. The next run finds that review, posts none, and the sticky comment must
  // carry the details.
  const half = fakeGitHub({ files, reviews: [{ body: `<!-- go-dst-openai-inline:${sha}:r1 -->` }] });
  await withEnv(publishEnv(sha, review, 'full'), () => publishReview({ github: half.github, context, core: fakeCore() }));
  assert.equal(half.calls.reviews.length, 0);
  assert.match(half.calls.created[0].body, detail);

  // GitHub refuses the inline review: the round is still recorded, with the details.
  const refusing = fakeGitHub({ files });
  refusing.github.rest.pulls.createReview = async () => { const err = new Error('Unprocessable'); err.status = 422; throw err; };
  const core = fakeCore();
  await withEnv(publishEnv(sha, review, 'full'), () => publishReview({ github: refusing.github, context, core }));
  assert.match(refusing.calls.created[0].body, detail);
  assert.equal(policy.decodeState(refusing.calls.created[0].body).rounds.length, 1);
  assert.equal(core.warnings.length, 1);
  assert.match(core.failed, /1 blocking finding/);
});

test('the sticky comment stays under the size GitHub accepts', async () => {
  const long = 'x'.repeat(20000);
  const make = (n) => Array.from({ length: n }, (_, i) => finding({ title: `finding ${i} ${long}`, explanation: long, suggested_fix: long, line: 500 + i }));
  // Must-fail: unbounded, these findings alone are several times the limit.
  assert.ok(JSON.stringify(make(8)).length > 4 * 65536);
  const publish = async (n) => {
    const gh = fakeGitHub({ files: [] });
    await withEnv(publishEnv('a'.repeat(40), { verdict: 'bugs_found', summary: 'y'.repeat(20000), findings: make(n) }, 'full', n), () => publishReview({ github: gh.github, context, core: fakeCore() }));
    return gh.calls.created[0].body;
  };
  const body = await publish(8);
  assert.ok(body.length < 60000, `sticky comment is ${body.length} characters`);
  assert.equal(policy.decodeState(body).last_findings.length, 8);
  assert.match(body, /x{2500} …/, 'eight findings keep their full detail');
  assert.match(body, /y{3000} …/);
  assert.doesNotMatch(body, /y{3001}/);
  assert.ok(policy.inlineBody({ ...make(1)[0], id: 'r1-1' }).length < 5000);

  // The largest budget, none of it postable inline: the details are cut, and the
  // titles, the list and the stored state are all still there.
  const largest = await publish(policy.MAX_FINDINGS);
  assert.ok(largest.length <= 60000, `sticky comment is ${largest.length} characters`);
  assert.equal(policy.decodeState(largest).last_findings.length, policy.MAX_FINDINGS);
  assert.equal(largest.split('\n').filter((l) => l.startsWith('- **[HIGH')).length, policy.MAX_FINDINGS);
  assert.doesNotMatch(largest, /x{2500} …/);
  // Must-fail: at full detail the same list is too long for GitHub.
  assert.ok(policy.MAX_FINDINGS * (2500 + 1500) > 65536);
});

test('a publication applies only to the state it was planned on, and never past the last round', async () => {
  const one = { version: 1, rounds: [{ round: 1, sha: 'a'.repeat(40), mode: 'full', blocking: 1, backlog: 0 }], last_findings: [{ id: 'r1-1', blocking: true, category: 'wrong_verdict' }] };
  const gh = fakeGitHub({ comments: [{ id: 1, user: BOT, body: stickyWith(one) }], files: [] });
  const still = (priorId) => ({ verdict: 'bugs_found', summary: '', findings: [finding({ prior_id: priorId })] });
  const second = publishEnv('b'.repeat(40), still('r1-1'), 'delta', 8, one);
  await withEnv(second, () => publishReview({ github: gh.github, context, core: fakeCore() }));
  const two = policy.decodeState(gh.comments[0].body);
  await withEnv(publishEnv('c'.repeat(40), still('r2-1'), 'verify', 1, two), () => publishReview({ github: gh.github, context, core: fakeCore() }));
  const finished = gh.comments[0].body;
  assert.match(finished, /\*\*1 blocking\*\* · 0 backlog · round 3 of 3/);

  // Must-fail: the round-two publish job is run again after round three. Judged
  // against round three's findings, its carried finding would stop blocking, and
  // it would be recorded as a fourth round with a clean verdict.
  const core = fakeCore();
  await withEnv(second, () => publishReview({ github: gh.github, context, core }));
  assert.equal(gh.comments[0].body, finished, 'the sticky comment is untouched');
  assert.equal(gh.calls.updated.length, 2);
  assert.equal(core.failed, 'The review of bbbbbbb is not published: it was planned as round 2 after aaaaaaa, and the review now stands at round 3 (ccccccc). The sticky comment is unchanged.');

  // The rule, case by case. Only a plan made on the stored state passes.
  const problem = (state, round, lastSha) => policy.publicationProblem({ state, round, lastSha, maxRounds: 3 });
  assert.equal(problem(policy.emptyState(), 1, ''), '');
  assert.equal(problem(one, 2, 'a'.repeat(40)), '');
  assert.equal(problem(two, 3, 'b'.repeat(40)), '');
  // The round matches and the commit does not: the review was restarted in between.
  assert.match(problem({ ...one, rounds: [{ ...one.rounds[0], sha: 'f'.repeat(40) }] }, 2, 'a'.repeat(40)), /planned as round 2 after aaaaaaa, and the review now stands at round 1 \(fffffff\)/);
  // The sticky comment was deleted in between.
  assert.match(problem(policy.emptyState(), 2, 'a'.repeat(40)), /planned as round 2 after aaaaaaa, and the review now stands at round 0$/);
  // A workflow that does not hand the plan to the publish job publishes nothing.
  assert.equal(problem(one, 0, ''), 'the audit job gave it no planned round');
  // Nothing is published past the last round, even on a plan that matches.
  assert.equal(problem(spentState(1), 4, 'c'.repeat(40)), 'round 4 is past the limit of 3 rounds');
  const spent = fakeGitHub({ comments: [{ id: 1, user: BOT, body: stickyWith(spentState(1)) }], files: [] });
  const core4 = fakeCore();
  await withEnv(publishEnv('d'.repeat(40), still('r3-1'), 'delta', 8, spentState(1)), () => publishReview({ github: spent.github, context, core: core4 }));
  assert.equal(spent.calls.updated.length, 0);
  assert.match(core4.failed, /is not published: round 4 is past the limit of 3 rounds/);

  // A first round has no commit before it. The plan says so with an empty value,
  // and the publication passes on a pull request that has no sticky comment yet.
  const fresh = fakeGitHub({ files: [] });
  const core1 = fakeCore();
  await withEnv(planEnv('a'.repeat(40)), () => planReview({ github: fresh.github, context, core: core1, exec: gitExec(0) }));
  assert.deepEqual([core1.outputs.round, core1.outputs.last_sha], ['1', '']);
  await withEnv(wiredEnv(core1.outputs, 'a'.repeat(40), still('')), () => publishReview({ github: fresh.github, context, core: fakeCore() }));
  assert.equal(fresh.calls.created.length, 1);
  assert.deepEqual(policy.decodeState(fresh.comments[0].body).rounds.map((r) => [r.round, r.mode, r.blocking]), [[1, 'full', 1]]);
});

test('no cap drops a blocking finding carried from the round before', async () => {
  const ids = Array.from({ length: 10 }, (_, i) => `r1-${i + 1}`);
  const ten = { version: 1, rounds: [{ round: 1, sha: 'a'.repeat(40), mode: 'full', blocking: 10, backlog: 0 }], last_findings: ids.map((id) => ({ id, blocking: true, category: 'wrong_verdict' })) };
  const carried = ids.map((id) => finding({ prior_id: id, severity: 'medium' }));

  // Ten blocking findings are open and the follow-up push adds one line. The round
  // has room for all ten, and for the new findings a change of that size gets.
  const gh = fakeGitHub({ comments: [{ id: 1, user: BOT, body: stickyWith(ten) }], files: [] });
  const core = fakeCore();
  const oneLine = { getExecOutput: async (cmd, args) => ({ exitCode: 0, stdout: { diff: '1\t0\tinternal/a.go\n', 'rev-list': '0\n' }[args[0]] || '' }) };
  await withEnv(planEnv('b'.repeat(40)), () => planReview({ github: gh.github, context, core, exec: oneLine }));
  assert.deepEqual([core.outputs.mode, core.outputs.max_findings], ['delta', '18']);
  const out = await withEnv(wiredEnv(core.outputs, 'b'.repeat(40), { verdict: 'bugs_found', summary: '', findings: carried }), () => publishReview({ github: gh.github, context, core: fakeCore() }));
  assert.deepEqual([out.blocking.length, out.dropped], [10, 0]);
  assert.equal(policy.unresolvedBlocking(policy.decodeState(gh.comments[0].body)), 10, 'the last round must be shown all ten');

  const budget = (mode, prodLines, openBlocking) => policy.findingBudget({ mode, prodLines, openBlocking });
  assert.deepEqual([budget('delta', 1, 10), budget('full_with_history', 1, 10), budget('delta', 1, 0)], [18, 18, 8]);
  // The comment has room for 24 findings, so the budget stops there, and 24 is
  // still every finding a round can have left open.
  assert.deepEqual([budget('delta', 1, 24), budget('delta', 5000, 24), budget('full_with_history', 700, 9)], [24, 24, 24]);

  // Must-fail: a cap below the number of carried findings cuts the new findings
  // and the backlog, and never a carried one, however the others rank.
  const mixed = [finding({ title: 'new', origin: 'fix_regression', severity: 'critical' }), ...carried, finding({ title: 'backlog', blocking: false })];
  const cut = policy.applyPolicy({ round: 2, mode: 'delta', prior: ten.last_findings, maxFindings: 8, findings: mixed });
  assert.deepEqual(cut.blocking.map((f) => f.prior_id), ids);
  assert.deepEqual([cut.backlog.length, cut.dropped], [0, 2]);
  // With room, the new blocking finding follows the carried ones.
  const roomy = policy.applyPolicy({ round: 2, mode: 'delta', prior: ten.last_findings, maxFindings: 18, findings: mixed });
  assert.deepEqual(roomy.blocking.map((f) => f.prior_id), [...ids, '']);
  assert.deepEqual([roomy.backlog.length, roomy.dropped], [1, 0]);
  assert.deepEqual(Object.keys(roomy.blocking[0]).sort(), [...Object.keys(finding()), 'demoted', 'id'].sort());
  // Must-fail: a finding reported twice does not take the place of another carried
  // one, and the list stays within the cap: one place is kept per earlier finding.
  const twice = [...Array.from({ length: 30 }, () => finding({ prior_id: 'r1-1', severity: 'critical' })), ...carried];
  const deduped = policy.applyPolicy({ round: 2, mode: 'delta', prior: ten.last_findings, maxFindings: 18, findings: twice });
  assert.equal(deduped.blocking.length, 18);
  for (const id of ids) assert.ok(deduped.blocking.some((f) => f.prior_id === id), id);
});

test('a review whose verdict and findings disagree is never published', async () => {
  const ids = Array.from({ length: 10 }, (_, i) => `r1-${i + 1}`);
  const ten = { version: 1, rounds: [{ round: 1, sha: 'a'.repeat(40), mode: 'full', blocking: 10, backlog: 0 }], last_findings: ids.map((id) => ({ id, blocking: true, category: 'wrong_verdict' })) };
  // Every verdict the schema offers is one the publisher takes, with the findings it means.
  assert.deepEqual(require('./review-schema.json').properties.verdict.enum, ['clean', 'bugs_found']);
  assert.equal(policy.reviewShapeProblem({ verdict: 'clean', summary: '', findings: [] }), '');
  assert.equal(policy.reviewShapeProblem({ verdict: 'bugs_found', summary: '', findings: [finding({ blocking: false })] }), '');

  // Must-fail: each of these used to publish MERGE-READY over ten open findings.
  for (const [review, problem] of [
    [{ verdict: 'bugs_found', summary: '', findings: [] }, 'its verdict is bugs_found and it lists 0 finding(s)'],
    [{ verdict: 'clean', summary: '', findings: [finding()] }, 'its verdict is clean and it lists 1 finding(s)'],
    [{ verdict: 'approved', summary: '', findings: [] }, 'its verdict is neither clean nor bugs_found'],
    [{ verdict: '', summary: '', findings: [] }, 'its verdict is neither clean nor bugs_found'],
  ]) {
    assert.equal(policy.reviewShapeProblem(review), problem);
    const gh = fakeGitHub({ comments: [{ id: 1, user: BOT, body: stickyWith(ten) }], files: [] });
    const core = fakeCore();
    await withEnv(publishEnv('b'.repeat(40), review, 'delta', 18, ten), () => publishReview({ github: gh.github, context, core }));
    assert.equal(gh.calls.updated.length + gh.calls.created.length, 0, JSON.stringify(review));
    assert.equal(gh.comments[0].body, stickyWith(ten));
    assert.equal(core.failed, `The reviewer returned no usable review: ${problem}. No round was spent. Re-run the job.`);
  }
});

// ROUND_ONE_STATE is the hidden state block of a real sticky comment, copied byte
// for byte: the one round one left on pull request 24, with 15 blocking findings
// and 8 in the backlog. The scripts wrote it before that pull request changed how
// a round is planned and published, and the changed scripts then had to plan and
// publish rounds two and three from it. Stored state in this format must keep
// working, because a pull request has no other record of its earlier rounds.
const ROUND_ONE_STATE = [
  '<!-- go-dst-review-state:eyJ2ZXJzaW9uIjoxLCJyb3VuZHMiOlt7InJvdW5kIjoxLCJzaGEiOiJlOTkyZjk5OTU4N2NlZjIxMDk3OTk0N2JjOWI5ODk5Y2JmNmU5YjU0IiwibW9',
  'kZSI6ImZ1bGwiLCJibG9ja2luZyI6MTUsImJhY2tsb2ciOjh9XSwibGFzdF9maW5kaW5ncyI6W3siaWQiOiJyMS0xIiwiYmxvY2tpbmciOnRydWUsInNldmVyaXR5IjoiaGlnaCIsImN',
  'hdGVnb3J5Ijoib3Nfb3JfcHJvdG9jb2xfc2VtYW50aWNzIiwib3JpZ2luIjoidGhpc19jaGFuZ2UiLCJwYXRoIjoiaW50ZXJuYWwvc2ltc2VydmljZXMvc3FsYmFzZS9jb25uLmdvIiw',
  'ibGluZSI6MTQ3LCJ0aXRsZSI6IlRpbWUtZGVwZW5kZW50IFNRTCBmdW5jdGlvbnMgY2FuIGNvcnJ1cHQgZXhwcmVzc2lvbiBpbmRleGVzIiwiZXhwbGFuYXRpb24iOiJUaGUgcmVwbGF',
  'jZW1lbnQgZGF0ZSBmdW5jdGlvbnMgYXJlIHJlZ2lzdGVyZWQgd2l0aCBTUUxJVEVfREVURVJNSU5JU1RJQyBldmVuIHdoZW4gdGhlaXIgcmVzdWx0cyBkZXBlbmQgb24gdmlydHVhbCB',
  '0aW1lLiBJIHJhbiBnbyB0ZXN0IC1vdmVybGF5IC90bXAvcHIyNF9zcWxiYXNlLmpzb24gLi9pbnRlcm5hbC9zaW1zZXJ2aWNlcy9zcWxiYXNlIC1ydW4gJ15UZXN0QXVkaXQnIGFuZCB',
  'jcmVhdGVkIGFuIGluZGV4IG9uIGRhdGUoJ25vdycpLiBBZnRlciBhZHZhbmNpbmcgdmlydHVhbCB0aW1lIG9uZSBkYXksIGludGVncml0eV9jaGVjayByZXBvcnRlZCBhIG1pc3Npbmc',
  'gaW5kZXggcm93IGFuZCBERUxFVEUgZmFpbGVkIHdpdGggJ2RhdGFiYXNlIGRpc2sgaW1hZ2UgaXMgbWFsZm9ybWVkJy4gTmF0aXZlIn0seyJpZCI6InIxLTIiLCJibG9ja2luZyI6dHJ',
  '1ZSwic2V2ZXJpdHkiOiJoaWdoIiwiY2F0ZWdvcnkiOiJob3N0X25vbmRldGVybWluaXNtIiwib3JpZ2luIjoidGhpc19jaGFuZ2UiLCJwYXRoIjoiaW50ZXJuYWwvc2ltc2VydmljZXM',
  'vc3FsYmFzZS9jb25uLmdvIiwibGluZSI6MTY2LCJ0aXRsZSI6IlRoZSByZXBsYWNlbWVudCBkYXRlIGZ1bmN0aW9ucyBzdGlsbCByZWFkIHRoZSBob3N0IGNsb2NrIiwiZXhwbGFuYXR',
  'pb24iOiJUaGUgd3JhcHBlciBzdWJzdGl0dXRlcyBvbmx5IGEgdGV4dCBhcmd1bWVudCBlcXVhbCB0byAnbm93JyBvciBhbiBvbWl0dGVkIHZhbHVlLiBTUUxpdGUgYWxzbyByZWFkcyB',
  '0aGUgY2xvY2sgZm9yIHVuaXhlcG9jaCgnc3Vic2VjJyksIGRhdGV0aW1lKCdzdWJzZWNvbmQnKSBhbmQgYSBCTE9CIGNvbnRhaW5pbmcgJ25vdycuIFR3byBmcmVzaC1wcm9jZXNzIHJ',
  '1bnMgb2YgZ28gdGVzdCAtY291bnQ9MSAtb3ZlcmxheSAvdG1wL3ByMjRfc3FsYmFzZS5qc29uIC4vaW50ZXJuYWwvc2ltc2VydmljZXMvc3FsYmFzZSAtcnVuICdeVGVzdEF1ZGl0JCc',
  'gc3RvcmVkIGRpZmZlcmVudCB0aW1lc3RhbXBzLCAxNzk3NjM2ODEwLjczMiBhbmQgMTc5NzYzNjgxMS43MTUsIGluIGEgZ2VuZXJhdGVkIGNvbHVtbiBhdCBpIn0seyJpZCI6InIxLTM',
  'iLCJibG9ja2luZyI6dHJ1ZSwic2V2ZXJpdHkiOiJoaWdoIiwiY2F0ZWdvcnkiOiJ3cm9uZ192ZXJkaWN0Iiwib3JpZ2luIjoidGhpc19jaGFuZ2UiLCJwYXRoIjoiLmdpdGh1Yi9jb2R',
  'leC9yZXZpZXctcHVibGlzaC5qcyIsImxpbmUiOjY0LCJ0aXRsZSI6IkEgc3RhbGUgcHVibGlzaCBqb2IgY2FuIHNwZW5kIGEgZm91cnRoIHJvdW5kIGFuZCBjbGVhciBibG9ja2VycyI',
  'sImV4cGxhbmF0aW9uIjoiUHVibGljYXRpb24gZGVyaXZlcyBhIG5ldyByb3VuZCBmcm9tIHRoZSBsYXRlc3Qgc3RpY2t5IHN0YXRlIHdpdGhvdXQgdmVyaWZ5aW5nIHRoYXQgdGhlIGF',
  '1ZGl0IHdhcyBwbGFubmVkIGFnYWluc3QgdGhhdCBzdGF0ZS4gSSByYW4gbm9kZSAvdG1wL3ByMjQtcmV2aWV3LmNqcyB3aXRoIG1vY2tlZCBHaXRIdWIgY2FsbHMuIEFmdGVyIHB1Ymx',
  'pc2hpbmcgcm91bmRzIHR3byBhbmQgdGhyZWUgd2l0aCBhIGJsb2NrZXIgc3RpbGwgb3BlbiwgcmVydW5uaW5nIHRoZSBvbGRlciByb3VuZC10d28gcHVibGljYXRpb24gcHJvZHVjZWQ',
  'gJ01FUkdFLVJFQURZICgwIGJsb2NraW5nKScgYW5kICdyb3VuZCA0IG9mIDMnLiBUaGUgc3RhbGUgcHJpb3IgSURzIHdlcmUgZGVtb3RlZCBhZ2FpbnN0IHRoZSBuZXdlciBmaSJ9LHs',
  'iaWQiOiJyMS00IiwiYmxvY2tpbmciOnRydWUsInNldmVyaXR5IjoiaGlnaCIsImNhdGVnb3J5Ijoid3JvbmdfdmVyZGljdCIsIm9yaWdpbiI6InRoaXNfY2hhbmdlIiwicGF0aCI6Ii5',
  'naXRodWIvY29kZXgvcmV2aWV3LXBvbGljeS5qcyIsImxpbmUiOjEwNSwidGl0bGUiOiJTbWFsbCBmb2xsb3ctdXAgZGlmZnMgc2lsZW50bHkgZGlzY2FyZCB1bnJlc29sdmVkIGJsb2N',
  'rZXJzIiwiZXhwbGFuYXRpb24iOiJUaGUgZGVsdGEgYnVkZ2V0IGRlcGVuZHMgb25seSBvbiBhZGRlZCBwcm9kdWN0aW9uIGxpbmVzLiBBbiBpbml0aWFsIHJldmlldyBjYW4gcHVibGl',
  'zaCAyNCBibG9ja2VycyB3aGlsZSBhIG9uZS1saW5lIGZvbGxvdy11cCBhbGxvd3Mgb25seSBlaWdodC4gSSByYW4gbm9kZSAvdG1wL3ByMjQtcmV2aWV3LmNqcyB3aXRoIHRlbiBvcGV',
  'uIGJsb2NrZXJzIGFuZCBhIG9uZS1saW5lIGRlbHRhLiBFdmVuIHdoZW4gdGhlIHJldmlld2VyIHJldHVybmVkIGFsbCB0ZW4gcmVwcm9kdWNlZCBibG9ja2VycywgYXBwbHlQb2xpY3k',
  'gZGlzY2FyZGVkIHR3byBhbmQgbmV4dFN0YXRlIHJldGFpbmVkIG9ubHkgZWlnaHQuIFRoZSBmaW5hbCB2ZXJpZmljYXRpb24gY2FuIG5ldmVyIHNlZSB0aGUgZGlzY2FyZGVkIGZhaWx',
  '1In0seyJpZCI6InIxLTUiLCJibG9ja2luZyI6dHJ1ZSwic2V2ZXJpdHkiOiJoaWdoIiwiY2F0ZWdvcnkiOiJ3cm9uZ192ZXJkaWN0Iiwib3JpZ2luIjoidGhpc19jaGFuZ2UiLCJwYXR',
  'oIjoiLmdpdGh1Yi9jb2RleC9yZXZpZXctcG9saWN5LmpzIiwibGluZSI6MTIxLCJ0aXRsZSI6IkNvbnRyYWRpY3RvcnkgcmV2aWV3IG91dHB1dCBwdWJsaXNoZXMgYSBjbGVhbiB2ZXJ',
  'kaWN0IiwiZXhwbGFuYXRpb24iOiJyZXZpZXdTaGFwZVByb2JsZW0gYWNjZXB0cyBhbnkgc3RyaW5nIHZlcmRpY3QgYW5kIG5ldmVyIGNoZWNrcyBjb25zaXN0ZW5jeSB3aXRoIHRoZSB',
  'maW5kaW5ncy4gVGhlIHB1Ymxpc2hlciBkZXJpdmVzIGl0cyB2ZXJkaWN0IHNvbGVseSBmcm9tIHRoZSByZXN1bHRpbmcgYmxvY2tpbmcgbGlzdC4gUnVubmluZyBub2RlIC90bXAvcHI',
  'yNC1yZXZpZXcuY2pzIGFnYWluc3QgdGVuIHByaW9yIGJsb2NrZXJzIHNob3dlZCB0aGF0IGJvdGggYSBidWdzX2ZvdW5kIHZlcmRpY3Qgd2l0aCBhbiBlbXB0eSBmaW5kaW5ncyBhcnJ',
  'heSBhbmQgYW4gdW5rbm93biB2ZXJkaWN0IHB1Ymxpc2hlZCBNRVJHRS1SRUFEWSwgY2xlYXJlZCBhbGwgcHJpb3IgZmluZGluZ3MgYW5kIGNvbnN1bWVkIGEgcm91bmQuIn0seyJpZCI',
  '6InIxLTYiLCJibG9ja2luZyI6dHJ1ZSwic2V2ZXJpdHkiOiJoaWdoIiwiY2F0ZWdvcnkiOiJzY2hlZHVsZV9zZW1hbnRpY3MiLCJvcmlnaW4iOiJ0aGlzX2NoYW5nZSIsInBhdGgiOiJ',
  'pbnRlcm5hbC9zaW1zZXJ2aWNlcy9teXNxbC93aXJlLmdvIiwibGluZSI6NjAsInRpdGxlIjoiSW1wbGljaXQgTXlTUUwgY29tbWl0cyBieXBhc3MgdGhlIHBvc3QtY29tbWl0IHJlc2V',
  '0IGZhdWx0IiwiZXhwbGFuYXRpb24iOiJCRUdJTiBvbiBhbiBleGlzdGluZyB0cmFuc2FjdGlvbiwgU0VUIGF1dG9jb21taXQ9MSBhbmQgRERMIGNhbGwgY29tbWl0TG9ja2VkIHdpdGh',
  'vdXQgY29uc3VtaW5nIHRoZSBjb25maWd1cmVkIHBvc3QtY29tbWl0IHJlc2V0IG9yIGl0cyBza2lwIGNvdW50ZXIuIEkgcmFuIGdvIHRlc3QgLW92ZXJsYXkgL3RtcC9wcjI0X215c3F',
  'sLmpzb24gLi9pbnRlcm5hbC9zaW1zZXJ2aWNlcy9teXNxbCAtcnVuICdeVGVzdEF1ZGl0UmV0cnkkJy4gQSBwbGFudGVkIG5vbi1pZGVtcG90ZW50IHJldHJ5IGRvdWJsZWQgdGhlIGJ',
  'hbGFuY2UgdG8gMTEwMCBhZnRlciBleHBsaWNpdCBDT01NSVQsIHdoaWxlIHRoZSBlcXVpdmFsZW50IGF1dG9jb21taXQgdHJhbnNpdGlvbiByZXR1cm5lZCBPSyBhbmQgbGVmdCB0aGU',
  'gYmFsIn0seyJpZCI6InIxLTciLCJibG9ja2luZyI6dHJ1ZSwic2V2ZXJpdHkiOiJoaWdoIiwiY2F0ZWdvcnkiOiJvc19vcl9wcm90b2NvbF9zZW1hbnRpY3MiLCJvcmlnaW4iOiJ0aGl',
  'zX2NoYW5nZSIsInBhdGgiOiJpbnRlcm5hbC9zaW1zZXJ2aWNlcy9teXNxbC9zcWxfcmV3cml0ZS5nbyIsImxpbmUiOjQzNiwidGl0bGUiOiJRdW90ZWQgU0VUIHZhbHVlcyBjYW4gY29',
  'tbWl0IGFuIHVucmVsYXRlZCB0cmFuc2FjdGlvbiIsImV4cGxhbmF0aW9uIjoic2V0c0F1dG9jb21taXQgc3BsaXRzIHRoZSBlbnRpcmUgc3RhdGVtZW50IG9uIGNvbW1hcyB3aXRob3V',
  '0IHJlc3BlY3RpbmcgcXVvdGVkIHZhbHVlcy4gSW4gZ28gdGVzdCAtb3ZlcmxheSAvdG1wL3ByMjRfbXlzcWwuanNvbiAuL2ludGVybmFsL3NpbXNlcnZpY2VzL215c3FsIC1ydW4gJ15',
  'UZXN0QXVkaXRTUUwkJywgSSBkaXNhYmxlZCBhdXRvY29tbWl0LCBjcmVkaXRlZCBhbiBhY2NvdW50LCBleGVjdXRlZCBTRVQgQG5vdGU9J3gsYXV0b2NvbW1pdD0xLHknIGFuZCByb2x',
  'sZWQgYmFjay4gVGhlIGNyZWRpdCByZW1haW5lZCBkdXJhYmxlIGF0IDYwMCBpbnN0ZWFkIG9mIDEwMC4gVGhlIHRleHQgaW5zaWRlIHRoZSB1c2VyIHZhcmlhYmxlIHdhcyBtaXN0YWt',
  'lbiBmb3IgYSBzZXNzaW9uIHNldHRpbmcuIn0seyJpZCI6InIxLTgiLCJibG9ja2luZyI6dHJ1ZSwic2V2ZXJpdHkiOiJoaWdoIiwiY2F0ZWdvcnkiOiJvc19vcl9wcm90b2NvbF9zZW1',
  'hbnRpY3MiLCJvcmlnaW4iOiJ0aGlzX2NoYW5nZSIsInBhdGgiOiJpbnRlcm5hbC9zaW1zZXJ2aWNlcy9teXNxbC9zcWxfcmV3cml0ZS5nbyIsImxpbmUiOjQzMCwidGl0bGUiOiJFeGV',
  'jdXRhYmxlIGNvbW1lbnRzIGlnbm9yZSB0aGVpciBzZXJ2ZXItdmVyc2lvbiBndWFyZCIsImV4cGxhbmF0aW9uIjoidW53cmFwRXhlY3V0YWJsZUNvbW1lbnQgc3RyaXBzIGV2ZXJ5IG5',
  '1bWVyaWMgdmVyc2lvbiBwcmVmaXggYW5kIGV4ZWN1dGVzIHRoZSBib2R5LCBpbmNsdWRpbmcgTWFyaWFEQi1zcGVjaWZpYyBjb21tZW50cy4gVGhlIHNlcnZlciBhZHZlcnRpc2VzIE1',
  '5U1FMIDguMC4zNi4gUnVubmluZyBnbyB0ZXN0IC1vdmVybGF5IC90bXAvcHIyNF9teXNxbC5qc29uIC4vaW50ZXJuYWwvc2ltc2VydmljZXMvbXlzcWwgLXJ1biAnXlRlc3RBdWRpdCQ',
  'nIHNob3dlZCB0aGF0IC8qITk5OTk5IENPTU1JVCAqLyBjb21taXR0ZWQgYSBwZW5kaW5nIGNyZWRpdC4gQSBzdWJzZXF1ZW50IFJPTExCQUNLIGxlZnQgNjAwIGluIHRoZSBhY2NvdW5',
  '0IGluc3RlYWQgb2YgMTAwLiBUaGF0IGd1YXJkZWQgc3RhdGVtZW50IG11c3QgbiJ9LHsiaWQiOiJyMS05IiwiYmxvY2tpbmciOnRydWUsInNldmVyaXR5IjoiaGlnaCIsImNhdGVnb3J',
  '5Ijoib3Nfb3JfcHJvdG9jb2xfc2VtYW50aWNzIiwib3JpZ2luIjoidGhpc19jaGFuZ2UiLCJwYXRoIjoiaW50ZXJuYWwvc2ltc2VydmljZXMvbXlzcWwvd2lyZS5nbyIsImxpbmUiOjQ',
  'wNywidGl0bGUiOiJNYWxmb3JtZWQgRERMIGNvbW1pdHMgcGVuZGluZyB3cml0ZXMgYmVmb3JlIHN5bnRheCB2YWxpZGF0aW9uIiwiZXhwbGFuYXRpb24iOiJUaGUgZmlyc3QgdHdvIHd',
  'oaXRlc3BhY2Utc2VwYXJhdGVkIHdvcmRzIGRlY2lkZSB3aGV0aGVyIHRvIGNvbW1pdCwgYmVmb3JlIFNRTGl0ZSBwcmVwYXJlcyB0aGUgc3RhdGVtZW50LiBJbiBnbyB0ZXN0IC1vdmV',
  'ybGF5IC90bXAvcHIyNF9teXNxbC5qc29uIC4vaW50ZXJuYWwvc2ltc2VydmljZXMvbXlzcWwgLXJ1biAnXlRlc3RBdWRpdFNRTCQnLCBhbiBpbmNvbXBsZXRlIENSRUFURSBUQUJMRSB',
  'yZXR1cm5lZCBhbiBlcnJvciBidXQgY29tbWl0dGVkIGEgcGVuZGluZyBjcmVkaXQuIFJPTExCQUNLIHRoZW4gbGVmdCA2MDAgaW5zdGVhZCBvZiAxMDAuIE15U1FMIHJlamVjdHMgYSB',
  'zeW50YXggZXJyb3IgYmVmb3JlIGV4ZWN1dGluZyB0aGUgRERMJ3MgaW1wbGljaXQgY29tbWl0LiBUaGUgc2FtZSB0ZXN0In0seyJpZCI6InIxLTEwIiwiYmxvY2tpbmciOnRydWUsInN',
  'ldmVyaXR5IjoiaGlnaCIsImNhdGVnb3J5IjoidW5ib3VuZGVkX2VudW1lcmF0aW9uIiwib3JpZ2luIjoidGhpc19jaGFuZ2UiLCJwYXRoIjoiaW50ZXJuYWwvc2ltc2VydmljZXMvcG9',
  'zdGdyZXMvd2lyZS5nbyIsImxpbmUiOjI5MSwidGl0bGUiOiJTUUwgc3RhdGVtZW50IGJvdW5kYXJpZXMgYXJlIGRldGVybWluZWQgYmVmb3JlIGNvbW1lbnRzIGFyZSBwYXJzZWQiLCJ',
  'leHBsYW5hdGlvbiI6IlRoZSBzcGxpdHRlciB0cmVhdHMgcXVvdGVzIGFuZCBzZW1pY29sb25zIGluc2lkZSBjb21tZW50cyBhcyBTUUwgc3ludGF4LiBUaGUgbmV3IGNvbW1lbnQgcmV',
  'tb3ZhbCBjYW4gdGhlbiBleHBvc2UgbXVsdGlwbGUgc3RhdGVtZW50cyB0byBQcmVwYXJlLCB3aG9zZSB1bmNvbnN1bWVkIHRhaWwgaXMgZGlzY2FyZGVkLiBJIHJhbiBnbyB0ZXN0IC1',
  'vdmVybGF5IC90bXAvcHIyNF9wb3N0Z3Jlcy5qc29uIC4vaW50ZXJuYWwvc2ltc2VydmljZXMvcG9zdGdyZXMgLXJ1biAnXlRlc3RBdWRpdE5lc3RlZCQnLiBBIG5lc3RlZCBsZWFkaW5',
  'nIGNvbW1lbnQgY29udGFpbmluZyBhbiBhcG9zdHJvcGhlIGZvbGxvd2VkIGJ5IHR3byBJTlNFUlQgc3RhdGVtZW50cyByZXR1cm5lZCBzdWNjZXNzIHdpdGggb25seSB0aGUifSx7Iml',
  'kIjoicjEtMTEiLCJibG9ja2luZyI6dHJ1ZSwic2V2ZXJpdHkiOiJoaWdoIiwiY2F0ZWdvcnkiOiJ3cm9uZ192ZXJkaWN0Iiwib3JpZ2luIjoidGhpc19jaGFuZ2UiLCJwYXRoIjoiaW5',
  '0ZXJuYWwvdHJpYWdlL3Nocmluay93aHkuZ28iLCJsaW5lIjoyMTksInRpdGxlIjoiU3RhbGxlZCBjb3VudGVyZmFjdHVhbHMgYXJlIGNvdW50ZWQgYXMgcmVwcm9kdWNlZCB2aW9sYXR',
  'pb25zIiwiZXhwbGFuYXRpb24iOiJUaGUgaW5pdGlhbCBzcGluZSByZWplY3RzIFN0YWxsZWQsIGJ1dCBzdWJzZXF1ZW50IGZ1dHVyZXMgcmV0dXJuIG91dC5GYWlsZWQgb3Igci5GYWl',
  'sZWQoKSwgYm90aCBvZiB3aGljaCBpbmNsdWRlIHN0YWxscy4gSSByYW4gZ28gdGVzdCAtb3ZlcmxheSAvdG1wL3ByMjRfc2hyaW5rLmpzb24gLi9pbnRlcm5hbC90cmlhZ2Uvc2hyaW5',
  'rIC1ydW4gJ15UZXN0QXVkaXQkJyB3aXRoIGEgZ3Vlc3QgdGhhdCBleGNlZWRlZCB0aGUgc3RhbGwgbGltaXQgYWZ0ZXIgc3RhcnR1cC4gVGhlIGNsdXN0ZXIgY29uY2x1ZGVkIFN0YWx',
  'sZWQsIHlldCB0aGUgdHJpYWwgcmVwb3J0ZWQgZmFpbHVyZSBhbmQgYWxsIHRocmVlIGNoZWNrcG9pbnQgZnV0dXJlcyB3ZXJlIGNvdW50ZWQgYXMgZmFpbHVyZXMgd2l0aCBwcm9iYWJ',
  'pIn0seyJpZCI6InIxLTEyIiwiYmxvY2tpbmciOnRydWUsInNldmVyaXR5IjoiaGlnaCIsImNhdGVnb3J5IjoicmVzb3VyY2VfbGlmZWN5Y2xlIiwib3JpZ2luIjoidGhpc19jaGFuZ2U',
  'iLCJwYXRoIjoiaW50ZXJuYWwvZW5naW5lL3N1cGVydmlzb3IvY2x1c3Rlci5nbyIsImxpbmUiOjU2NCwidGl0bGUiOiJUaGUgc3RhbGwgd2F0Y2hkb2cgYWNjZXB0cyByZXNwb25zZXM',
  'gYWZ0ZXIgaXRzIGRlYWRsaW5lIiwiZXhwbGFuYXRpb24iOiJUaGUgd2FpdCBhbHdheXMgc2xlZXBzIGZvciB1cCB0byAxMG1zIGFuZCBhY2NlcHRzIGEgcGVuZGluZyByZXF1ZXN0IG9',
  'yIGV4aXQgYmVmb3JlIGNoZWNraW5nIGVsYXBzZWQgdGltZSBhZ2Fpbi4gVHdvIGZyZXNoIHJ1bnMgb2YgZ28gdGVzdCAtY291bnQ9MSAtb3ZlcmxheSAvdG1wL3ByMjRfc2hyaW5rLmp',
  'zb24gLi9pbnRlcm5hbC90cmlhZ2Uvc2hyaW5rIC1ydW4gJ15UZXN0QXVkaXRTaG9ydCQnIGNsYXNzaWZpZWQgYSBndWVzdCBhcyBjb21wbGV0ZWQgYWZ0ZXIgaXQgaGVsZCBjb250cm9',
  'sIGZvciA2bXMgdW5kZXIgYSA0bXMgbGltaXQuIEEgZGlyZWN0IFRlc3RBdWRpdCBpbiAvdG1wL3ByMjRfc3VwZXJ2aXNvci5qc29uIGFsc28gcmV0dXJuZWQgc3VjY2VzcyBhZnRlciA',
  '2bXMgdW5kZXIgYSAxbXMgIn0seyJpZCI6InIxLTEzIiwiYmxvY2tpbmciOnRydWUsInNldmVyaXR5IjoiaGlnaCIsImNhdGVnb3J5IjoicmVzb3VyY2VfbGlmZWN5Y2xlIiwib3JpZ2l',
  'uIjoidGhpc19jaGFuZ2UiLCJwYXRoIjoiaW50ZXJuYWwvc2ltbGludXgvbmV0L25ldC5nbyIsImxpbmUiOjE1ODMsInRpdGxlIjoiQ2xvc2luZyBhIGxpc3RlbmVyIGxvc2VzIHF1ZXV',
  'lZCB3ZWJob29rIGF0dGVtcHRzIGFuZCB0aGVpciByZXRyaWVzIiwiZXhwbGFuYXRpb24iOiJBIHNlcnZpY2UgY29ubmVjdGlvbiBlbnRlcnMgdGhlIGxpc3RlbmVyJ3MgYWNjZXB0IHF',
  '1ZXVlIHdpdGggYSByZWdpc3RlcmVkIHR3aW4gZW5kcG9pbnQuIExpc3RlbmVyIGNsb3NlIGFuZCBub2RlIGNyYXNoIG9ubHkgc2V0IHJlc2V0IGZpZWxkcyBvbiBwZW5kaW5nIHBlZXJ',
  'zLiBUaGV5IG5ldmVyIGNsb3NlIHRoZSBzZXJ2aWNlIGVuZHBvaW50LCBzbyB3ZWJob29rQXR0ZW1wdC5PbkNsb3NlIGNhbm5vdCBzY2hlZHVsZSBhIHJldHJ5LiBJIHJhbiBnbyB0ZXN',
  '0IC1vdmVybGF5IC90bXAvcHIyNF9odHRwLmpzb24gLi9pbnRlcm5hbC9zaW1zZXJ2aWNlcy9odHRwIC1ydW4gJ15UZXN0QXVkaXQkJyB3aXRoIHRocmVlIHJldHJpZXMgYW5kIHRoZSB',
  'zdXBwb3J0ZWQgemVybyB0aW1lb3V0LiBDbG9zaW5nIG9yIn0seyJpZCI6InIxLTE0IiwiYmxvY2tpbmciOnRydWUsInNldmVyaXR5IjoiaGlnaCIsImNhdGVnb3J5IjoicmVzb3VyY2V',
  'fbGlmZWN5Y2xlIiwib3JpZ2luIjoidGhpc19jaGFuZ2UiLCJwYXRoIjoiaW50ZXJuYWwvc2ltbGludXgvbmV0L25ldC5nbyIsImxpbmUiOjE2NDEsInRpdGxlIjoiQ29tcGxldGVkIHN',
  'lcnZpY2UgY2FsbHMgbGVhdmUgbGl2ZSB0aW1lb3V0IGV2ZW50cyB0aGF0IG1hc2sgZGVhZGxvY2tzIiwiZXhwbGFuYXRpb24iOiJ3aXJlQ2FsbFRpbWVvdXQgcmVtYWlucyBpbiB0aGU',
  'gZXZlbnQgaGVhcCBhZnRlciBhIGNhbGwgaXMgYW5zd2VyZWQgb3IgcmVmdXNlZC4gTmV4dEV2ZW50VGltZU5zIHRoZXJlZm9yZSBwcmV2ZW50cyBjbHVzdGVyIHF1aWVzY2VuY2UgZXZ',
  'lbiB0aG91Z2ggdGhlIGV2ZW50dWFsIHRpbWVvdXQgZG9lcyBub3RoaW5nLiBUaGUgbmV0d29yayBUZXN0QXVkaXQgaW4gL3RtcC9wcjI0X25ldC5qc29uIHNob3dlZCBhIGZ1dHVyZSB',
  'kZWFkbGluZSB3aXRoIHplcm8gcmVtYWluaW5nIGVuZHBvaW50cy4gSW4gZ28gdGVzdCAtb3ZlcmxheSAvdG1wL3ByMjRfc2hyaW5rLmpzb24gLi9pbnRlcm5hbC90cmlhZ2Uvc2hyaW5',
  'rIC1ydW4gJ15UZXN0QXVkaXREZWFkbGluZSQnLCBhbiBpbW1lZGlhdGVseSByZWZ1c2VkIHdlIn0seyJpZCI6InIxLTE1IiwiYmxvY2tpbmciOnRydWUsInNldmVyaXR5IjoiaGlnaCI',
  'sImNhdGVnb3J5IjoicmVzb3VyY2VfbGlmZWN5Y2xlIiwib3JpZ2luIjoidGhpc19jaGFuZ2UiLCJwYXRoIjoiaW50ZXJuYWwvc2ltc2VydmljZXMvcmVkaXMvc2VydmVyLmdvIiwibGl',
  'uZSI6NTk3LCJ0aXRsZSI6IlJlZGlzIGdsb2IgbWF0Y2hpbmcgY2FuIGhhbmcgdGhlIHNpbXVsYXRvciBvbiBvbmUga2V5IiwiZXhwbGFuYXRpb24iOiJFYWNoIHdpbGRjYXJkIHJlY3V',
  'yc2l2ZWx5IHJldHJpZXMgZXZlcnkgcmVtYWluaW5nIHN1ZmZpeCwgcmV2aXNpdGluZyB0aGUgc2FtZSBwYXR0ZXJuIGFuZCBrZXkgcG9zaXRpb25zIGV4cG9uZW50aWFsbHkuIEkgcmF',
  'uIGdvIHRlc3QgLW92ZXJsYXkgL3RtcC9wcjI0X3JlZGlzLmpzb24gLi9pbnRlcm5hbC9zaW1zZXJ2aWNlcy9yZWRpcyAtcnVuICdeVGVzdEF1ZGl0JCcgLXRpbWVvdXQ9MnMuIEEgS0V',
  'ZUyBxdWVyeSBhZ2FpbnN0IG9uZSA0Mi1ieXRlIGtleSB0aW1lZCBvdXQgd2l0aCB0aGUgc3RhY2sgcmVwZWF0ZWRseSBpbnNpZGUgcmVkaXNHbG9iTWF0Y2guIFRoZSBzZXJ2aWNlIGV',
  '4ZWN1dGVzIHRoaXMgc3luY2hyb25vdXNseSB3aGlsZSBob2xkaW5nIGl0cyBtdXRleCwgc28gdGhlIGd1ZXN0IHdhIn0seyJpZCI6InIxLTE2IiwiYmxvY2tpbmciOmZhbHNlLCJzZXZ',
  'lcml0eSI6Im1lZGl1bSIsImNhdGVnb3J5Ijoib3Nfb3JfcHJvdG9jb2xfc2VtYW50aWNzIiwib3JpZ2luIjoidGhpc19jaGFuZ2UiLCJwYXRoIjoiaW50ZXJuYWwvc2ltc2VydmljZXM',
  'vcG9zdGdyZXMvd2lyZS5nbyIsImxpbmUiOjU4MCwidGl0bGUiOiJBIGNvbW1lbnQgYWRqYWNlbnQgdG8gQkVHSU4gY2F1c2VzIGEgbmVzdGVkIHRyYW5zYWN0aW9uIGVycm9yIiwiZXh',
  'wbGFuYXRpb24iOiJ2ZXJiT2YgcmVjb2duaXplcyBvbmx5IHdoaXRlc3BhY2UgYXMgYSBrZXl3b3JkIGRlbGltaXRlci4gQkVHSU4vKnRyYWNlKi8gdGhlcmVmb3JlIGZhbGxzIHRocm9',
  '1Z2ggdG8gb3JkaW5hcnkgZXhlY3V0aW9uLCB3aGVyZSB0aGUgbmV3IGltcGxpY2l0IHRyYW5zYWN0aW9uIGlzIG9wZW5lZCBiZWZvcmUgZXhlY3V0aW5nIHRoZSBndWVzdCdzIEJFR0l',
  'OLiBSdW5uaW5nIGdvIHRlc3QgLW92ZXJsYXkgL3RtcC9wcjI0X3Bvc3RncmVzLmpzb24gLi9pbnRlcm5hbC9zaW1zZXJ2aWNlcy9wb3N0Z3JlcyAtcnVuICdeVGVzdEF1ZGl0JCcgcHJ',
  'vZHVjZWQgJ2Nhbm5vdCBzdGFydCBhIHRyYW5zYWN0aW9uIHdpdGhpbiBhIHRyYW5zYWN0aW9uJyBhbmQgbGVmdCB0aGUgc2Vzc2lvbiBpZGxlLiBBIGZvbGxvd2luZyBJIn0seyJpZCI',
  '6InIxLTE3IiwiYmxvY2tpbmciOmZhbHNlLCJzZXZlcml0eSI6Im1lZGl1bSIsImNhdGVnb3J5Ijoic2NoZWR1bGVfc2VtYW50aWNzIiwib3JpZ2luIjoidGhpc19jaGFuZ2UiLCJwYXR',
  'oIjoiaW50ZXJuYWwvZW5naW5lL2V4cGxvcmVyL2V4cGxvcmVyLmdvIiwibGluZSI6MjY3LCJ0aXRsZSI6IlNlbGYtZGlyZWN0ZWQgbGluayBsYXRlbmN5IGZhdWx0cyBhcmUgc2lsZW5',
  '0bHkgY2hhbmdlZCBvciBpZ25vcmVkIiwiZXhwbGFuYXRpb24iOiJDaGVja0ZhdWx0QWN0aW9uIGFjY2VwdHMgaWRlbnRpY2FsIHNvdXJjZSBhbmQgcGVlciBub2Rlcy4gSW5qZWN0aW9',
  'uIHN1YnN0aXR1dGVzIGEgZGlmZmVyZW50IHBlZXIgb24gbXVsdGktbm9kZSBjbHVzdGVycyBhbmQgZG9lcyBub3RoaW5nIG9uIGEgc2luZ2xlLW5vZGUgY2x1c3Rlciwgd2hpbGUgdGh',
  'lIG9yaWdpbmFsIGFjdGlvbiBpcyByZWNvcmRlZCBhcyBhcHBsaWVkLiBJIHJhbiBnbyB0ZXN0IC1vdmVybGF5IC90bXAvcHIyNF9leHBsb3Jlci5qc29uIC4vaW50ZXJuYWwvZW5naW5',
  'lL2V4cGxvcmVyIC1ydW4gJ15UZXN0QXVkaXQkJy4gQSByZXF1ZXN0ZWQgMC10by0wIGxhdGVuY3kgcHJvZHVjZWQgYW4gZW1wdHkgbGluayBtYXAgd2l0aCBvbmUgbm9kZSBhbmQgYSA',
  'wLXRvLTEgZW50cnkgd2l0aCB0In0seyJpZCI6InIxLTE4IiwiYmxvY2tpbmciOmZhbHNlLCJzZXZlcml0eSI6Im1lZGl1bSIsImNhdGVnb3J5IjoicnVuX3NldHRpbmdzX2xvc3QiLCJ',
  'vcmlnaW4iOiJ0aGlzX2NoYW5nZSIsInBhdGgiOiJpbnRlcm5hbC9wbGF0Zm9ybS9jbG91ZC9zdG9yZS5nbyIsImxpbmUiOjUyLCJ0aXRsZSI6IlJlbG9hZGluZyBhbiBvbGRlciBwZW5',
  'kaW5nIGNhbXBhaWduIGxvc2VzIGl0cyBleHBsaWNpdCBlbXB0eSB0ZXN0IGZpbHRlciIsImV4cGxhbmF0aW9uIjoiVGhlIG9sZCBmb3JtYXQgcmVwcmVzZW50ZWQgY2xlYXJpbmcgYSB',
  'tYW5pZmVzdCBmaWx0ZXIgd2l0aCBydW5fc2V0PXRydWUgYW5kIGFuIG9taXR0ZWQgcnVuX3JlZ2V4LiBUaGUgbmV3IHBvaW50ZXIgcmVwcmVzZW50YXRpb24gc2lsZW50bHkgaW50ZXJ',
  'wcmV0cyB0aGF0IHN0b3JlZCBpbnB1dCBhcyBhbiBpbmhlcml0ZWQgZmlsdGVyLiBJIHJhbiBnbyB0ZXN0IC1vdmVybGF5IC90bXAvcHIyNF9jbG91ZC5qc29uIC4vaW50ZXJuYWwvcGx',
  'hdGZvcm0vY2xvdWQgLXJ1biAnXlRlc3RBdWRpdCQnIHRocm91Z2ggT3BlblN0b3JlLCBMZWFzZU5leHRTaGFyZCBhbmQgc2hhcmRQbGFuLiBUaGUgcGVuZGluZyBzaGFyZCB1bmV4cGV',
  'jdGVkbHkgcmFuIHdpdGggXkEkIGluc3RlYWQgb2YgdGhlIHJlcXVlc3RlZCBlbSJ9LHsiaWQiOiJyMS0xOSIsImJsb2NraW5nIjpmYWxzZSwic2V2ZXJpdHkiOiJtZWRpdW0iLCJjYXR',
  'lZ29yeSI6Im9zX29yX3Byb3RvY29sX3NlbWFudGljcyIsIm9yaWdpbiI6InRoaXNfY2hhbmdlIiwicGF0aCI6ImludGVybmFsL3NpbXNlcnZpY2VzL3JlZGlzL3NlcnZlci5nbyIsImx',
  'pbmUiOjQyMywidGl0bGUiOiJSZWRpcyBzdWJjb21tYW5kIGFyaXR5IGVycm9ycyBjb25zdW1lIHRoZSBCVVNZIGZhdWx0IiwiZXhwbGFuYXRpb24iOiJUaGUgcHJlZmxpZ2h0IGNoZWN',
  'rcyBvbmx5IHRoZSBwYXJlbnQgU0NSSVBUIG9yIENMSUVOVCBjb21tYW5kJ3MgbWluaW11bSBhcml0eS4gUnVubmluZyBnbyB0ZXN0IC1vdmVybGF5IC90bXAvcHIyNF9yZWRpcy5qc29',
  'uIC4vaW50ZXJuYWwvc2ltc2VydmljZXMvcmVkaXMgLXJ1biAnXlRlc3RBdWRpdFJlZnVzYWwkJyB3aXRoIG9uZSBCdXN5UmVmdXNhbCBzaG93ZWQgdGhhdCBTQ1JJUFQgTE9BRCB3aXR',
  'ob3V0IGl0cyByZXF1aXJlZCBzY3JpcHQgY29uc3VtZWQgdGhlIHJlZnVzYWwsIGFsbG93aW5nIHRoZSBmb2xsb3dpbmcgU0VUIHRvIHN1Y2NlZWQuIFRoZSBkb2N1bWVudGVkIGJlaGF',
  '2aW9yIHJlcXVpcmVzIHRoZSBhcml0eSBlcnJvciB0byB0YWtlIHByZWNlZGVuY2UuIFRoZSBzYW1lIHZhbGlkYXRpIn0seyJpZCI6InIxLTIwIiwiYmxvY2tpbmciOmZhbHNlLCJzZXZ',
  'lcml0eSI6Im1lZGl1bSIsImNhdGVnb3J5Ijoib3Nfb3JfcHJvdG9jb2xfc2VtYW50aWNzIiwib3JpZ2luIjoidGhpc19jaGFuZ2UiLCJwYXRoIjoiaW50ZXJuYWwvc2ltc2VydmljZXM',
  'vbXlzcWwvd2lyZS5nbyIsImxpbmUiOjQxNiwidGl0bGUiOiJNeVNRTCByZXNwb25zZSBmbGFncyBkZXNjcmliZSBhIHRyYW5zYWN0aW9uIGFscmVhZHkgY2xvc2VkIGJ5IHRoZSBzZXJ',
  '2ZXIiLCJleHBsYW5hdGlvbiI6InJ1blN0YXRlbWVudExvY2tlZCBlbmNvZGVzIHN0YXR1cyBmbGFncyBiZWZvcmUgZXhlY3V0ZVNRTGl0ZVF1ZXJ5TG9ja2VkIGNvbW1pdHMgYW4gaW1',
  'wbGljaXQgdHJhbnNhY3Rpb24gdGhhdCB0b3VjaGVkIG5vIHRhYmxlLiBSdW5uaW5nIGdvIHRlc3QgLW92ZXJsYXkgL3RtcC9wcjI0X215c3FsLmpzb24gLi9pbnRlcm5hbC9zaW1zZXJ',
  '2aWNlcy9teXNxbCAtcnVuICdeVGVzdEF1ZGl0JCcgYWZ0ZXIgU0VUIGF1dG9jb21taXQ9MCBhbmQgU0VMRUNUIDEgcHJvZHVjZWQgYSBmaW5hbCBFT0YgcGFja2V0IHdpdGggSU5fVFJ',
  'BTlMgc2V0LCB3aGlsZSBzdGF0dXNGbGFnc0xvY2tlZCBpbW1lZGlhdGVseSByZXR1cm5lZCB6ZXJvLiBBIGNsaWVudCB0cmFja2luZyB0cmFuc2FjdGlvbiBzdGF0ZSBmcm9tIHRoZSA',
  'ifSx7ImlkIjoicjEtMjEiLCJibG9ja2luZyI6ZmFsc2UsInNldmVyaXR5IjoibWVkaXVtIiwiY2F0ZWdvcnkiOiJvc19vcl9wcm90b2NvbF9zZW1hbnRpY3MiLCJvcmlnaW4iOiJ0aGl',
  'zX2NoYW5nZSIsInBhdGgiOiJpbnRlcm5hbC9zaW1zZXJ2aWNlcy9odHRwL3dlYmhvb2tzLmdvIiwibGluZSI6MTkwLCJ0aXRsZSI6IkFuIGluZm9ybWF0aW9uYWwgSFRUUCByZXNwb25',
  'zZSBpbmNvcnJlY3RseSB0cmlnZ2VycyB3ZWJob29rIHJlZGVsaXZlcnkiLCJleHBsYW5hdGlvbiI6Ik9uRGF0YSB0cmVhdHMgdGhlIGZpcnN0IGNvbXBsZXRlIHJlc3BvbnNlIGhlYWR',
  'lciBhcyBmaW5hbC4gSW4gZ28gdGVzdCAtb3ZlcmxheSAvdG1wL3ByMjRfaHR0cC5qc29uIC4vaW50ZXJuYWwvc2ltc2VydmljZXMvaHR0cCAtcnVuICdeVGVzdEF1ZGl0SW50ZXJpbSQ',
  'nLCBhIGd1ZXN0IHdyb3RlIGEgMTAzIEVhcmx5IEhpbnRzIHJlc3BvbnNlIGZvbGxvd2VkIGJ5IGEgY29tcGxldGUgMjAwIE9LIGluIHRoZSBzYW1lIHdyaXRlLiBUaGUgcHJvdmlkZXI',
  'gc2NoZWR1bGVkIGFub3RoZXIgZGVsaXZlcnkgYXQgMTEwbXMgZGVzcGl0ZSB0aGUgc3VjY2Vzc2Z1bCBmaW5hbCBhY2tub3dsZWRnZW1lbnQuIn0seyJpZCI6InIxLTIyIiwiYmxvY2t',
  'pbmciOmZhbHNlLCJzZXZlcml0eSI6Im1lZGl1bSIsImNhdGVnb3J5IjoicnVuX3NldHRpbmdzX2xvc3QiLCJvcmlnaW4iOiJ0aGlzX2NoYW5nZSIsInBhdGgiOiJpbnRlcm5hbC9wbGF',
  '0Zm9ybS9jbHVzdGVyZmlsZS9ydW5uZXIuZ28iLCJsaW5lIjoxNjgsInRpdGxlIjoiV2ViaG9vayBjb25maWd1cmF0aW9uIGFjY2VwdHMgZGVzdGluYXRpb25zIHRoYXQgY2Fubm90IGJ',
  'lIGd1ZXN0IGxpc3RlbmVycyIsImV4cGxhbmF0aW9uIjoicmVzb2x2ZSBhY2NlcHRzIGFueSBJUHY0IHJlY29yZCBmcm9tIHRoZSBuZXR3b3JrIEROUyB0YWJsZSwgaW5jbHVkaW5nIGx',
  'vY2FsaG9zdCBhbmQgc2ltdWxhdGVkIHNlcnZpY2UgYWxpYXNlcy4gcGxhY2VDYWxsTG9ja2VkIHN1YnNlcXVlbnRseSByZWplY3RzIGxvb3BiYWNrIGFuZCBhZGRyZXNzZXMgb3V0c2l',
  'kZSB0aGUgZ3Vlc3Qgbm9kZSByYW5nZS4gSSByYW4gZ28gdGVzdCAtb3ZlcmxheSAvdG1wL3ByMjRfY2x1c3RlcmZpbGUuanNvbiAuL2ludGVybmFsL3BsYXRmb3JtL2NsdXN0ZXJmaWx',
  'lIC1ydW4gJ15UZXN0QXVkaXQkJy4gQm90aCBsb2NhbGhvc3QgYW5kIGh0dHAuc2ltIHdlcmUgYWNjZXB0ZWQgYXMgd2ViaG9vayBkZXN0aW5hdGlvbnMgZXZlbiB0aG91Z2ggbmVpdGh',
  'lciBjYW4gcmVjZWl2ZSJ9LHsiaWQiOiJyMS0yMyIsImJsb2NraW5nIjpmYWxzZSwic2V2ZXJpdHkiOiJtZWRpdW0iLCJjYXRlZ29yeSI6InJ1bl9zZXR0aW5nc19sb3N0Iiwib3JpZ2l',
  'uIjoidGhpc19jaGFuZ2UiLCJwYXRoIjoiY21kL2dvLWRzdC9jbWRfdGVzdF9leHBsb3JlLmdvIiwibGluZSI6NDc0LCJ0aXRsZSI6IlByaW50ZWQgY2F1c2FsLWFuYWx5c2lzIGNvbW1',
  'hbmRzIGxvc2UgdGhlIHN0YWxsLXRpbWVvdXQgb3ZlcnJpZGUiLCJleHBsYW5hdGlvbiI6IlRoZSByZXBsYXkgY29tbWFuZCBjYXJyaWVzIHRoZSBuZXcgc3RhbGwgdGltZW91dCwgYnV',
  '0IHRoZSBwYWNrYWdlIHdoeSBjb21tYW5kIG9taXRzIGl0IGFuZCB0aGUgbWFuaWZlc3QgcGF0aCBleHBsaWNpdGx5IGNsZWFycyBpdC4gUnVubmluZyBnbyB0ZXN0IC1vdmVybGF5IC9',
  '0bXAvcHIyNF9nby1kc3QuanNvbiAuL2NtZC9nby1kc3QgLXJ1biAnXlRlc3RBdWRpdCQnIHByb2R1Y2VkIGEgcmVwbGF5IGNvbW1hbmQgd2l0aCAtc3RhbGwtdGltZW91dCAyMG1zIGF',
  'uZCBhIHdoeSBjb21tYW5kIHRoYXQgcmVzb2x2ZXMgdG8gdGhlIDMwcyBkZWZhdWx0LiBUaGUgcHJpbnRlZCBhbmFseXNpcyBjYW4gdGhlcmVmb3JlIG9ic2VydmUgYSBkaWZmZXJlbnQ',
  'gb3V0Y29tZSBmcm9tIHRoZSByZXBvcnRlZCBydW4uIn1dfQ== -->',
].join('');

test('state the earlier scripts stored still plans and publishes rounds two and three', async () => {
  const reviewed = 'e992f999587cef210979947bc9b9899cbf6e9b54';
  const stored = policy.decodeState(ROUND_ONE_STATE);
  assert.deepEqual(stored.rounds, [{ round: 1, sha: reviewed, mode: 'full', blocking: 15, backlog: 8 }]);
  assert.deepEqual(stored.last_findings.map((f) => f.blocking), [...Array(15).fill(true), ...Array(8).fill(false)]);

  const gh = fakeGitHub({ comments: [{ id: 1, user: BOT, body: `${policy.MARKER}\n### OpenAI Bug Audit\n\n${ROUND_ONE_STATE}\n` }], files: [] });
  const plan = async (head) => {
    const core = fakeCore();
    const env = planEnv(head);
    await withEnv(env, () => planReview({ github: gh.github, context, core, exec: gitExec(0) }));
    return { outputs: core.outputs, context: JSON.parse(fs.readFileSync(path.join(env.GITHUB_WORKSPACE, '.codex-review', 'context.json'), 'utf8')) };
  };
  const publish = async (outputs, head, review) => {
    const core = fakeCore();
    const out = await withEnv(wiredEnv(outputs, head, review), () => publishReview({ github: gh.github, context, core }));
    return { out, core, state: policy.decodeState(gh.comments[0].body) };
  };

  // Round two reads the commits pushed since round one, with room for each of
  // the fifteen open findings and for what a small push can add.
  const head2 = 'b'.repeat(40);
  const two = await plan(head2);
  assert.deepEqual(two.outputs, { should_run: 'true', round: '2', last_sha: reviewed, mode: 'delta', reason: '', max_findings: '23' });
  assert.deepEqual([two.context.mode, two.context.last_reviewed_sha, two.context.prior_findings], ['delta', reviewed, stored.last_findings]);
  // The reviewer finds twelve of the fifteen still there, one regression, and a
  // defect it missed in round one, which does not block.
  const stillOpen = stored.last_findings.slice(3, 15);
  const second = await publish(two.outputs, head2, { verdict: 'bugs_found', summary: 'Twelve remain.', findings: [
    finding({ title: 'missed in round one' }),
    finding({ title: 'the fix broke something', origin: 'fix_regression' }),
    ...stillOpen.map((f) => finding({ prior_id: f.id, title: f.title, path: f.path, line: f.line })),
  ] });
  assert.deepEqual(second.out.blocking.map((f) => f.prior_id), [...stillOpen.map((f) => f.id), '']);
  assert.match(second.core.failed, /13 blocking finding\(s\) at bbbbbbb \(round 2\)/);
  assert.match(gh.comments[0].body, /\*\*13 blocking\*\* · 1 backlog · round 2 of 3/);
  assert.match(gh.comments[0].body, /\*\*One round is left\.\*\*/);

  // Round three re-checks those thirteen and nothing else, and ends the review.
  const head3 = 'c'.repeat(40);
  const three = await plan(head3);
  assert.deepEqual(three.outputs, { should_run: 'true', round: '3', last_sha: head2, mode: 'verify', reason: '', max_findings: '13' });
  assert.deepEqual(three.context.prior_findings, second.state.last_findings.slice(0, 13));
  const third = await publish(three.outputs, head3, { verdict: 'clean', summary: 'All fixed.', findings: [] });
  assert.equal(third.core.failed, '');
  assert.match(gh.comments[0].body, /MERGE-READY \(0 blocking\)\*\* · 0 backlog · round 3 of 3/);
  assert.match(gh.comments[0].body, /\*\*The review is finished\.\*\*/);
  assert.deepEqual(third.state.rounds, [
    stored.rounds[0],
    { round: 2, sha: head2, mode: 'delta', blocking: 13, backlog: 1 },
    { round: 3, sha: head3, mode: 'verify', blocking: 0, backlog: 0 },
  ]);
  assert.equal(gh.calls.created.length, 0, 'every round is written into the comment round one made');
});
