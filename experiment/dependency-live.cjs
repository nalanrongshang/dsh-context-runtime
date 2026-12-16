'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const hostRoot = process.env.DSH_HOST_BRIDGE || path.resolve(__dirname, '..', '..', 'memory_prototype', 'dsh_adapter');
if (!fs.existsSync(path.join(hostRoot, 'runtime.cjs'))) throw new Error('set DSH_HOST_BRIDGE');
const { load } = require(path.join(hostRoot, 'runtime.cjs'));
const provider = require(path.join(hostRoot, 'memory-control', 'provider.cjs'));
const { Context } = load('cordis');
const { createUserMessage } = load('dsh-llm');
function textOf(c) { return Array.isArray(c) ? c.filter((b) => b?.type === 'text').map((b) => b.text).join('\n') : String(c || ''); }
function lastAssistant(messages) { const i = messages.findLastIndex((m) => m.role === 'user' && m.source?.kind === 'user'); return messages.slice(i + 1).filter((m) => m.role === 'assistant').map((m) => textOf(m.content)).filter(Boolean).at(-1) || ''; }
(async () => {
  const route = provider.readDesktopRoute();
  if (route.publicInfo.provider !== 'ces' || route.publicInfo.model !== 'deepseek-flash') throw new Error('refusing non-CES route');
  const runDir = path.join(__dirname, 'runs', `dependency-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  fs.mkdirSync(runDir, { recursive: true });
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-dependency-live-'));
  const storageRoot = path.join(workspace, '.state');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true }); fs.mkdirSync(path.join(workspace, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'src', 'a.js'), "module.exports = 'one';\n");
  fs.writeFileSync(path.join(workspace, 'src', 'b.js'), "const a = require('./a.js'); module.exports = a + '-b';\n");
  fs.writeFileSync(path.join(workspace, 'tests', 'test-a.cjs'), "const a=require('../src/a.js'); if(a!=='one') process.exit(1); console.log('a ok');\n");
  fs.writeFileSync(path.join(workspace, 'tests', 'test-b.cjs'), "const b=require('../src/b.js'); if(b!=='one-b') process.exit(1); console.log('b ok');\n");
  const plugin = await import(require('node:url').pathToFileURL(path.join(__dirname, '..', 'index.js')).href);
  const store = await import(require('node:url').pathToFileURL(path.join(__dirname, '..', 'src', 'store.js')).href);
  const ctx = new Context(); const fibers = []; const tools = []; const usage = [];
  try {
    for (const name of ['dsh-llm', 'dsh-session', 'dsh-session-projection', 'dsh-agent', 'dsh-system-prompt', 'dsh-tools', 'dsh-sandbox-policy', 'dsh-fs-sandbox', 'dsh-working-directory', 'dsh-tool-executor-native', 'dsh-agent-loop']) {
      const mod = load(name); const config = name === 'dsh-sandbox-policy' ? { mode: 'workspace-write', workspaceRoot: workspace } : name === 'dsh-fs-sandbox' ? { cwd: workspace } : undefined;
      fibers.push(await ctx.plugin(mod.default ?? mod, config));
    }
    fibers.push(await ctx.plugin(load('dsh-tool-fs').default ?? load('dsh-tool-fs'), { applyPatch: true, readImage: false }));
    fibers.push(await ctx.plugin(load('dsh-tool-fs-search').default ?? load('dsh-tool-fs-search')));
    await provider.installRoute(ctx, load, fibers, route);
    fibers.push(await ctx.plugin({ name: 'dependency-live-counter', inject: ['llm'], apply(c) { c.on('llm/stream', (req, next) => { const stream = next(); return (async function* () { for await (const chunk of stream) { if (chunk.type === 'usage') usage.push({ ...chunk.usage }); yield chunk; } })(); }); } }));
    fibers.push(await ctx.plugin(plugin, { storageRoot }));
    ctx.on('tools/result', (exec, result) => tools.push({ name: exec.name, isError: Boolean(result?.isError) }));
    const sessionId = `dependency-live-${Date.now()}`;
    const sessionOptions = { storageRoot: store.sessionStorageRoot(storageRoot, sessionId) };
    const handle = await ctx.agents.create({ sessionId, meta: { cwd: workspace }, agentOptions: { provider: route.publicInfo.provider, model: route.publicInfo.model, maxTokens: 4096 } });
    async function turn(text) {
      let timer;
      try {
        const idle = handle.agent.whenIdle().then(() => true);
        const timeout = new Promise((resolve) => { timer = setTimeout(() => { handle.agent.cancel({ kind: 'user' }); resolve(false); }, 120000); });
        handle.agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }));
        await Promise.race([idle, timeout]);
      } finally { clearTimeout(timer); }
      return lastAssistant(handle.agent.session.deriveMessages());
    }
    const firstText = await turn('请用 dsh-context-runtime 管理这个任务：先用 work_plan 建立 R1（src/a.js 的值为 one）、R2（src/b.js 依赖 src/a.js 并得到 one-b）、W1（路径 src/a.js，检查 node tests/test-a.cjs）和 W2（路径 src/b.js，检查 node tests/test-b.cjs）。不要手写 dependsOn；然后调用 work_verify 验证两个工作项。现有代码已经满足要求，不需要改文件。');
    const first = store.loadState(workspace, sessionOptions);
    const secondText = await turn('需求变更：只把 R1 改成“src/a.js 的值必须是 two”。现在不要修改文件，也不要重新验证；只调用 work_plan 更新 R1，让我看到依赖传播结果。');
    const second = store.loadState(workspace, sessionOptions);
    const summary = { runId: path.basename(runDir), route: route.publicInfo, first: { finalText: firstText, workItems: first?.workItems.map((w) => ({ id: w.id, status: w.status, explicitDependsOn: w.dependsOn, inferredDependsOn: w.inferredDependsOn, inferredTestPaths: w.inferredTestPaths })) }, second: { finalText: secondText, requirements: second?.requirements.map((r) => ({ id: r.id, version: r.version, text: r.text })), workItems: second?.workItems.map((w) => ({ id: w.id, status: w.status, explicitDependsOn: w.dependsOn, inferredDependsOn: w.inferredDependsOn })), evidence: second?.evidence.map((e) => ({ id: e.id, workItemId: e.workItemId, status: e.status, invalidatedAt: e.invalidatedAt || null })) }, tools, usage };
    fs.writeFileSync(path.join(runDir, 'summary.json'), JSON.stringify(summary, null, 2));
    console.log(JSON.stringify(summary, null, 2));
    await handle.dispose();
  } finally { for (const f of fibers.reverse()) { try { await f.dispose(); } catch {} } fs.rmSync(workspace, { recursive: true, force: true }); }
})().catch((error) => { console.error(error.stack || error); process.exitCode = 1; });
