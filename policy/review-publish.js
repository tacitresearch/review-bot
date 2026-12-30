'use strict';

// Publish-job step: apply the blocking policy to the reviewer's findings, update
// the sticky comment and its state, post inline comments for blocking findings,
// and fail the job while blocking findings remain.

const policy = require('./review-policy.js');

function intEnv(name, fallback) {
  const value = Number.parseInt(process.env[name] || '', 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

module.exports = async function publishReview({ github, context, core }) {
  const { owner, repo } = context.repo;
  const number = context.payload.pull_request.number;
  const headSha = process.env.HEAD_SHA;
  const shortSha = headSha.slice(0, 7);
  const model = process.env.CODEX_MODEL || 'gpt-6.3-astra';
  const effort = process.env.CODEX_EFFORT || 'xhigh';
  const maxRounds = intEnv('REVIEW_MAX_ROUNDS', 3);
  const mode = process.env.REVIEW_MODE || 'full';

  const comments = await github.paginate(github.rest.issues.listComments, {
    owner, repo, issue_number: number, per_page: 100,
  });
  const sticky = policy.findSticky(comments);
  const state = policy.decodeState(sticky ? sticky.body : '');
  const upsert = async (body) => {
    if (sticky) {
      await github.rest.issues.updateComment({ owner, repo, comment_id: sticky.id, body });
    } else {
      await github.rest.issues.createComment({ owner, repo, issue_number: number, body });
    }
  };

  // A re-run of this job for a commit whose round is already published changes
  // nothing. It reports the verdict that round reached.
  const published = policy.publishedRound(state, headSha);
  if (published) {
    const open = policy.unresolvedBlocking(state);
    if (open > 0) core.setFailed(`${open} blocking finding(s) at ${shortSha} (round ${published.round}).`);
    return { round: published.round, alreadyPublished: true };
  }

  // The review is published as the round the audit job planned, and only on the
  // state that plan was made on. A job from before a later round changes nothing.
  const round = intEnv('REVIEW_ROUND', 0);
  const stale = policy.publicationProblem({ state, round, lastSha: process.env.REVIEW_LAST_SHA || '', maxRounds });
  if (stale) {
    core.setFailed(`The review of ${shortSha} is not published: ${stale}. The sticky comment is unchanged.`);
    return { published: false };
  }

  // An unreadable review, or one of the wrong shape, must not consume a round, clear
  // earlier findings or read as a clean verdict. The job fails so it can be re-run.
  let parsed;
  let problem = '';
  try {
    parsed = JSON.parse(process.env.CODEX_REVIEW_JSON);
    problem = policy.reviewShapeProblem(parsed);
  } catch (err) {
    problem = `it is not JSON (${err.message})`;
  }
  if (problem) {
    core.setFailed(`The reviewer returned no usable review: ${problem}. No round was spent. Re-run the job.`);
    return { parsed: false };
  }

  // The plan step set the budget from the size of the change and the blocking
  // findings still open. Without it the smallest budget applies.
  const maxFindings = intEnv('REVIEW_MAX_FINDINGS', policy.findingBudget({ mode, prodLines: 0, openBlocking: policy.unresolvedBlocking(state) }));
  const { blocking, backlog, dropped } = policy.applyPolicy({
    findings: parsed.findings, round, mode, prior: state.last_findings, maxFindings,
  });

  // Inline comments are valid only on RIGHT-side lines inside a diff hunk.
  const prFiles = await github.paginate(github.rest.pulls.listFiles, {
    owner, repo, pull_number: number, per_page: 100,
  });
  const validLinesByFile = new Map(prFiles.filter((f) => f.patch).map((f) => [f.filename, policy.validLinesFromPatch(f.patch)]));
  const inlineComments = [];
  const inlineIds = new Set();
  for (const item of blocking) {
    const valid = validLinesByFile.get(item.path);
    if (valid && Number.isInteger(item.line) && valid.has(item.line)) {
      inlineComments.push({ path: item.path, line: item.line, side: 'RIGHT', body: policy.inlineBody(item) });
      inlineIds.add(item.id);
    }
  }

  // Inline comments go first. If they cannot be posted, or an earlier run that
  // stopped before recording the round already posted them, the sticky comment
  // carries the details instead, so a blocking finding is never recorded as a
  // title alone.
  if (inlineComments.length > 0) {
    const shaMarker = `<!-- go-dst-openai-inline:${headSha}:r${round} -->`;
    const reviews = await github.paginate(github.rest.pulls.listReviews, {
      owner, repo, pull_number: number, per_page: 100,
    });
    if (reviews.some((r) => r.body && r.body.includes(shaMarker))) {
      inlineIds.clear();
    } else {
      try {
        await github.rest.pulls.createReview({
          owner, repo, pull_number: number, commit_id: headSha, event: 'COMMENT',
          body: `${shaMarker}\n${inlineComments.length} blocking finding(s) at \`${shortSha}\` (round ${round}, \`${model}\`, \`effort=${effort}\`).`,
          comments: inlineComments,
        });
      } catch (err) {
        core.warning(`Could not post inline comments, listing the findings in the sticky comment instead: ${err}`);
        inlineIds.clear();
      }
    }
  }

  const next = policy.nextState(state, { round, sha: headSha, mode, blocking, backlog });
  const repeated = state.rounds.length > 0 ? policy.repeatedCategories(state.last_findings, [...blocking, ...backlog]) : [];
  await upsert(policy.renderSticky({
    state: next, round, maxRounds, sha: headSha, model, effort, mode,
    summary: parsed.summary, blocking, backlog, dropped, repeated, inlineIds,
  }));

  if (blocking.length > 0) {
    core.setFailed(`${blocking.length} blocking finding(s) at ${shortSha} (round ${round}).`);
  }
  return { round, blocking, backlog, dropped, repeated, state: next };
};
