import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyPlan, sessionStorageRoot } from '../src/store.js';
import { createContextRuntimeApi } from '../src/runtime-api.js';
import * as plugin from '../index.js';

function workspaceFixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-context-isolation-'));
  const workspace = path.join(base, 'workspace');
  const storageRoot = path.join(base, 'storage');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'src', 'a.js'), "module.exports = 'a';\n");
  return { base, workspace, storageRoot };
}

test('the same workspace does not show session A work state in session B', async () => {
  const { workspace, storageRoot } = workspaceFixture();
  const optionsFor = (sessionId) => ({ storageRoot: sessionStorageRoot(storageRoot, sessionId) });
  applyPlan(workspace, null, { goal: 'Session A task', requirements: [{ id: 'R1', text: 'A only' }], workItems: [{ id: 'W1', title: 'A work', requirementIds: ['R1'], paths: ['src/a.js'] }] }, { sessionId: 'session-a' }, optionsFor('session-a'));
  const api = createContextRuntimeApi({ resolveWorkspace: () => workspace, resolveOptions: optionsFor });
  const a = await api('get', { sessionId: 'session-a' }, new AbortController().signal);
  const b = await api('get', { sessionId: 'session-b' }, new AbortController().signal);
  assert.equal(a.value.empty, false);
  assert.equal(a.value.summary.counts.workItems, 1);
  assert.match(a.value.workingSet, /Session A task/);
  assert.equal(b.value.empty, true, 'another session in the same workspace must start empty');
  assert.equal(b.value.workingSet, '');
});

test('system prompt context is isolated per session in the same workspace', async () => {
  const { workspace, storageRoot } = workspaceFixture();
  const optionsFor = (sessionId) => ({ storageRoot: sessionStorageRoot(storageRoot, sessionId) });
  applyPlan(workspace, null, { goal: 'Prompt A', requirements: [{ id: 'R1', text: 'A only' }], workItems: [{ id: 'W1', title: 'A work', requirementIds: ['R1'], paths: ['src/a.js'] }] }, { sessionId: 'session-a' }, optionsFor('session-a'));
  let contextProvider = null;
  const ctx = {
    get(name) { return name === 'workingDirectory' ? { get: () => workspace } : null; },
    tools: { register() {}, guard() {} }, on() {},
    systemPrompt: { section() {}, context(config) { contextProvider = config.text; } },
    effect() {},
    inject() {},
  };
  plugin.apply(ctx, { storageRoot });
  assert.equal(typeof contextProvider, 'function');
  const agentA = { session: { id: 'session-a', header: { cwd: workspace } } };
  const agentB = { session: { id: 'session-b', header: { cwd: workspace } } };
  assert.match(contextProvider({ agent: agentA }), /Prompt A/);
  assert.equal(contextProvider({ agent: agentB }), '', 'a new session must not inherit another session working set');
});
