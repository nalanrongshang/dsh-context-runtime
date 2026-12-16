import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';

const asar = path.join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', 'resources', 'app.asar', 'dsh', 'node_modules');
const host = createRequire(path.join(asar, '__dsh_context_runtime_smoke__.cjs'));
const load = (name) => host(`@deepseek-ai/${name}`);
function textOf(message) {
  if (typeof message?.content === 'string') return message.content;
  if (!Array.isArray(message?.content)) return '';
  return message.content.filter((block) => block?.type === 'text').map((block) => block.text).join('\n');
}
function parseTool(message) {
  const text = textOf(message);
  let parsed = null;
  try { parsed = JSON.parse(text); } catch {}
  return { text, parsed };
}
(async () => {
  const { Context } = load('cordis');
  const { LlmAdapter, createUserMessage } = load('dsh-llm');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-context-runtime-smoke-'));
  const workspace = path.join(base, 'workspace');
  const storageRoot = path.join(base, 'storage');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(workspace, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'src', 'demo.txt'), 'not-done\n');
  fs.writeFileSync(path.join(workspace, 'tests', 'check.cjs'), "const fs=require('fs'); if(fs.readFileSync('src/demo.txt','utf8').trim()!=='done') process.exit(1); console.log('OK');\n");
  const plugin = await import(pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'index.js')).href);
  let scenario = null;
  let requestCount = 0;
  let seenWorkingSet = false;
  let seenCapsule = false;
  let observationRef = null;
  class ScriptAdapter extends LlmAdapter {
    async resolveModel(provider, model) { return { provider, id: model, name: model, context: { contextWindow: 32000 }, defaultMaxTokens: 512 }; }
    async *stream(request) {
      requestCount += 1;
      const all = JSON.stringify(request.messages);
      assert.ok(all.includes('DSH Context Runtime｜规则'), 'static rules must be injected');
      assert.ok((request.tools ?? []).some((tool) => tool.name === 'work_plan'), 'work_plan must be visible');
      assert.ok((request.tools ?? []).some((tool) => tool.name === 'context_read'), 'context_read must be visible');
      if (all.includes('DSH Context Runtime｜工作集')) seenWorkingSet = true;
      if (all.includes('大型工具结果已外置')) seenCapsule = true;
      const lastUser = request.messages.findLastIndex((m) => m.role === 'user' && m.source?.kind === 'user');
      const results = request.messages.slice(lastUser + 1).filter((m) => m.role === 'tool');
      const step = results.length;
      const previous = results.length ? parseTool(results.at(-1)) : null;
      const action = (scenario.steps[step] ? scenario.steps[step](previous, request) : null) ?? { text: scenario.final };
      if (action.tool) {
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: `call_${requestCount}_${step}`, name: action.tool, arguments: JSON.stringify(action.args) } };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
        return;
      }
      yield { type: 'text-delta', index: 0, text: action.text };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }
  const ctx = new Context();
  const fibers = [];
  try {
    for (const name of ['dsh-llm', 'dsh-session', 'dsh-session-projection', 'dsh-agent', 'dsh-system-prompt', 'dsh-tools', 'dsh-sandbox-policy', 'dsh-fs-sandbox', 'dsh-working-directory', 'dsh-tool-executor-native', 'dsh-agent-loop']) {
      const module = load(name);
      const config = name === 'dsh-sandbox-policy' ? { mode: 'workspace-write', workspaceRoot: workspace } : name === 'dsh-fs-sandbox' ? { cwd: workspace } : undefined;
      fibers.push(await ctx.plugin(module.default ?? module, config));
    }
    fibers.push(await ctx.plugin(load('dsh-tool-fs').default ?? load('dsh-tool-fs'), { applyPatch: true, readImage: false }));
    const largeLines = Array.from({ length: 120 }, (_, i) => i === 87 ? 'TARGET_FIELD: 42-alpha' : `SECTION ${i}: ${'filler '.repeat(30)}`);
    const largeText = largeLines.join('\n');
    fibers.push(await ctx.plugin({ name: 'smoke-tools', inject: ['tools'], apply(c) {
      c.tools.register({ name: 'emit_large', description: 'Emit a large diagnostic report.', parameters: { type: 'object', properties: {}, required: [], additionalProperties: false }, output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] }, execute: async () => largeText }, { when: () => true });
    } }));
    fibers.push(await ctx.plugin({ name: 'smoke-adapter', inject: ['llm'], apply(c) { c.llm.registerAdapter(['context-runtime-test'], new ScriptAdapter()); } }));
    fibers.push(await ctx.plugin(plugin, { storageRoot }));
    const handle = await ctx.agents.create({ sessionId: 'smoke-session', meta: { cwd: workspace }, agentOptions: { provider: 'context-runtime-test', model: 'scripted', maxTokens: 512 } });
    async function turn(userText, nextScenario) {
      scenario = nextScenario;
      handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: userText }], source: { kind: 'user' } }));
      await handle.agent.whenIdle();
    }
    await turn('实现 demo 并验证', {
      steps: [
        () => ({ tool: 'work_plan', args: { goal: 'Make demo done and verified', requirements: [{ id: 'R1', text: 'demo.txt must contain done' }], workItems: [{ id: 'W1', title: 'Update demo', requirementIds: ['R1'], paths: ['src/demo.txt'], checks: [{ type: 'command', argv: ['node', 'tests/check.cjs'] }], status: 'in_progress' }] } }),
        (previous) => { assert.equal(previous.parsed.status, 'updated'); return { tool: 'write', args: { file_path: 'src/demo.txt', content: 'done\n' } }; },
        () => ({ tool: 'work_update', args: { workItemId: 'W1', status: 'implemented' } }),
        () => ({ tool: 'work_verify', args: { workItemIds: ['W1'] } }),
        (previous) => { assert.equal(previous.parsed.status, 'recorded'); assert.equal(previous.parsed.results[0].status, 'passed'); return { tool: 'emit_large', args: {} }; },
        (previous) => { assert.match(previous.text, /大型工具结果已外置/); observationRef = largeTextMatch(previous.text); return { tool: 'work_state', args: {} }; },
        (previous) => { assert.equal(previous.parsed.status, 'ok'); assert.equal(previous.parsed.summary.items.find((item) => item.id === 'W1').status, 'verified'); return null; },
      ],
      final: '已完成 W1 并通过隔离检查，工作项为 verified。',
    });
    await turn('读取刚才报告中的目标字段', {
      steps: [
        () => ({ tool: 'work_state', args: {} }),
        (previous) => { assert.equal(previous.parsed.status, 'ok'); assert.ok(observationRef); return { tool: 'context_read', args: { ref: observationRef, op: 'grep', query: 'TARGET_FIELD' } }; },
        (previous) => { assert.match(previous.parsed.matches?.[0]?.text || '', /42-alpha/); return null; },
      ],
      final: '目标字段是 42-alpha。',
    });
    assert.ok(seenWorkingSet, 'working set must appear in a request');
    assert.ok(seenCapsule, 'large output must become a capsule in a request');
    console.log(JSON.stringify({ pass: true, requests: requestCount, seenWorkingSet, seenCapsule }));
    await handle.dispose();
  } finally {
    for (const fiber of fibers.reverse()) await fiber.dispose();
  }
})().catch((error) => { console.error(error.stack || error); process.exitCode = 1; });

function largeTextMatch(text) {
  const match = text.match(/ctx_[a-f0-9]{24}/u);
  if (!match) throw new Error('observation ref missing');
  return match[0];
}
