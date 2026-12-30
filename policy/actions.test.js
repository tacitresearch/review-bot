'use strict';

// What the reviewer, the two actions and the scripts say to each other. A name that differs
// between two of them would only fail on GitHub.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const read = (name) => fs.readFileSync(path.join(__dirname, name), 'utf8');
const schema = JSON.parse(read('review-schema.json'));
const contract = read('review-contract.md');

// OpenAI's strict structured outputs refuse an object that takes other properties or has optional ones.
function strictProblem(node, at = '$') {
  if (node.type === 'object') {
    if (node.additionalProperties !== false) return `${at} takes other properties`;
    for (const [name, sub] of Object.entries(node.properties || {})) {
      if (!(node.required || []).includes(name)) return `${at}.${name} is optional`;
      const problem = strictProblem(sub, `${at}.${name}`);
      if (problem) return problem;
    }
  }
  return node.items ? strictProblem(node.items, `${at}[]`) : '';
}

test('the schema is strict', () => {
  assert.equal(strictProblem(schema), '');
  assert.match(strictProblem({ type: 'object', properties: {} }), /other properties/);
  assert.match(strictProblem({ type: 'object', additionalProperties: false, required: [], properties: { a: { type: 'string' } } }), /optional/);
});

test('the contract defines every category and every mode', () => {
  for (const category of schema.properties.findings.items.properties.category.enum) {
    assert.ok(contract.includes(`| \`${category}\` |`), category);
  }
  for (const word of ['`full`', '`delta`', '`full_with_history`', '`verify`', '`max_findings`', 'prior_id', '## Blocking']) {
    assert.ok(contract.includes(word), word);
  }
});

test('the publisher gets what the audit plans', () => {
  const audit = read('../audit/action.yml');
  const publish = read('../publish/action.yml');
  const plan = read('review-plan.js');
  const own = ['model', 'effort', 'max_rounds', 'review'];
  const used = [...publish.matchAll(/fromJSON\(inputs\.review\)\.(\w+)/g)].map((m) => m[1]);
  assert.deepEqual(used.filter((name) => !own.includes(name)).sort(), ['last_sha', 'max_findings', 'mode', 'round']);
  for (const name of used) {
    assert.ok(own.includes(name) ? audit.includes(name) : plan.includes(`core.setOutput('${name}'`), name);
  }
  const script = read('review-publish.js');
  for (const [, name] of publish.matchAll(/^ {8}([A-Z_]+): \$\{\{ (?:fromJSON|github\.event)/gm)) {
    assert.ok(script.includes(name), name);
  }
});

test('the reviewer runs only if the plan has a round', () => {
  const step = read('../audit/action.yml').split('\n    - name: ').find((s) => s.includes('openai/codex-action@'));
  assert.match(step, /if: steps\.plan\.outputs\.should_run == 'true'/);
});
