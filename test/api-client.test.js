import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { applyPlan } from '../src/store.js';
import { createContextRuntimeApi } from '../src/runtime-api.js';

test('runtime API returns empty before a plan and compact work state afterwards', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-context-runtime-api-'));
  const workspace = path.join(base, 'workspace');
  const storageRoot = path.join(base, 'storage');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'src', 'a.txt'), '2\n');
  fs.mkdirSync(path.join(workspace, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'scripts', 'check.cjs'), "console.log('ok');\n");
  const options = { storageRoot };
  const api = createContextRuntimeApi({ options, resolveWorkspace: (id) => id === 's1' ? workspace : null });
  let response = await api('get', { sessionId: 's1' }, new AbortController().signal);
  assert.equal(response.ok, true);
  assert.equal(response.value.empty, true);
  applyPlan(workspace, null, { goal: 'Demo', requirements: [{ id: 'R1', text: 'A equals 2' }], workItems: [{ id: 'W1', title: 'A', requirementIds: ['R1'], paths: ['src/a.txt'], checks: [{ type: 'command', argv: ['node', 'scripts/check.cjs'] }] }] }, { source: 'test' }, options);
  response = await api('get', { sessionId: 's1' }, new AbortController().signal);
  assert.equal(response.value.empty, false);
  assert.equal(response.value.summary.counts.workItems, 1);
  assert.match(response.value.workingSet, /W1 \[open\]/);
  assert.equal(response.value.summary.items[0].needsCheckApproval, true);
  const approved = await api('approve-checks', { sessionId: 's1', workItemId: 'W1' }, new AbortController().signal);
  assert.equal(approved.ok, true);
  assert.equal(approved.value.summary.items[0].needsCheckApproval, false);
  assert.equal(approved.value.action.status, 'approved');
  const disabled = await api('get', { sessionId: 'unknown' }, new AbortController().signal);
  assert.deepEqual(disabled, { ok: true, value: { enabled: false } });
});

test('client bundle registers a visible read-only runtime status slot', async () => {
  let definition;
  globalThis.window = { __ModuleLoader__: { load(value) { definition = value; } } };
  try {
    await import(`${pathToFileURL(path.resolve('client.js')).href}?test=${Date.now()}`);
    assert.equal(definition?.id, 'dsh-context-runtime');
    const fakeReact = { createElement: () => ({}), useState: (v) => [v, () => {}], useEffect: () => {}, useRef: (v) => ({ current: v }) };
    const plugin = definition.factory((name) => { assert.equal(name, 'react'); return fakeReact; });
    const registrations = []; const injected = [];
    plugin.apply({ slots: { inject(name, cb) { injected.push(name); cb(); }, register(options, component) { registrations.push({ options, component }); return () => {}; } } });
    assert.deepEqual(injected, ['conversation.composer.dock', 'conversation.hero.options']);
    assert.deepEqual(registrations.map(({ options }) => [options.name, options.id]), [
      ['conversation.composer.dock', 'context-runtime-status'],
      ['conversation.hero.options', 'context-runtime-status-hero'],
    ]);
    assert.ok(registrations.every(({ component }) => typeof component === 'function'));
    assert.match(fs.readFileSync(path.resolve('client.js'), 'utf8'), /api\/dsh-context-runtime/);
    assert.match(fs.readFileSync(path.resolve('client.js'), 'utf8'), /approve-checks/);
  } finally { delete globalThis.window; }
});
