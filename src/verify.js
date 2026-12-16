import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { artifactManifest, artifactPathsForItem, checkFingerprint, requirementVersions, saveState, appendEvent, sha256, nowIso, buildWorkingSet, invalidateDependentsOf, refreshDependencyGraph } from './store.js';

const SKIP_NAMES = new Set(['.git', 'node_modules', '.dsh-context-runtime', '__pycache__', '.pytest_cache', '.DS_Store']);
function inside(root, target) {
  const rel = path.relative(root, target);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}
function copyWorkspace(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (SKIP_NAMES.has(entry.name)) continue;
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) copyWorkspace(from, to);
    else if (entry.isFile()) fs.copyFileSync(from, to);
  }
}
function clip(value, limit = 1200) {
  const text = String(value ?? '');
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}
export function runCheck(check, root) {
  if (check.type === 'command') {
    const started = Date.now();
    const result = spawnSync(check.argv[0], check.argv.slice(1), {
      cwd: root, encoding: 'utf8', timeout: check.timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    });
    const exitCode = Number.isInteger(result.status) ? result.status : null;
    const timedOut = result.error?.code === 'ETIMEDOUT' || (result.signal !== null && result.status === null);
    const errorCode = result.error?.code || null;
    const passed = !result.error && exitCode === check.expectedExit;
    const output = `${result.stdout || ''}${result.stderr || ''}`;
    return {
      checkId: check.id, type: check.type, status: passed ? 'passed' : (errorCode === 'ENOENT' || errorCode === 'EACCES' || timedOut ? 'unverifiable' : 'failed'),
      reason: passed ? 'passed' : timedOut ? 'command_timed_out' : errorCode ? `command_error:${errorCode}` : 'unexpected_exit_code',
      exitCode, expectedExit: check.expectedExit, durationMs: Date.now() - started,
      outputHash: sha256(output), outputPreview: clip(output, 1000),
    };
  }
  const target = path.resolve(root, check.file);
  if (!inside(root, target)) return { checkId: check.id, type: check.type, status: 'failed', reason: 'check_path_outside_snapshot' };
  if (!fs.existsSync(target)) return { checkId: check.id, type: check.type, status: 'failed', reason: 'file_missing', file: check.file };
  if (!fs.statSync(target).isFile()) return { checkId: check.id, type: check.type, status: 'failed', reason: 'not_a_file', file: check.file };
  if (check.type === 'file_exists') return { checkId: check.id, type: check.type, status: 'passed', reason: 'passed', file: check.file };
  const content = fs.readFileSync(target, 'utf8');
  if (check.type === 'file_contains') {
    const passed = content.includes(check.text);
    return { checkId: check.id, type: check.type, status: passed ? 'passed' : 'failed', reason: passed ? 'passed' : 'expected_text_missing', file: check.file };
  }
  const passed = content === check.text;
  return { checkId: check.id, type: check.type, status: passed ? 'passed' : 'failed', reason: passed ? 'passed' : 'file_content_mismatch', file: check.file };
}

export function verifyWorkItems(workspace, state, args = {}, meta = {}, { storageRoot } = {}) {
  if (!state) throw new Error('no task state; call work_plan first');
  const dependencyGraph = refreshDependencyGraph(workspace, state);
  const requested = Array.isArray(args.workItemIds) && args.workItemIds.length ? new Set(args.workItemIds) : null;
  const targets = state.workItems.filter((item) => !requested || requested.has(item.id));
  if (!targets.length) throw new Error('no workItems selected for verification');
  const results = [];
  for (const item of targets) {
    const itemArtifactPaths = artifactPathsForItem(workspace, item);
    const before = artifactManifest(workspace, itemArtifactPaths);
    const evidenceId = `E${(state.counters.evidence || 0) + 1}`;
    state.counters.evidence = state.counters.evidence + 1;
    const observedAt = nowIso();
    const checks = [];
    if (!item.checks.length) {
      checks.push({ checkId: 'none', status: 'unverifiable', reason: 'no_checks_configured' });
    } else {
      for (let index = 0; index < item.checks.length; index += 1) {
        const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-context-verify-'));
        try {
          copyWorkspace(workspace, temp);
          checks.push(runCheck(item.checks[index], temp));
        } catch (error) {
          checks.push({ checkId: item.checks[index].id, type: item.checks[index].type, status: 'unverifiable', reason: `check_execution_failed:${error?.message || String(error)}` });
        } finally {
          fs.rmSync(temp, { recursive: true, force: true });
        }
      }
    }
    const after = artifactManifest(workspace, itemArtifactPaths);
    const workspaceStable = before.hash === after.hash;
    const hasFailed = checks.some((c) => c.status === 'failed');
    const hasUnverifiable = checks.some((c) => c.status === 'unverifiable');
    const untrustedChecks = item.checks.filter((c) => c.trust !== 'trusted');
    const status = !workspaceStable || hasFailed ? 'failed' : (hasUnverifiable || untrustedChecks.length) ? 'unverifiable' : 'passed';
    const reason = !workspaceStable ? 'workspace_changed_during_verification' : hasFailed ? 'check_failed' : hasUnverifiable ? 'check_unverifiable' : untrustedChecks.length ? 'untrusted_checks_require_approval' : 'passed';
    const record = {
      id: evidenceId, workItemId: item.id, workItemRevision: item.revision,
      requirementVersions: requirementVersions(state, item.requirementIds),
      checkFingerprint: checkFingerprint(item),
      artifactManifestHash: before.hash, artifactPaths: before.paths, artifactFileCount: before.entries.filter((e) => !e.missing).length,
      status, reason, observedAt, durationMs: checks.reduce((sum, c) => sum + (c.durationMs || 0), 0), checks, pendingChecks: untrustedChecks.map((c) => c.id),
      invalidatedAt: null,
    };
    state.evidence.push(record);
    item.evidenceIds = [...(item.evidenceIds || []), evidenceId];
    if (status === 'passed') { item.status = 'verified'; item.lastVerifiedAt = observedAt; }
    else if (status === 'unverifiable') item.status = 'unverifiable';
    else item.status = 'blocked';
    item.updatedAt = observedAt;
    if (status !== 'passed') invalidateDependentsOf(state, [item.id], 'upstream_verification_not_passed');
    results.push(record);
  }
  saveState(state, workspace, { storageRoot });
  appendEvent(storageRoot, workspace, 'work_verification_recorded', { evidenceIds: results.map((r) => r.id), results: results.map((r) => ({ id: r.id, workItemId: r.workItemId, status: r.status, reason: r.reason })) });
  return { status: 'recorded', results, workingSet: buildWorkingSet(state) };
}
