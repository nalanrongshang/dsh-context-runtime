import fs from 'node:fs';
import path from 'node:path';
import {
  canonicalWorkspace, defaultStorageRoot, loadState, applyPlan, updateWorkItem,
  buildWorkingSet, workingStateSummary, stateFile, projectKey, sessionStorageRoot,
} from './src/store.js';
import { verifyWorkItems } from './src/verify.js';
import { archiveObservation, readObservation } from './src/archive.js';
import { createContextRuntimeApi } from './src/runtime-api.js';

export const name = 'dsh-context-runtime';
export const inject = ['tools', 'workingDirectory', 'systemPrompt'];

const jsonOutput = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] };

function plainText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((block) => block?.type === 'text').map((block) => block.text).join('\n');
}
function newestUser(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === 'user' && (!message.source?.kind || message.source.kind === 'user')) return message;
  }
  return null;
}
function workspaceOf(ctx, agent) {
  try {
    const value = ctx.get?.('workingDirectory')?.get(agent.session) ?? agent.session?.header?.cwd ?? null;
    return value ? canonicalWorkspace(value) : null;
  } catch { return null; }
}
function stateFor(root, options) { return loadState(root, options); }
function workspaceFromSessionId(ctx, sessionsService, sessionId) {
  try {
    const session = sessionsService?.get?.(sessionId);
    if (!session) return null;
    const value = ctx.get?.('workingDirectory')?.get(session) ?? session?.header?.cwd ?? session?.meta?.cwd ?? null;
    return value ? canonicalWorkspace(value) : null;
  } catch { return null; }
}

