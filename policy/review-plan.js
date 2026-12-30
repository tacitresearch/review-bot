'use strict';

// Audit-job step: read the review state from the sticky comment, decide whether
// this push gets a review, and write the reviewer's context file.

const fs = require('fs');
const path = require('path');
const policy = require('./review-policy.js');

function intEnv(name, fallback) {
  const value = Number.parseInt(process.env[name] || '', 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

module.exports = async function planReview({ github, context, core, exec }) {
  const { owner, repo } = context.repo;
  const number = context.payload.pull_request.number;
  const headSha = process.env.HEAD_SHA;
  const baseSha = process.env.BASE_SHA;
  const maxRounds = intEnv('REVIEW_MAX_ROUNDS', 3);
  const git = (...args) => exec.getExecOutput('git', args, { silent: true, ignoreReturnCode: true });

  const comments = await github.paginate(github.rest.issues.listComments, {
    owner, repo, issue_number: number, per_page: 100,
  });
  const sticky = policy.findSticky(comments);
  const state = policy.decodeState(sticky ? sticky.body : '');

  const lastSha = state.rounds.length > 0 ? state.rounds[state.rounds.length - 1].sha : '';
  let lastShaReachable = false;
  if (lastSha && lastSha !== headSha) {
    const ancestor = await git('merge-base', '--is-ancestor', lastSha, headSha);
    const merges = await git('rev-list', '--merges', '--count', `${lastSha}..${headSha}`);
    lastShaReachable = policy.deltaIsOwnWork({
      lastIsAncestor: ancestor.exitCode === 0,
      mergesSince: merges.exitCode === 0 ? Number.parseInt(merges.stdout, 10) : NaN,
    });
  }

  const plan = policy.planRound({ state, headSha, maxRounds, lastShaReachable });
  const open = policy.unresolvedBlocking(state);

  // The files the round reads, and from them how long its list of findings may be.
  let files = [];
  let prodLines = 0;
  let maxFindings = 0;
  if (plan.run) {
    const numstat = await git('diff', '--numstat', `${plan.sinceLast ? plan.lastSha : baseSha}...${headSha}`);
    files = numstat.exitCode === 0 ? policy.scopeFiles(numstat.stdout) : [];
    prodLines = files.reduce((total, f) => total + (f.production ? f.added : 0), 0);
    maxFindings = policy.findingBudget({ mode: plan.mode, prodLines, openBlocking: open });

    const dir = path.join(process.env.GITHUB_WORKSPACE || process.cwd(), '.codex-review');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'context.json'), JSON.stringify({
      round: plan.round,
      max_rounds: maxRounds,
      mode: plan.mode,
      max_findings: maxFindings,
      base_sha: baseSha,
      head_sha: headSha,
      last_reviewed_sha: plan.sinceLast ? plan.lastSha : '',
      files,
      prior_findings: policy.priorFindings(state, plan.mode),
    }, null, 2));
  }

  core.setOutput('should_run', String(plan.run));
  // The publish job publishes only while the stored state still stands where this
  // plan found it: one round short of `round`, last reviewed at `last_sha`.
  core.setOutput('round', String(plan.round));
  core.setOutput('last_sha', plan.lastSha);
  core.setOutput('mode', plan.mode);
  core.setOutput('reason', plan.reason);
  core.setOutput('max_findings', String(maxFindings));

  const notes = {
    already_reviewed: `Commit \`${headSha.slice(0, 7)}\` was already reviewed.`,
    budget_spent: `The review is finished: all ${maxRounds} rounds are spent and the last verdict stands.`,
    nothing_to_verify: 'The review is finished: the last round only re-checks open blocking findings, and none are open.',
  };
  await core.summary
    .addRaw(plan.run
      ? `Review round ${plan.round} of ${maxRounds} (\`${plan.mode}\`): ${files.length} file(s), ${prodLines} added production lines, at most ${maxFindings} finding(s).`
      : notes[plan.reason] || 'Review skipped.')
    .write();

  // No review runs for this push, so no verdict replaces the last one. While that
  // one has blocking findings the check must stay red.
  if (!plan.run && open > 0) {
    core.setFailed(`${open} blocking finding(s) from the last reviewed commit are still open. ${notes[plan.reason] || ''}`);
  }
  return plan;
};
