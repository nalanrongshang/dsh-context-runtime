import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  loadState, applyPlan, updateWorkItem, buildWorkingSet, workingStateSummary,
  artifactManifest, estimateTokens,
} from '../src/store.js';
import { verifyWorkItems } from '../src/verify.js';
import { archiveObservation, readObservation } from '../src/archive.js';

function fixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-context-runtime-unit-'));
  const workspace = path.join(base, 'workspace');
  const storageRoot = path.join(base, 'storage');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(workspace, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'src', 'a.txt'), '2\n');
  fs.writeFileSync(path.join(workspace, 'src', 'b.txt'), 'ok\n');
  fs.writeFileSync(path.join(workspace, 'src', 'c.txt'), 'keep\n');
  fs.writeFileSync(path.join(workspace, 'tests', 'check-a.cjs'), "const fs=require('fs'); if(fs.readFileSync('src/a.txt','utf8').trim()!=='2') process.exit(1); console.log('a ok');\n");
  fs.writeFileSync(path.join(workspace, 'tests', 'check-b.cjs'), "const fs=require('fs'); if(fs.readFileSync('src/b.txt','utf8').trim()!=='ok') process.exit(1); console.log('b ok');\n");
  fs.writeFileSync(path.join(workspace, 'tests', 'check-c.cjs'), "const fs=require('fs'); if(fs.readFileSync('src/c.txt','utf8').trim()!=='keep') process.exit(1); console.log('c ok');\n");
  return { base, workspace, storageRoot, options: { storageRoot } };
}

test('plan, verify, and requirement change invalidate only affected work items and downstream dependents', () => {
  const { workspace, options } = fixture();
  let result = applyPlan(workspace, null, {
    goal: 'Deliver A, B, and C safely',
    requirements: [{ id: 'R1', text: 'A must equal 2' }, { id: 'R2', text: 'C must stay keep' }],
    workItems: [
      { id: 'W1', title: 'Implement A', requirementIds: ['R1'], paths: ['src/a.txt'], checks: [{ type: 'command', argv: ['node', 'tests/check-a.cjs'] }] },
      { id: 'W2', title: 'Integrate B on top of A', dependsOn: ['W1'], paths: ['src/b.txt'], checks: [{ type: 'command', argv: ['node', 'tests/check-b.cjs'] }] },
      { id: 'W3', title: 'Keep C', requirementIds: ['R2'], paths: ['src/c.txt'], checks: [{ type: 'command', argv: ['node', 'tests/check-c.cjs'] }] },
    ],
  }, { source: 'test' }, options);
  assert.equal(result.status, 'updated');
  let state = loadState(workspace, options);
  assert.equal(state.workItems.find((x) => x.id === 'W1').revision, 1);
  const verified = verifyWorkItems(workspace, state, {}, { source: 'test' }, options);
  assert.equal(verified.status, 'recorded');
  assert.ok(verified.results.every((x) => x.status === 'passed'));
  state = loadState(workspace, options);
  assert.equal(state.workItems.find((x) => x.id === 'W1').status, 'verified');
  assert.equal(state.workItems.find((x) => x.id === 'W2').status, 'verified');
  assert.equal(state.workItems.find((x) => x.id === 'W3').status, 'verified');
  assert.equal(state.evidence.length, 3);

  // Change R1; W1 and downstream W2 must become stale and their evidence invalidated,
  // while unrelated W3 remains verified.
  result = applyPlan(workspace, state, { requirements: [{ id: 'R1', text: 'A must equal 3' }] }, { source: 'test' }, options);
  state = loadState(workspace, options);
  assert.equal(state.requirements.find((x) => x.id === 'R1').version, 2);
  assert.equal(state.workItems.find((x) => x.id === 'W1').status, 'stale');
  assert.equal(state.workItems.find((x) => x.id === 'W2').status, 'stale');
  assert.equal(state.workItems.find((x) => x.id === 'W3').status, 'verified');
  const w1Evidence = state.evidence.filter((e) => e.workItemId === 'W1').at(-1);
  const w2Evidence = state.evidence.filter((e) => e.workItemId === 'W2').at(-1);
  const w3Evidence = state.evidence.filter((e) => e.workItemId === 'W3').at(-1);
  assert.ok(w1Evidence.invalidatedAt);
  assert.ok(w2Evidence.invalidatedAt);
  assert.equal(w3Evidence.invalidatedAt, null);
});