export function apply(ctx, config = {}) {
  const storageRoot = config.storageRoot || defaultStorageRoot();
  const archiveMaxBytes = Number.isInteger(config.archiveMaxBytes) && config.archiveMaxBytes > 0 ? config.archiveMaxBytes : undefined;
  // Work state is scoped by (workspace, session). A workspace merely being open must
  // never leak another conversation's work items into a new session.
  const optionsForSession = (sessionId) => ({ storageRoot: sessionStorageRoot(storageRoot, sessionId) });
  const getContext = (agent) => {
    const root = workspaceOf(ctx, agent);
    if (!root || !fs.existsSync(root)) return null;
    const currentSessionId = typeof agent?.session?.id === 'string' && agent.session.id ? agent.session.id : 'default';
    const options = optionsForSession(currentSessionId);
    return { root, sessionId: currentSessionId, options, state: stateFor(root, options) };
  };
  const whenWorkspace = ({ agent }) => Boolean(getContext(agent));
  const sessionId = (exec) => exec.agent?.session?.id ?? 'unknown';

  ctx.tools.register({
    name: 'work_plan',
    description: '创建或更新当前任务的原子要求和工作项（含依赖、目标产物路径、检查）。这是维护任务有效性的入口；不能直接把工作项设为 verified，verified 只能由 work_verify 产生。要求文本变化或撤回会使相关工作项及下游依赖变为 stale。',
    parameters: {
      type: 'object',
      properties: {
        goal: { type: 'string', description: '当前任务的总体目标；只需在首轮或目标变化时提供' },
        requirements: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' }, text: { type: 'string' }, status: { type: 'string', enum: ['active', 'revoked'] },
            },
            required: ['text'], additionalProperties: false,
          },
        },
        workItems: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              goal: { type: 'string' },
              requirementIds: { type: 'array', items: { type: 'string' } },
              dependsOn: { type: 'array', items: { type: 'string' } },
              paths: { type: 'array', items: { type: 'string' }, description: '与该工作项有关、需要跟踪内容哈希的相对文件/目录；不要填整个工作区 .' },
              checks: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    type: { type: 'string', enum: ['command', 'file_exists', 'file_contains', 'file_equals'] },
                    argv: { type: 'array', items: { type: 'string' }, description: 'command 类型必填，如 ["python","-m","pytest","-q","tests/"]' },
                    expectedExit: { type: 'integer', description: '默认 0' },
                    timeoutMs: { type: 'integer', description: '1000-60000，默认 30000' },
                    file: { type: 'string', description: 'file_* 类型必填，模板相对路径' },
                    text: { type: 'string', description: 'file_contains/file_equals 必填' },
                  },
                  required: ['type'], additionalProperties: false,
                },
              },
              unknowns: { type: 'array', items: { type: 'string' }, description: '尚未解决的问题，进入工作集' },
              status: { type: 'string', enum: ['open', 'in_progress', 'implemented', 'blocked'] },
            },
            required: ['title'], additionalProperties: false,
          },
        },
        revokeRequirementIds: { type: 'array', items: { type: 'string' } },
      },
      required: [], additionalProperties: false,
    },
    output: jsonOutput,
    async execute(args, exec) {
      exec.signal?.throwIfAborted();
      const current = getContext(exec.agent);
      if (!current) return JSON.stringify({ status: 'blocked', reason: 'no_workspace' });
      try {
        const result = applyPlan(current.root, current.state, args, { source: 'model', sessionId: sessionId(exec) }, current.options);
        return JSON.stringify({ status: result.status, workingSet: result.workingSet, summary: workingStateSummary(current.root, result.state) });
      } catch (error) { return JSON.stringify({ status: 'error', error: error?.message || String(error) }); }
    },
  }, { when: whenWorkspace });

  ctx.tools.register({
    name: 'work_update',
    description: '更新工作项的可变状态（open/in_progress/implemented/blocked）、未知项或撤回要求。不能把工作项直接设为 verified；要标记通过必须调用 work_verify 执行已登记的检查。',
    parameters: {
      type: 'object',
      properties: {
        workItemId: { type: 'string' },
        status: { type: 'string', enum: ['open', 'in_progress', 'implemented', 'blocked'] },
        unknowns: { type: 'array', items: { type: 'string' } },
        note: { type: 'string' },
        revokeRequirementIds: { type: 'array', items: { type: 'string' } },
      },
      required: [], additionalProperties: false,
    },
    output: jsonOutput,
    async execute(args, exec) {
      exec.signal?.throwIfAborted();
      const current = getContext(exec.agent);
      if (!current) return JSON.stringify({ status: 'blocked', reason: 'no_workspace' });
      try {
        const result = updateWorkItem(current.root, current.state, args, { source: 'model', sessionId: sessionId(exec) }, current.options);
        return JSON.stringify({ status: result.status, workingSet: result.workingSet, summary: workingStateSummary(current.root, result.state) });
      } catch (error) { return JSON.stringify({ status: 'error', error: error?.message || String(error) }); }
    },
  }, { when: whenWorkspace });

  ctx.tools.register({
    name: 'work_verify',
    description: '在独立临时快照中执行工作项登记的检查，记录绑定工作项修订、要求版本和产物清单哈希的证据。只有全部检查通过且工作区未变化时，工作项才会变成 verified；失败或无法验证会保留为 blocked/unverifiable。',
    parameters: {
      type: 'object',
      properties: { workItemIds: { type: 'array', items: { type: 'string' }, description: '省略表示验证全部工作项' } },
      required: [], additionalProperties: false,
    },
    output: jsonOutput,
    async execute(args, exec) {
      exec.signal?.throwIfAborted();
      const current = getContext(exec.agent);
      if (!current) return JSON.stringify({ status: 'blocked', reason: 'no_workspace' });
      try {
        const result = verifyWorkItems(current.root, current.state, args, { source: 'model', sessionId: sessionId(exec) }, current.options);
        return JSON.stringify({ status: result.status, results: result.results, workingSet: result.workingSet });
      } catch (error) { return JSON.stringify({ status: 'error', error: error?.message || String(error) }); }
    },
  }, { when: whenWorkspace });

  ctx.tools.register({
    name: 'work_state',
    description: '读取当前工作集、工作项和证据摘要；full=true 时返回完整任务账本。先看工作集，只有需要细节时才读完整状态。',
    parameters: {
      type: 'object',
      properties: { full: { type: 'boolean', description: '是否返回完整账本；默认 false' } },
      required: [], additionalProperties: false,
    },
    output: jsonOutput,
    async execute(args, exec) {
      exec.signal?.throwIfAborted();
      const current = getContext(exec.agent);
      if (!current) return JSON.stringify({ status: 'empty', reason: 'no_workspace' });
      if (!current.state) return JSON.stringify({ status: 'empty', hint: '尚未建立任务工作项；对多步任务先调用 work_plan。', statePath: stateFile(current.options.storageRoot, current.root) });
      if (args?.full) return JSON.stringify({ status: 'ok', state: current.state, workingSet: buildWorkingSet(current.state) });
      return JSON.stringify({ status: 'ok', summary: workingStateSummary(current.root, current.state), workingSet: buildWorkingSet(current.state), statePath: stateFile(current.options.storageRoot, current.root) });
    },
  }, { when: whenWorkspace });

  ctx.tools.register({
    name: 'context_read',
    description: '回读被外置的大型工具结果原文。只接受当前工作区生成的 ctx_ 引用，失败关闭；不要凭记忆猜测被省略的精确内容。',
    parameters: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
        op: { type: 'string', enum: ['grep', 'lines', 'read'] },
        query: { type: 'string', description: "op='grep' 时必填" },
        start: { type: 'integer', description: "op='lines' 起始行，1-based" },
        end: { type: 'integer', description: "op='lines' 结束行，1-based" },
        offset: { type: 'integer', description: "op='read' 字符起点" },
        limit: { type: 'integer', description: "op='read' 最多字符，默认 4000" },
      },
      required: ['ref'], additionalProperties: false,
    },
    output: jsonOutput,
    async execute(args, exec) {
      exec.signal?.throwIfAborted();
      const current = getContext(exec.agent);
      if (!current) return JSON.stringify({ status: 'blocked', reason: 'no_workspace' });
      try { return readObservation(current.options.storageRoot, current.root, args); }
      catch (error) { return JSON.stringify({ status: 'error', error: error?.message || String(error) }); }
    },
  }, { when: whenWorkspace });

  ctx.systemPrompt.section({
    name: 'dsh-context-runtime-rules',
    order: 181,
    interpolate: false,
    text: ({ agent }) => getContext(agent) ? [
      '[DSH Context Runtime｜规则]',
      '- 对非平凡任务先用 work_plan 维护目标、原子要求和工作项（路径、依赖、检查、未知项）；后续只更新变化项，不要每轮重建全部计划。',
      '- 用户改变或撤回要求时，调用 work_plan/work_update 更新 requirement，而不是只在回复里口头改；运行时会让受影响的工作项和下游依赖变 stale。',
      '- 工作项的 verified 只能由 work_verify 执行已信任的检查产生；引用现有 tests/ 或 test/ 文件的检查可作为仓库 oracle，其他模型提出的检查必须由用户在状态胶囊点“确认检查”；work_plan/work_update 不能直接设 verified。',
      '- 上下文由工作集按责任边界提供：先看自动注入的工作集；需要完整账本才调用 work_state(full=true)，不要凭记忆补全未展示的要求。',
      '- 大型工具结果可能被外置为 ctx_ 引用；需要精确原文时调用 context_read（grep/lines/read），目录和预览不等于原文。',
      '- 不把要求、决定或少见工具结果改写成自认为更短的摘要后当作原件；不确定时保留未知并记录到工作项。',
    ].join('\n') : '',
  });

  ctx.systemPrompt.context({
    name: 'dsh-context-runtime-working-set',
    order: 198,
    interpolate: false,
    text: ({ agent }) => {
      try {
        const current = getContext(agent);
        return current?.state ? buildWorkingSet(current.state) : '';
      } catch { return '[DSH Context Runtime｜状态不可用] 工作状态无法读取；不要假设工作项已验证。'; }
    },
  });

  if (typeof ctx.inject === 'function') {
    ctx.inject(['connection', 'sessions'], (scope) => {
      const handle = createContextRuntimeApi({
        options: { storageRoot },
        resolveOptions: (sessionId) => optionsForSession(sessionId),
        resolveWorkspace: (sessionId) => workspaceFromSessionId(ctx, scope.sessions, sessionId),
      });
      const serve = async (request) => {
        let envelope;
        try { envelope = await request.json(); }
        catch { return Response.json({ ok: false, error: { code: 'context-runtime/bad-json', message: 'invalid JSON request', details: {} } }, { status: 400 }); }
        const result = await handle(envelope?.endpoint, envelope?.payload, request.signal);
        return Response.json(result);
      };
      scope.effect(() => scope.connection.fetch.register({
        path: '/api/dsh-context-runtime', methods: ['POST'], requestBody: 'buffered', fetch: serve,
      }), 'dsh-context-runtime: read-only working-set status API');
    });
  }

  // Generic context compiler: offload large textual tool results that are not
  // already handled by Evidence Lens / our own readback and give the model a
  // directory + exact ref. Raw text stays local to this workspace.
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next();
    if (decision.kind !== 'accept' || Object.hasOwn(decision, 'content') || Object.hasOwn(decision, 'value')) return decision;
    if (exec.parent || exec.signal?.aborted || result.isError) return decision;
    const skip = new Set(['read', 'context_read', 'work_plan', 'work_update', 'work_verify', 'work_state']);
    if (skip.has(exec.name)) return decision;
    const blocks = result.content;
    if (!Array.isArray(blocks) || blocks.length !== 1 || blocks[0]?.type !== 'text' || typeof blocks[0].text !== 'string') return decision;
    const text = blocks[0].text;
    if (Buffer.byteLength(text) < 3000 || text.startsWith('[大型工具结果已外置')) return decision;
    const current = getContext(exec.agent);
    if (!current) return decision;
    try {
      const saved = archiveObservation(current.options.storageRoot, current.root, exec.name, text, archiveMaxBytes ? { maxBytes: archiveMaxBytes } : {});
      if (!saved) return decision;
      return { ...decision, content: [{ type: 'text', text: saved.capsule }] };
    } catch { return decision; }
  });
}
