import { loadState, buildWorkingSet, estimateTokens, workingStateSummary, canonicalWorkspace, approveWorkItemChecks } from './store.js';

function ok(value) { return { ok: true, value }; }
function fail(code, message) { return { ok: false, error: { code, message, details: {} } }; }
export function createContextRuntimeApi({ resolveWorkspace, options = {}, resolveOptions = null }) {
  return async function handle(endpoint, payload, signal) {
    if (signal?.aborted) return fail('context-runtime/aborted', 'request aborted');
    const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : '';
    if (!sessionId) return fail('context-runtime/bad-request', 'sessionId is required');
    let workspace;
    try { workspace = await resolveWorkspace(sessionId); }
    catch (error) { return fail('context-runtime/workspace-error', error?.message || String(error)); }
    if (!workspace) return ok({ enabled: false });
    try {
      const sessionOptions = typeof resolveOptions === 'function' ? (resolveOptions(sessionId) || options) : options;
      if (endpoint === 'get') {
        const root = canonicalWorkspace(workspace);
        const state = loadState(root, sessionOptions);
        if (!state) return ok({ enabled: true, empty: true, workingSet: '', summary: null });
        const workingSet = buildWorkingSet(state);
        return ok({ enabled: true, empty: false, workingSet, workingSetTokens: estimateTokens(workingSet), summary: workingStateSummary(root, state, { hash: false }) });
      }
      if (endpoint === 'approve-checks') {
        const state = loadState(workspace, sessionOptions);
        if (!state) return fail('context-runtime/not-initialized', 'no task state');
        const workItemIds = Array.isArray(payload?.workItemIds) && payload.workItemIds.length ? payload.workItemIds : (typeof payload?.workItemId === 'string' ? [payload.workItemId] : []);
        const result = approveWorkItemChecks(workspace, state, { workItemIds }, { actor: 'user_ui', source: 'ui', sessionId }, sessionOptions);
        return ok({ enabled: true, empty: false, workingSet: result.workingSet, workingSetTokens: estimateTokens(result.workingSet), summary: workingStateSummary(workspace, result.state, { hash: false }), action: { status: result.status, changedWorkItems: result.changedWorkItems } });
      }
      return fail('context-runtime/not-found', `unknown endpoint: ${endpoint}`);
    } catch (error) { return fail('context-runtime/error', error?.message || String(error)); }
  };
}