test('work item spec changes stale dependents, and model cannot directly mark verified', () => {
  const { workspace, options } = fixture();
  applyPlan(workspace, null, {
    goal: 'Track dependency changes',
    requirements: [{ id: 'R1', text: 'A requirement' }],
    workItems: [
      { id: 'W1', title: 'A', requirementIds: ['R1'], paths: ['src/a.txt'], checks: [{ type: 'command', argv: ['node', 'tests/check-a.cjs'] }] },
      { id: 'W2', title: 'B', dependsOn: ['W1'], paths: ['src/b.txt'], checks: [{ type: 'command', argv: ['node', 'tests/check-b.cjs'] }] },
    ],
  }, { source: 'test' }, options);
  let state = loadState(workspace, options);
  verifyWorkItems(workspace, state, {}, { source: 'test' }, options);
  state = loadState(workspace, options);
  assert.equal(state.workItems.find((x) => x.id === 'W2').status, 'verified');
  assert.throws(() => updateWorkItem(workspace, state, { workItemId: 'W2', status: 'verified' }, { source: 'test' }, options), /verified is produced/);
  state = loadState(workspace, options);
  applyPlan(workspace, state, { workItems: [{ id: 'W1', title: 'A', paths: ['src/a.txt', 'src/c.txt'] }] }, { source: 'test' }, options);
  state = loadState(workspace, options);
  assert.equal(state.workItems.find((x) => x.id === 'W1').status, 'stale');
  assert.equal(state.workItems.find((x) => x.id === 'W2').status, 'stale');
  assert.ok(state.evidence.find((e) => e.workItemId === 'W1').invalidatedAt);
  assert.ok(state.evidence.find((e) => e.workItemId === 'W2').invalidatedAt);
});

test('working set is deterministic, bounded, and uses a stable prefix layout', () => {
  const { workspace, options } = fixture();
  applyPlan(workspace, null, {
    goal: 'Make a concise stable working set',
    requirements: [{ id: 'R1', text: '用户要求 A 必须等于 2，且不得修改 tests' }],
    workItems: [{ id: 'W1', title: 'Implement A', requirementIds: ['R1'], paths: ['src/a.txt'], unknowns: ['是否需要保留旧输出？'] }],
  }, { source: 'test' }, options);
  const state = loadState(workspace, options);
  const first = buildWorkingSet(state, { maxChars: 700 });
  const second = buildWorkingSet(state, { maxChars: 700 });
  assert.equal(first, second);
  assert.ok(first.length <= 700);
  assert.ok(estimateTokens(first) <= 420);
  assert.match(first, /^\[DSH Context Runtime｜工作集\]/);
  assert.match(first, /目标：Make a concise stable working set/);
  assert.match(first, /R1 v1/);
  assert.match(first, /W1 \[open\]/);
});

test('large tool results are archived and can be read back by grep, lines, and exact chunks', () => {
  const { workspace, storageRoot, options } = fixture();
  const lines = Array.from({ length: 180 }, (_, i) => i === 123 ? 'DECISION_FIELD: 42-alpha' : `Section ${i}: filler ${i} ${'x'.repeat(30)}`);
  const original = lines.join('\n');
  const archived = archiveObservation(storageRoot, workspace, 'pwsh', original);
  assert.ok(archived);
  assert.ok(archived.ref.startsWith('ctx_'));
  const archivedAgain = archiveObservation(storageRoot, workspace, 'pwsh', original);
  assert.equal(archivedAgain.ref, archived.ref, 'identical tool results must deduplicate');
  assert.ok(archived.capsule.length < 1800);
  assert.match(archived.capsule, /不是完整原文/);
  const grep = JSON.parse(readObservation(storageRoot, workspace, { ref: archived.ref, op: 'grep', query: 'DECISION_FIELD' }));
  assert.equal(grep.matches[0].line, 124);
  assert.match(grep.matches[0].text, /42-alpha/);
  const chunk = JSON.parse(readObservation(storageRoot, workspace, { ref: archived.ref, op: 'lines', start: 123, end: 125 }));
  assert.match(chunk.text, /DECISION_FIELD: 42-alpha/);
  let offset = 0;
  let rebuilt = '';
  while (true) {
    const part = JSON.parse(readObservation(storageRoot, workspace, { ref: archived.ref, op: 'read', offset, limit: 4000 }));
    rebuilt += part.text;
    if (part.nextOffset === null) break;
    offset = part.nextOffset;
  }
  assert.equal(rebuilt, original);
});
