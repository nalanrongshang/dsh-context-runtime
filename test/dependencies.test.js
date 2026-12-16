import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyPlan, loadState, artifactPathsForItem, workingStateSummary } from '../src/store.js';
import { verifyWorkItems } from '../src/verify.js';

function fixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-context-deps-'));
  const workspace = path.join(base, 'workspace');
  const storageRoot = path.join(base, 'storage');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(workspace, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'src', 'a.js'), "module.exports = { a: 'one' };\n");
  fs.writeFileSync(path.join(workspace, 'src', 'b.js'), "const { a } = require('./a.js'); module.exports = { value: a + '-b' };\n");
  fs.writeFileSync(path.join(workspace, 'src', 'c.js'), "module.exports = { value: 'independent' };\n");
  fs.writeFileSync(path.join(workspace, 'tests', 'test-a.cjs'), "const { a } = require('../src/a.js'); if (a !== 'one') process.exit(1); console.log('a ok');\n");
  fs.writeFileSync(path.join(workspace, 'tests', 'test-b.cjs'), "const { value } = require('../src/b.js'); if (value !== 'one-b') process.exit(1); console.log('b ok');\n");
  fs.writeFileSync(path.join(workspace, 'tests', 'test-c.cjs'), "const { value } = require('../src/c.js'); if (value !== 'independent') process.exit(1); console.log('c ok');\n");
  return { workspace, storageRoot, options: { storageRoot } };
}

test('local imports infer work-item dependencies and bind imported tests to artifact manifests', () => {
  const { workspace, options } = fixture();
  applyPlan(workspace, null, {
    goal: 'Infer dependencies from imports',
    requirements: [{ id: 'R1', text: 'a is one' }, { id: 'R2', text: 'b depends on a' }, { id: 'R3', text: 'c independent' }],
    workItems: [
      { id: 'W1', title: 'A', requirementIds: ['R1'], paths: ['src/a.js'], checks: [{ type: 'command', argv: ['node', 'tests/test-a.cjs'] }] },
      { id: 'W2', title: 'B', requirementIds: ['R2'], paths: ['src/b.js'], checks: [{ type: 'command', argv: ['node', 'tests/test-b.cjs'] }] },
      { id: 'W3', title: 'C', requirementIds: ['R3'], paths: ['src/c.js'], checks: [{ type: 'command', argv: ['node', 'tests/test-c.cjs'] }] },
    ],
  }, { source: 'test' }, options);
  let state = loadState(workspace, options);
  const w1 = state.workItems.find((x) => x.id === 'W1');
  const w2 = state.workItems.find((x) => x.id === 'W2');
  assert.deepEqual(w2.inferredDependsOn, ['W1']);
  assert.ok(w1.inferredTestPaths.includes('tests/test-a.cjs'));
  assert.ok(w2.inferredTestPaths.includes('tests/test-b.cjs'));
  assert.ok(artifactPathsForItem(workspace, w2).includes('tests/test-b.cjs'));
  verifyWorkItems(workspace, state, {}, { source: 'test' }, options);
  state = loadState(workspace, options);
  assert.ok(state.workItems.every((x) => x.status === 'verified'));
  // R1 changes: W1 and its imported dependent W2 become stale; unrelated W3 remains verified.
  applyPlan(workspace, state, { requirements: [{ id: 'R1', text: 'a is TWO' }] }, { source: 'test' }, options);
  state = loadState(workspace, options);
  assert.equal(state.workItems.find((x) => x.id === 'W1').status, 'stale');
  assert.equal(state.workItems.find((x) => x.id === 'W2').status, 'stale');
  assert.equal(state.workItems.find((x) => x.id === 'W3').status, 'verified');
  assert.ok(state.evidence.find((e) => e.workItemId === 'W1').invalidatedAt);
  assert.ok(state.evidence.find((e) => e.workItemId === 'W2').invalidatedAt);
  assert.equal(state.evidence.find((e) => e.workItemId === 'W3').invalidatedAt, null);
});

test('a changed inferred test file makes the bound work item evidence stale', () => {
  const { workspace, options } = fixture();
  applyPlan(workspace, null, {
    goal: 'Test binding',
    requirements: [{ id: 'R1', text: 'B' }],
    workItems: [{ id: 'W1', title: 'B', requirementIds: ['R1'], paths: ['src/b.js'], checks: [{ type: 'command', argv: ['node', 'tests/test-b.cjs'] }] }],
  }, { source: 'test' }, options);
  let state = loadState(workspace, options);
  verifyWorkItems(workspace, state, {}, { source: 'test' }, options);
  state = loadState(workspace, options);
  assert.equal(state.workItems[0].status, 'verified');
  fs.appendFileSync(path.join(workspace, 'tests', 'test-b.cjs'), '\n// changed test oracle\n');
  const summary = workingStateSummary(workspace, state, { hash: true });
  assert.equal(summary.items[0].evidenceStatus, 'artifact_changed');
});
