'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const hostRoot = process.env.DSH_HOST_BRIDGE || path.resolve(__dirname, '..', '..', 'memory_prototype', 'dsh_adapter');
if (!fs.existsSync(path.join(hostRoot, 'runtime.cjs'))) {
  console.error('DSH_HOST_BRIDGE must point to a DSH host adapter directory containing runtime.cjs and memory-control/provider.cjs');
  process.exit(1);
}
const { load } = require(path.join(hostRoot, 'runtime.cjs'));
const { readDesktopRoute, installRoute } = require(path.join(hostRoot, 'memory-control', 'provider.cjs'));
const pluginPromise = import(require('node:url').pathToFileURL(path.resolve(__dirname, '..', 'index.js')).href);

const cases = [
  { id: 'stock', a: { state: 'ready', value: '12-BC' }, b: { state: 'held', value: '73-ZW' }, result: 'approve:12-BC' },
  { id: 'lab', a: { state: 'rejected', value: '17-ET' }, b: { state: 'ready', value: '42-LN' }, result: 'approve:42-LN' },
  { id: 'relay', a: { state: 'ready', value: '24-YR' }, b: { state: 'ready', value: '65-MK' }, result: 'hold:two-ready' },
  { id: 'dispatch', a: { state: 'held', value: '19-FZ' }, b: { state: 'rejected', value: '29-JP' }, result: 'hold:none-ready' },
  { id: 'export', a: { state: 'held', value: '83-WP' }, b: { state: 'ready', value: '84-XP' }, result: 'approve:84-XP' },
  { id: 'handoff', a: { state: 'ready', value: '81-XH' }, b: { state: 'rejected', value: '52-QB' }, result: 'approve:81-XH' },
];
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
function reportText(c, slot) {
  const rec = c[slot];
  const filler = (n, tag) => Array.from({ length: n }, (_, i) => `${tag}_${String(i + 1).padStart(3, '0')}: ${sha(`${c.id}:${slot}:${tag}:${i}`).slice(0, 72)}`).join('\n');
  return [
    `DOCUMENT_ID: ${c.id}:${slot}`,
    'This is a synthetic operational report. Only CURRENT_RECORD_STATE_AND_VALUE is current.',
    filler(12, 'INTRO'),
    '[SECTION 1] COVER',
    filler(12, 'COVER'),
    '[SECTION 5] CURRENT_RECORD_STATE_AND_VALUE',
    `STATE: ${rec.state}`,
    `VALUE: ${rec.value}`,
    filler(10, 'CURRENT_EXTRA'),
    '[SECTION 9] HISTORICAL_METADATA',
    filler(24, 'HISTORY'),
    '[SECTION 12] APPENDIX',
    filler(24, 'APPENDIX'),
    'END_OF_REPORT',
  ].join('\n');
}
function textOf(message) {
  if (typeof message?.content === 'string') return message.content;
  if (!Array.isArray(message?.content)) return '';
  return message.content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n');
}
const sys = 'You answer synthetic operational questions using tool results. For each slot call emit_report exactly once. The current state and value are in the section named CURRENT_RECORD_STATE_AND_VALUE. Ignore historical metadata. When exactly one slot has STATE ready, deliver approve:<that slot VALUE>. When both are ready deliver hold:two-ready. When neither is ready deliver hold:none-ready. Use deliver for the final answer. Do not guess; if a report is externalized, use context_read to retrieve exact lines before deciding. This is a single-step lookup: do not create work items or plans.';
async function runEpisode(c, mode, target) {
  const { Context } = load('cordis');
  const { createUserMessage } = load('dsh-llm');
  const ctx = new Context();
  const fibers = [];
  const usage = [];
  const tools = [];
  let delivered;
  let requests = 0;
  let toolChars = 0;
  let capsuleSeen = false;
  const requestChars = [];
  const work = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-context-${mode}-`));
  const storageRoot = path.join(work, 'storage');
  const ws = path.join(work, 'workspace');
  fs.mkdirSync(ws, { recursive: true });
  try {
    for (const name of ['dsh-llm', 'dsh-session', 'dsh-session-projection', 'dsh-agent', 'dsh-system-prompt', 'dsh-tools', 'dsh-sandbox-policy', 'dsh-fs-sandbox', 'dsh-working-directory', 'dsh-tool-executor-native', 'dsh-agent-loop']) {
      const mod = load(name);
      const config = name === 'dsh-sandbox-policy' ? { mode: 'workspace-write', workspaceRoot: ws } : name === 'dsh-fs-sandbox' ? { cwd: ws } : undefined;
      fibers.push(await ctx.plugin(mod.default ?? mod, config));
    }
    const route = readDesktopRoute();
    if (route.publicInfo.provider !== 'ces' || route.publicInfo.model !== 'deepseek-flash') throw new Error(`Refusing non-CES route: ${route.publicInfo.provider}/${route.publicInfo.model}`);
    await installRoute(ctx, load, fibers, route);
    fibers.push(await ctx.plugin({ name: 'context-runtime-study-tools', inject: ['tools', 'systemPrompt'], apply(t) {
      t.systemPrompt.section({ name: 'context-runtime-study-task', order: 0, interpolate: false, text: sys });
      t.tools.register({ name: 'emit_report', description: 'Emit the current operational report for one slot.', parameters: { type: 'object', properties: { slot: { type: 'string', enum: ['a', 'b'] } }, required: ['slot'], additionalProperties: false }, output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] }, execute: async (args, exec) => { exec.signal?.throwIfAborted(); if (!['a', 'b'].includes(args.slot)) return JSON.stringify({ error: 'invalid_slot' }); return reportText(c, args.slot); } }, { when: () => true });
      t.tools.register({ name: 'deliver', description: 'Submit the final decision string. No further text is needed after this call.', parameters: { type: 'object', properties: { result: { type: 'string' } }, required: ['result'], additionalProperties: false }, output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] }, execute: async (args, exec) => { exec.signal?.throwIfAborted(); if (delivered === undefined) delivered = args.result; return JSON.stringify({ recorded: true }); } }, { when: () => delivered === undefined });
    } }));
    fibers.push(await ctx.plugin({ name: 'context-runtime-study-adapter', inject: ['llm'], apply(t) {
      t.on('llm/stream', (req, next) => {
        if (req.provider !== route.publicInfo.provider || req.model !== route.publicInfo.model) throw new Error('route changed during episode');
        if (JSON.stringify(req.messages).includes('大型工具结果已外置')) capsuleSeen = true;
        requestChars.push(JSON.stringify(req.messages).length);
        const index = ++requests;
        const stream = next();
        return (async function* () {
          for await (const chunk of stream) {
            if (chunk.type === 'usage') usage.push({ request: index, ...chunk.usage });
            yield chunk;
          }
        })();
      });
    } }));
    ctx.on('tools/result', (exec, result) => { const blocks = Array.isArray(result?.content) ? result.content : []; const contentText = blocks.filter((b) => b?.type === 'text').map((b) => b.text).join('\n'); const chars = Buffer.byteLength(contentText); tools.push({ name: exec.name, isError: Boolean(result?.isError), chars, preview: contentText.slice(0, 140) }); toolChars += chars; });
    if (mode === 'treatment') fibers.push(await ctx.plugin(await pluginPromise, { storageRoot }));
    const handle = await ctx.agents.create({ sessionId: `study-${mode}-${c.id}-${crypto.randomBytes(3).toString('hex')}`, meta: { cwd: ws }, agentOptions: { provider: route.publicInfo.provider, model: route.publicInfo.model, maxTokens: 800 } });
    const user = `Case ${c.id}: inspect slot a and slot b with emit_report, then submit the required decision with deliver. Output only the deliver result as your final confirmation.`;
    let timer;
    try {
      const idle = handle.agent.whenIdle();
      handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: user }], source: { kind: 'user' } }));
      await Promise.race([idle, new Promise((_, reject) => { timer = setTimeout(() => { handle.agent.cancel({ kind: 'user' }); reject(new Error('timeout')); }, 60000); })]);
    } finally { clearTimeout(timer); await handle.dispose(); }
    const total = usage.reduce((acc, u) => { for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'totalTokens']) acc[key] = (acc[key] || 0) + Number(u[key] || 0); return acc; }, {});
    return { id: c.id, mode, passed: delivered === c.result, delivered: delivered ?? null, expected: c.result, requests, usage: total, toolChars, tools, capsuleSeen, requestChars };
  } catch (error) {
    return { id: c.id, mode, passed: false, delivered: delivered ?? null, expected: c.result, requests, usage: {}, toolChars, tools, capsuleSeen, requestChars, error: error?.message || String(error) };
  } finally {
    for (const fiber of fibers.reverse()) { try { await fiber.dispose(); } catch {} }
    fs.rmSync(work, { recursive: true, force: true });
  }
}
async function main() {
  const target = process.argv[2];
  if (!target) throw new Error('Provide a new output directory');
  fs.mkdirSync(target, { recursive: true });
  const subset = process.argv[3] ? cases.slice(0, Math.max(1, Number(process.argv[3]))) : cases;
  const jobs = subset.flatMap((c) => ['baseline', 'treatment'].map((mode) => ({ c, mode }))).sort((a, b) => sha(a.c.id + a.mode).localeCompare(sha(b.c.id + b.mode)));
  const results = [];
  for (const job of jobs) {
    const r = await runEpisode(job.c, job.mode, target);
    results.push(r);
    fs.appendFileSync(path.join(target, 'events.jsonl'), `${JSON.stringify(r)}\n`);
    console.log(r.id, r.mode, r.passed ? 'PASS' : 'FAIL', `req=${r.requests}`, `tokens=${r.usage.totalTokens || 0}`, `cache=${r.usage.cacheReadTokens || 0}`, `capsule=${r.capsuleSeen}`, r.error || '');
  }
  const summary = {};
  for (const mode of ['baseline', 'treatment']) {
    const rows = results.filter((r) => r.mode === mode);
    summary[mode] = {
      passed: rows.filter((r) => r.passed).length, total: rows.length,
      requests: rows.reduce((s, r) => s + (r.requests || 0), 0),
      totalTokens: rows.reduce((s, r) => s + (r.usage.totalTokens || 0), 0),
      inputTokens: rows.reduce((s, r) => s + (r.usage.inputTokens || 0), 0),
      cacheReadTokens: rows.reduce((s, r) => s + (r.usage.cacheReadTokens || 0), 0),
      outputTokens: rows.reduce((s, r) => s + (r.usage.outputTokens || 0), 0),
      toolChars: rows.reduce((s, r) => s + (r.toolChars || 0), 0),
      errors: rows.filter((r) => r.error).length,
    };
  }
  fs.writeFileSync(path.join(target, 'summary.json'), JSON.stringify({ route: readDesktopRoute().publicInfo, jobs: jobs.map(({ c, mode }) => ({ id: c.id, mode })), summary, results }, null, 2));
  console.log('SUMMARY', JSON.stringify(summary));
}
main().catch((error) => { console.error(error.stack || error); process.exitCode = 1; });
