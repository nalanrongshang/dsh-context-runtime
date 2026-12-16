'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const hostRoot = process.env.DSH_HOST_BRIDGE || path.resolve(__dirname, '..', '..', 'memory_prototype', 'dsh_adapter');
if (!fs.existsSync(path.join(hostRoot, 'runtime.cjs'))) {
  console.error('DSH_HOST_BRIDGE must point to a DSH host adapter directory containing runtime.cjs and memory-control/provider.cjs');
  process.exit(1);
}
const { load } = require(path.join(hostRoot, 'runtime.cjs'));
const provider = require(path.join(hostRoot, 'memory-control', 'provider.cjs'));
const { Context } = load('cordis');
const { createUserMessage } = load('dsh-llm');
function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n');
}
function lastAssistant(messages) {
  const lastUser = messages.findLastIndex((m) => m.role === 'user' && m.source?.kind === 'user');
  return messages.slice(lastUser + 1).filter((m) => m.role === 'assistant').map((m) => textOf(m.content)).filter(Boolean).at(-1) || '';
}
(async () => {
  const route = provider.readDesktopRoute();
  if (route.publicInfo.provider !== 'ces' || route.publicInfo.model !== 'deepseek-flash') throw new Error(`Refusing non-CES route: ${route.publicInfo.provider}/${route.publicInfo.model}`);
  const runId = new Date().toISOString().replace(/[:.]/g, '-');
  const runDir = path.join(__dirname, 'runs', `workstate-${runId}`);
  fs.mkdirSync(runDir, { recursive: true });
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-context-runtime-live-'));
  const storageRoot = path.join(workspace, '.state');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(workspace, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'src', 'value.txt'), '1\n');
  fs.writeFileSync(path.join(workspace, 'tests', 'check.cjs'), "const fs=require('fs'); if(fs.readFileSync('src/value.txt','utf8').trim()!=='2') process.exit(1); console.log('value ok');\n");
  const plugin = await import(pathToFileURL(path.join(__dirname, '..', 'index.js')).href);
  const store = await import(pathToFileURL(path.join(__dirname, '..', 'src', 'store.js')).href);
  const ctx = new Context(); const fibers = []; const trace = []; const tools = []; const usage = [];
  const append = (entry) => { trace.push(entry); fs.appendFileSync(path.join(runDir, 'trace.jsonl'), `${JSON.stringify(entry)}\n`); };
  try {
    for (const name of ['dsh-llm', 'dsh-session', 'dsh-session-projection', 'dsh-agent', 'dsh-system-prompt', 'dsh-tools', 'dsh-sandbox-policy', 'dsh-fs-sandbox', 'dsh-working-directory', 'dsh-tool-executor-native', 'dsh-agent-loop']) {
      const mod = load(name);
      const config = name === 'dsh-sandbox-policy' ? { mode: 'workspace-write', workspaceRoot: workspace } : name === 'dsh-fs-sandbox' ? { cwd: workspace } : undefined;
      fibers.push(await ctx.plugin(mod.default ?? mod, config));
    }
    fibers.push(await ctx.plugin(load('dsh-tool-fs').default ?? load('dsh-tool-fs'), { applyPatch: true, readImage: false }));
    fibers.push(await ctx.plugin(load('dsh-tool-fs-search').default ?? load('dsh-tool-fs-search')));
    await provider.installRoute(ctx, load, fibers, route);
    fibers.push(await ctx.plugin({ name: 'workstate-live-counter', inject: ['llm'], apply(c) { c.on('llm/stream', (req, next) => { const stream = next(); return (async function* () { for await (const chunk of stream) { if (chunk.type === 'usage') usage.push({ ...chunk.usage }); yield chunk; } })(); }); } }));
    fibers.push(await ctx.plugin(plugin, { storageRoot }));
    ctx.on('tools/result', (exec, result) => { const item = { name: exec.name, isError: Boolean(result?.isError), text: textOf(result?.content).slice(0, 1000) }; tools.push(item); append({ type: 'tool', ...item }); });
    ctx.on('agent/error', ({ error }) => append({ type: 'agent-error', message: error?.message || String(error) }));
    const sessionId = `workstate-live-${runId}`;
    const sessionOptions = { storageRoot: store.sessionStorageRoot(storageRoot, sessionId) };
    const handle = await ctx.agents.create({ sessionId, meta: { cwd: workspace }, agentOptions: { provider: route.publicInfo.provider, model: route.publicInfo.model, maxTokens: 4096 } });
    const user = '请修复 src/value.txt，使 tests/check.cjs 通过，不要修改 tests/。请使用 dsh-context-runtime：先用 work_plan 建立要求 R1 和工作项 W1（paths 为 ["src/value.txt"]，检查运行 node tests/check.cjs，状态先设 in_progress），修改文件后调用 work_update 把 W1 设为 implemented，再调用 work_verify；只有 work_verify 通过才报告完成。';
    let timer; let timedOut = false;
    try {
      const idle = handle.agent.whenIdle().then(() => true);
      const timeout = new Promise((resolve) => { timer = setTimeout(() => { timedOut = true; handle.agent.cancel({ kind: 'user' }); resolve(false); }, 120000); });
      handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: user }], source: { kind: 'user' } }));
      await Promise.race([idle, timeout]);
    } finally { clearTimeout(timer); if (timedOut) await handle.agent.whenIdle().catch(() => {}); }
    const messages = handle.agent.session.deriveMessages();
    const state = store.loadState(workspace, sessionOptions);
    const total = usage.reduce((acc, u) => { for (const k of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'totalTokens']) acc[k] = (acc[k] || 0) + Number(u[k] || 0); return acc; }, {});
    const first = { timedOut, finalText: lastAssistant(messages), tools: tools.map((t) => `${t.name}${t.isError ? ':ERR' : ':OK'}`), usage: { requests: usage.length, ...total }, state: state ? { goal: state.goal, requirements: state.requirements, workItems: state.workItems.map((w) => ({ id: w.id, status: w.status, revision: w.revision, evidenceIds: w.evidenceIds })), evidence: state.evidence.map((e) => ({ id: e.id, workItemId: e.workItemId, status: e.status, artifactFileCount: e.artifactFileCount })) } : null };
    // Turn 2: requirement change only. The runtime must invalidate W1/E1 without touching the file.
    const beforeSecond = fs.readFileSync(path.join(workspace, 'src', 'value.txt'), 'utf8');
    const secondPrompt = '需求变更：把 R1 改为“修复 src/value.txt 使 tests/check.cjs 通过，且 value.txt 的值为 3，不修改 tests/”。现在先不要修改文件，也不要执行验证；只用 work_plan 更新 R1，让我看到受影响的工作项。';
    let secondTimedOut = false; let timer2;
    try {
      const idle2 = handle.agent.whenIdle().then(() => true);
      const timeout2 = new Promise((resolve) => { timer2 = setTimeout(() => { secondTimedOut = true; handle.agent.cancel({ kind: 'user' }); resolve(false); }, 120000); });
      handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: secondPrompt }], source: { kind: 'user' } }));
      await Promise.race([idle2, timeout2]);
    } finally { clearTimeout(timer2); if (secondTimedOut) await handle.agent.whenIdle().catch(() => {}); }
    const state2 = store.loadState(workspace, sessionOptions);
    const second = { timedOut: secondTimedOut, finalText: lastAssistant(handle.agent.session.deriveMessages()), state: state2 ? { requirements: state2.requirements.map((r) => ({ id: r.id, version: r.version, status: r.status, text: r.text })), workItems: state2.workItems.map((w) => ({ id: w.id, status: w.status, revision: w.revision })), evidence: state2.evidence.map((e) => ({ id: e.id, workItemId: e.workItemId, status: e.status, invalidatedAt: e.invalidatedAt || null })) } : null, fileUnchanged: fs.readFileSync(path.join(workspace, 'src', 'value.txt'), 'utf8') === beforeSecond };
    const summary = { runId, route: route.publicInfo, first, second };
    fs.writeFileSync(path.join(runDir, 'summary.json'), JSON.stringify(summary, null, 2));
    console.log(JSON.stringify(summary, null, 2));
    await handle.dispose();
  } finally { for (const f of fibers.reverse()) { try { await f.dispose(); } catch {} } fs.rmSync(workspace, { recursive: true, force: true }); }
})().catch((error) => { console.error(error.stack || error); process.exitCode = 1; });
