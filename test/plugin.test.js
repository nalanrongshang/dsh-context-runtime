import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('plugin registers the host status route and serves workspace state', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-context-plugin-'));
  const workspace = path.join(base, 'workspace');
  const storageRoot = path.join(base, 'storage');
  fs.mkdirSync(workspace, { recursive: true });
  const plugin = await import('../index.js');
  let route = null;
  const session = { header: { cwd: workspace } };
  const ctx = {
    get(name) { return name === 'workingDirectory' ? { get: () => workspace } : null; },
    tools: { register() {}, guard() {} },
    on() {},
    systemPrompt: { section() {}, context() {} },
    effect() {},
    inject(deps, callback) {
      assert.deepEqual(deps, ['connection', 'sessions']);
      callback({
        sessions: { get(id) { return id === 's1' ? session : null; } },
        connection: { fetch: { register(value) { route = value; return () => {}; } } },
        effect(fn) { return fn(); },
      });
    },
  };
  plugin.apply(ctx, { storageRoot });
  assert.equal(route.path, '/api/dsh-context-runtime');
  assert.deepEqual(route.methods, ['POST']);
  const request = new Request('http://localhost/api/dsh-context-runtime', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: 'get', payload: { sessionId: 's1' } }),
  });
  const response = await route.fetch(request);
  const data = await response.json();
  assert.equal(data.ok, true);
  assert.equal(data.value.enabled, true);
  assert.equal(data.value.empty, true);
});
