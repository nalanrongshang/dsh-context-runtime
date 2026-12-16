import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyPlan, loadState, approveWorkItemChecks, artifactPathsForItem, stateFile } from '../src/store.js';
import { verifyWorkItems } from '../src/verify.js';

function fixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-context-trust-'));
  const workspace = path.join(base, 'workspace');
  const storageRoot = path.join(base, 'storage');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(workspace, 'tests'), { recursive: true });
  fs.mkdirSync(path.join(workspace, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'src', 'a.txt'), 'ok\n');
  fs.writeFileSync(path.join(workspace, 'tests', 'check.cjs'), "console.log('repo test ok');\n");
  fs.writeFileSync(path.join(workspace, 'scripts', 'check.cjs'), "console.log('custom check ok');\n");
  return { workspace, storageRoot, options: { storageRoot } };
}

test('repository test checks are auto-trusted, while other model-proposed checks require trusted approval', () => {
  const { workspace, options } = fixture();
  applyPlan(workspace, null, {
    goal: 'Check trust',
    requirements: [{ id: 'R1', text: 'A is ok' }],
    workItems: [
      { id: 'W1', title: 'Repo test', requirementIds: ['R1'], paths: ['src/a.txt'], checks: [{ type: 'command', argv: ['node', 'tests/check.cjs'] }] },
      { id: 'W2', title: 'Custom check', requirementIds: ['R1'], paths: ['src/a.txt'], checks: [{ type: 'command', argv: ['node', 'scripts/check.cjs'] }] },
    ],
  }, { source: 'test' }, options);
  let state = loadState(workspace, options);
  const w1 = state.workItems.find((x) => x.id === 'W1');
  const w2 = state.workItems.find((x) => x.id === 'W2');
  assert.equal(w1.checks[0].trust, 'trusted');
  assert.equal(w1.checks[0].trustBasis, 'existing_repo_test');
  assert.equal(w2.checks[0].trust, 'proposed');
  assert.ok(artifactPathsForItem(workspace, w1).includes('tests/check.cjs'), 'repo test file must be part of the artifact manifest');
  verifyWorkItems(workspace, state, {}, { source: 'test' }, options);
  state = loadState(workspace, options);
  assert.equal(state.workItems.find((x) => x.id === 'W1').status, 'verified');
  assert.equal(state.workItems.find((x) => x.id === 'W2').status, 'unverifiable');
  const w2Evidence = state.evidence.find((e) => e.workItemId === 'W2');
  assert.equal(w2Evidence.reason, 'untrusted_checks_require_approval');
  const approved = approveWorkItemChecks(workspace, state, { workItemIds: ['W2'] }, { actor: 'test_user' }, options);
  assert.deepEqual(approved.changedWorkItems, ['W2']);
  state = loadState(workspace, options);
  assert.equal(state.workItems.find((x) => x.id === 'W2').checks[0].trust, 'trusted');
  assert.equal(state.workItems.find((x) => x.id === 'W2').status, 'stale');
  verifyWorkItems(workspace, state, { workItemIds: ['W2'] }, { source: 'test' }, options);
  state = loadState(workspace, options);
  assert.equal(state.workItems.find((x) => x.id === 'W2').status, 'verified');
});

test('legacy checks without trust metadata load as proposed instead of silently trusted', () => {
  const { workspace, options } = fixture();
  applyPlan(workspace, null, { goal: 'Legacy', requirements: [], workItems: [{ id: 'W1', title: 'Legacy check', checks: [{ type: 'command', argv: ['node', 'scripts/check.cjs'] }] }] }, { source: 'test' }, options);
  const file = stateFile(options.storageRoot, workspace);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const check of raw.workItems[0].checks) { delete check.trust; delete check.trustBasis; delete check.approvedAt; delete check.approvedBy; }
  fs.writeFileSync(file, JSON.stringify(raw, null, 2) + '\n');
  const upgraded = loadState(workspace, options);
  assert.equal(upgraded.workItems[0].checks[0].trust, 'proposed');
  assert.equal(upgraded.workItems[0].checks[0].trustBasis, 'legacy_untrusted');
});
