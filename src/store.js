import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { discoverDependencyGraph } from './dependencies.js';

export const SCHEMA = 'dsh-context-runtime/v1';
export const DEFAULT_STORAGE_ROOT = path.join(process.env.LOCALAPPDATA || os.homedir(), 'DSH-Context-Runtime');
const SKIP_NAMES = new Set(['.git', 'node_modules', '.dsh-context-runtime', '__pycache__', '.pytest_cache', '.DS_Store']);
const WORK_STATUSES = new Set(['open', 'in_progress', 'implemented', 'blocked', 'verified', 'stale', 'unverifiable']);
const MUTABLE_STATUSES = new Set(['open', 'in_progress', 'implemented', 'blocked']);
const REQ_STATUSES = new Set(['active', 'revoked']);

export function sha256(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
export function nowIso() { return new Date().toISOString(); }
export function canonicalWorkspace(workspace) { return fs.realpathSync.native(path.resolve(workspace)); }
export function projectKey(root) { return sha256(root.toLowerCase()).slice(0, 24); }
export function sessionStorageRoot(baseStorageRoot, sessionId) {
  const id = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : 'default';
  return path.join(baseStorageRoot, 'sessions', sha256(id).slice(0, 24));
}
export function defaultStorageRoot() { return process.env.DSH_CONTEXT_RUNTIME_ROOT || DEFAULT_STORAGE_ROOT; }
export function projectDir(storageRoot, root) {
  let resolved = path.resolve(root);
  try { resolved = fs.realpathSync.native(resolved); } catch {}
  return path.join(storageRoot, 'projects', projectKey(resolved));
}
export function stateFile(storageRoot, root) { return path.join(projectDir(storageRoot, root), 'state.json'); }
export function eventsFile(storageRoot, root) { return path.join(projectDir(storageRoot, root), 'events.jsonl'); }

function safeReadJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/u, '')); }
  catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
}
export function atomicWriteJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(temp, file);
}
export function appendEvent(storageRoot, root, type, data = {}) {
  const file = eventsFile(storageRoot, root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify({ at: nowIso(), type, projectKey: projectKey(root), ...data })}\n`, 'utf8');
}
export function emptyState(workspace) {
  const root = canonicalWorkspace(workspace);
  const now = nowIso();
  return {
    schema: SCHEMA,
    project: { root, key: projectKey(root), name: path.basename(root) },
    goal: '',
    requirements: [],
    workItems: [],
    evidence: [],
    counters: { requirement: 0, workItem: 0, evidence: 0 },
    revision: 0,
    createdAt: now,
    updatedAt: now,
  };
}
export function ensureStateShape(state, workspace) {
  const root = canonicalWorkspace(workspace);
  if (!state || typeof state !== 'object') return emptyState(root);
  state.schema = SCHEMA;
  state.project = { root, key: projectKey(root), name: path.basename(root) };
  state.goal = typeof state.goal === 'string' ? state.goal : '';
  state.requirements = Array.isArray(state.requirements) ? state.requirements : [];
  state.workItems = Array.isArray(state.workItems) ? state.workItems : [];
  state.evidence = Array.isArray(state.evidence) ? state.evidence : [];
  state.counters = state.counters && typeof state.counters === 'object' ? state.counters : {};
  for (const key of ['requirement', 'workItem', 'evidence']) if (!Number.isInteger(state.counters[key])) state.counters[key] = 0;
  for (const item of state.workItems) {
    item.requirementIds = Array.isArray(item.requirementIds) ? item.requirementIds : [];
    item.dependsOn = Array.isArray(item.dependsOn) ? item.dependsOn : [];
    item.inferredDependsOn = Array.isArray(item.inferredDependsOn) ? item.inferredDependsOn : [];
    item.inferredTestPaths = Array.isArray(item.inferredTestPaths) ? item.inferredTestPaths : [];
    item.paths = Array.isArray(item.paths) ? item.paths : [];
    item.checks = Array.isArray(item.checks) ? item.checks.map((check) => {
      if (!check || typeof check !== 'object') return check;
      return check.trust ? check : { ...check, trust: 'proposed', trustBasis: 'legacy_untrusted', approvedAt: null, approvedBy: null };
    }) : [];
    item.unknowns = Array.isArray(item.unknowns) ? item.unknowns : [];
    item.evidenceIds = Array.isArray(item.evidenceIds) ? item.evidenceIds : [];
    if (!WORK_STATUSES.has(item.status)) item.status = 'open';
    if (!Number.isInteger(item.revision)) item.revision = 1;
  }
  state.revision = Number.isInteger(state.revision) ? state.revision : 0;
  state.updatedAt = state.updatedAt || nowIso();
  state.createdAt = state.createdAt || state.updatedAt;
  return state;
}
export function loadState(workspace, { storageRoot = defaultStorageRoot() } = {}) {
  const root = canonicalWorkspace(workspace);
  const state = safeReadJson(stateFile(storageRoot, root));
  if (!state || state.schema !== SCHEMA) return null;
  return ensureStateShape(state, root);
}
export function saveState(state, workspace, { storageRoot = defaultStorageRoot() } = {}) {
  const root = canonicalWorkspace(workspace);
  ensureStateShape(state, root);
  state.updatedAt = nowIso();
  atomicWriteJson(stateFile(storageRoot, root), state);
  return state;
}

function normalizeRelative(root, value, field = 'path') {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${field} must be a non-empty relative path`);
  const raw = value.trim().replaceAll('\\', '/');
  if (raw === '.') throw new Error(`${field} must name a specific file or directory, not the whole workspace`);
  if (path.isAbsolute(raw) || /^[A-Za-z]:\//u.test(raw) || raw.startsWith('//')) throw new Error(`${field} must be relative to the workspace: ${value}`);
  const resolved = path.resolve(root, raw);
  const rel = path.relative(root, resolved);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error(`${field} escapes the workspace: ${value}`);
  return rel.replaceAll('\\', '/');
}
function normalizeText(value, field, max = 2000) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${field} must be a non-empty string`);
  return value.trim().slice(0, max);
}
function normalizeId(value, prefix, state, collection, counterKey, field) {
  if (value !== undefined && value !== null && value !== '') {
    if (typeof value !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,40}$/u.test(value)) throw new Error(`${field} has invalid id: ${value}`);
    if (state[collection].some((item) => item.id === value)) return value;
    return value;
  }
  let n = state.counters[counterKey] || 0;
  let id;
  do { id = `${prefix}${++n}`; } while (state[collection].some((item) => item.id === id));
  state.counters[counterKey] = n;
  return id;
}

function checkDefinitionKey(check) {
  return JSON.stringify([check?.type, check?.argv, check?.expectedExit, check?.timeoutMs, check?.file, check?.text]);
}
function isRepoTestPath(root, rel) {
  if (!root || typeof rel !== 'string') return false;
  const normalized = rel.trim().replaceAll('\\', '/');
  if (!/^(?:tests?|__tests__|specs?)\//iu.test(normalized)) return false;
  const target = path.resolve(root, normalized);
  const within = path.relative(root, target);
  return Boolean(within) && within !== '..' && !within.startsWith(`..${path.sep}`) && !path.isAbsolute(within) && fs.existsSync(target);
}
export function checkReferencedPaths(check) {
  if (!check || typeof check !== 'object') return [];
  if (check.type === 'file_exists' || check.type === 'file_contains' || check.type === 'file_equals') return check.file ? [String(check.file).replaceAll('\\', '/')] : [];
  if (check.type === 'command' && Array.isArray(check.argv)) {
    const paths = [];
    for (const token of check.argv.slice(1)) {
      if (typeof token !== 'string' || token.startsWith('-')) continue;
      const clean = token.replace(/^['"]|['"]$/gu, '').replaceAll('\\', '/').split('=').at(-1);
      if (!clean || clean.includes(' ') || !/[./]/u.test(clean)) continue;
      const rel = path.posix.normalize(clean).replace(/^\.\//u, '');
      if (rel.startsWith('..') || rel.startsWith('/') || /^[A-Za-z]:\//u.test(rel)) continue;
      if (!paths.includes(rel)) paths.push(rel);
    }
    return paths;
  }
  return [];
}
export function artifactPathsForItem(root, item) {
  const paths = new Set([...(item.paths || []), ...(item.inferredTestPaths || [])]);
  for (const check of item.checks || []) {
    for (const rel of checkReferencedPaths(check)) {
      try { if (fs.existsSync(path.resolve(root, rel)) && isRepoTestPath(root, rel)) paths.add(rel); } catch {}
    }
  }
  return [...paths].sort();
}
export function normalizeCheck(check, index = 0, root = null) {
  if (!check || typeof check !== 'object') throw new Error(`checks[${index}] must be an object`);
  const type = check.type;
  const id = typeof check.id === 'string' && check.id.trim() ? check.id.trim().slice(0, 60) : `check_${index + 1}`;
  let base;
  if (type === 'command') {
    if (!Array.isArray(check.argv) || !check.argv.length || check.argv.some((x) => typeof x !== 'string' || !x.trim())) throw new Error(`checks[${index}].argv must be a non-empty array of strings`);
    const expectedExit = Number.isInteger(check.expectedExit) ? check.expectedExit : 0;
    const timeoutMs = Number.isInteger(check.timeoutMs) ? Math.max(1000, Math.min(60000, check.timeoutMs)) : 30000;
    base = { id, type, argv: check.argv.map((x) => x.trim()), expectedExit, timeoutMs };
  } else if (type === 'file_exists' || type === 'file_contains' || type === 'file_equals') {
    const file = root ? normalizeRelative(root, check.file, `checks[${index}].file`) : String(check.file || '');
    if (!file) throw new Error(`checks[${index}].file is required`);
    if (type === 'file_contains' || type === 'file_equals') {
      if (typeof check.text !== 'string') throw new Error(`checks[${index}].text must be a string`);
      base = { id, type, file, text: check.text };
    } else {
      base = { id, type, file };
    }
  } else {
    throw new Error(`checks[${index}].type must be command|file_exists|file_contains|file_equals`);
  }
  // Trust is never accepted from the model's payload. A check is auto-trusted only
  // when it explicitly executes/reads an existing repository test/spec file;
  // other checks remain proposed until a trusted host/user approves them.
  const repoTrusted = checkReferencedPaths(base).some((rel) => isRepoTestPath(root, rel));
  return {
    ...base,
    trust: repoTrusted ? 'trusted' : 'proposed',
    trustBasis: repoTrusted ? 'existing_repo_test' : 'model_proposed',
    approvedAt: repoTrusted ? nowIso() : null,
    approvedBy: repoTrusted ? 'repo_test_oracle' : null,
  };
}
export function normalizeChecks(checks, root) {
  if (checks === undefined || checks === null) return [];
  if (!Array.isArray(checks)) throw new Error('checks must be an array');
  return checks.map((check, index) => normalizeCheck(check, index, root));
}
export function normalizePaths(paths, root) {
  if (paths === undefined || paths === null) return [];
  if (!Array.isArray(paths)) throw new Error('paths must be an array');
  return [...new Set(paths.map((p) => normalizeRelative(root, p, 'paths item')))].sort();
}
export function checkFingerprint(item) { return sha256(JSON.stringify([item.checks, item.paths, item.requirementIds, item.dependsOn, item.inferredDependsOn, item.inferredTestPaths])); }
export function requirementVersions(state, ids = []) {
  return Object.fromEntries(ids.map((id) => [id, state.requirements.find((r) => r.id === id)?.version || null]));
}

export function collectFiles(root, paths) {
  const entries = [];
  function walk(dir, relBase) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_NAMES.has(entry.name)) continue;
      const absolute = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(absolute, `${relBase}/${entry.name}`);
      else if (entry.isFile()) {
        const stat = fs.statSync(absolute);
        entries.push({ path: `${relBase}/${entry.name}`, size: stat.size, hash: sha256(fs.readFileSync(absolute)) });
      }
    }
  }
  for (const rel of paths || []) {
    const absolute = path.resolve(root, rel);
    const check = path.relative(root, absolute);
    if (!check || check === '..' || check.startsWith(`..${path.sep}`) || path.isAbsolute(check)) throw new Error(`path escapes workspace: ${rel}`);
    if (!fs.existsSync(absolute)) { entries.push({ path: rel, missing: true }); continue; }
    const stat = fs.statSync(absolute);
    if (stat.isDirectory()) walk(absolute, rel.replace(/\/$/u, ''));
    else if (stat.isFile()) entries.push({ path: rel.replaceAll('\\', '/'), size: stat.size, hash: sha256(fs.readFileSync(absolute)) });
  }
  entries.sort((a, b) => a.path.localeCompare(b.path));
  return entries;
}
export function artifactManifest(root, paths) {
  const entries = collectFiles(root, paths);
  return { paths: [...(paths || [])].sort(), entries, hash: sha256(JSON.stringify(entries)) };
}

function invalidateEvidence(state, workItemId, reason) {
  const at = nowIso();
  let count = 0;
  for (const evidence of state.evidence) {
    if (evidence.workItemId === workItemId && !evidence.invalidatedAt) {
      evidence.invalidatedAt = at; evidence.invalidatedReason = reason; count += 1;
    }
  }
  return count;
}
function markWorkItemStale(state, workItemId, reason) {
  const item = state.workItems.find((x) => x.id === workItemId);
  if (!item) return;
  invalidateEvidence(state, workItemId, reason);
  if (item.status !== 'open') item.status = 'stale';
  item.updatedAt = nowIso();
}
function invalidateDependents(state, changedWorkItemIds, reason, inferredMap = null) {
  const queue = [...new Set(changedWorkItemIds)];
  const seen = new Set();
  while (queue.length) {
    const id = queue.shift();
    if (seen.has(id)) continue;
    seen.add(id);
    for (const item of state.workItems) {
      const explicit = item.dependsOn.includes(id);
      const inferred = inferredMap?.get(item.id)?.includes(id) || item.inferredDependsOn?.includes(id);
      if (explicit || inferred) {
        markWorkItemStale(state, item.id, reason);
        queue.push(item.id);
      }
    }
  }
}
function invalidateRequirementDependents(state, requirementId, reason, inferredMap = null) {
  const changed = [];
  for (const item of state.workItems) {
    if (item.requirementIds.includes(requirementId)) {
      markWorkItemStale(state, item.id, reason);
      changed.push(item.id);
    }
  }
  invalidateDependents(state, changed, reason, inferredMap);
}
export function refreshDependencyGraph(workspace, state) {
  const root = canonicalWorkspace(workspace);
  const graph = discoverDependencyGraph(root, state);
  for (const item of state.workItems || []) {
    item.inferredDependsOn = graph.inferredDependsOn.get(item.id) || [];
    item.inferredTestPaths = graph.inferredTestPaths.get(item.id) || [];
  }
  return graph;
}

export function applyPlan(workspace, state, args = {}, meta = {}, { storageRoot = defaultStorageRoot() } = {}) {
  const root = canonicalWorkspace(workspace);
  const fresh = !state;
  state = ensureStateShape(state || emptyState(root), root);
  const changedRequirements = [];
  const changedWorkItems = [];
  if (typeof args.goal === 'string' && args.goal.trim()) state.goal = args.goal.trim().slice(0, 2000);

  const reqInputs = args.requirements === undefined ? [] : args.requirements;
  if (!Array.isArray(reqInputs)) throw new Error('requirements must be an array');
  for (const entry of reqInputs) {
    const obj = typeof entry === 'string' ? { text: entry } : entry;
    if (!obj || typeof obj !== 'object') throw new Error('requirement entry must be an object or string');
    const text = normalizeText(obj.text, 'requirement text');
    let req = obj.id ? state.requirements.find((r) => r.id === obj.id) : state.requirements.find((r) => r.status === 'active' && r.text === text);
    if (!req) {
      const id = normalizeId(obj.id, 'R', state, 'requirements', 'requirement', 'requirement');
      req = { id, text, version: 1, status: 'active', history: [], createdAt: nowIso(), updatedAt: nowIso(), source: meta.source || 'model' };
      state.requirements.push(req);
    } else if (obj.status === 'revoked') {
      if (req.status !== 'revoked') {
        req.history.push({ version: req.version, text: req.text, revokedAt: nowIso() });
        req.version += 1; req.status = 'revoked'; req.updatedAt = nowIso();
        changedRequirements.push(req.id);
      }
    } else if (req.text !== text) {
      req.history.push({ version: req.version, text: req.text, supersededAt: nowIso() });
      req.text = text; req.version += 1; req.status = 'active'; req.updatedAt = nowIso();
      changedRequirements.push(req.id);
    }
  }
  if (args.revokeRequirementIds !== undefined) {
    if (!Array.isArray(args.revokeRequirementIds)) throw new Error('revokeRequirementIds must be an array');
    for (const id of args.revokeRequirementIds) {
      const req = state.requirements.find((r) => r.id === id);
      if (!req) throw new Error(`unknown requirement: ${id}`);
      if (req.status !== 'revoked') {
        req.history.push({ version: req.version, text: req.text, revokedAt: nowIso() });
        req.version += 1; req.status = 'revoked'; req.updatedAt = nowIso();
        changedRequirements.push(req.id);
      }
    }
  }
  const itemInputs = args.workItems === undefined ? [] : args.workItems;
  if (!Array.isArray(itemInputs)) throw new Error('workItems must be an array');
  const idsInInput = new Set(itemInputs.map((x) => x?.id).filter(Boolean));
  for (const entry of itemInputs) {
    if (!entry || typeof entry !== 'object') throw new Error('workItems entries must be objects');
    const title = normalizeText(entry.title, 'workItem title', 500);
    let item = entry.id ? state.workItems.find((x) => x.id === entry.id) : null;
    const isNew = !item;
    if (!item) {
      const id = normalizeId(entry.id, 'W', state, 'workItems', 'workItem', 'workItem');
      item = {
        id, title, goal: typeof entry.goal === 'string' ? entry.goal.trim().slice(0, 2000) : '',
        status: 'open', requirementIds: [], dependsOn: [], paths: [], checks: [], unknowns: [], evidenceIds: [],
        revision: 1, createdAt: nowIso(), updatedAt: nowIso(),
      };
      state.workItems.push(item);
    }
    const before = JSON.stringify([item.goal, item.requirementIds, item.dependsOn, item.paths, item.checks]);
    if (entry.goal !== undefined) item.goal = typeof entry.goal === 'string' ? entry.goal.trim().slice(0, 2000) : '';
    if (entry.title !== undefined) item.title = title;
    if (entry.requirementIds !== undefined) {
      if (!Array.isArray(entry.requirementIds)) throw new Error('requirementIds must be an array');
      item.requirementIds = [...new Set(entry.requirementIds.map(String))];
    }
    if (entry.dependsOn !== undefined) {
      if (!Array.isArray(entry.dependsOn)) throw new Error('dependsOn must be an array');
      item.dependsOn = [...new Set(entry.dependsOn.map(String))];
    }
    if (entry.paths !== undefined) item.paths = normalizePaths(entry.paths, root);
    if (entry.checks !== undefined) {
      const previousChecks = new Map((item.checks || []).map((check) => [checkDefinitionKey(check), check]));
      item.checks = normalizeChecks(entry.checks, root).map((check) => {
        const prior = previousChecks.get(checkDefinitionKey(check));
        if (prior?.trust === 'trusted' && check.trust !== 'trusted') {
          return { ...check, trust: 'trusted', trustBasis: prior.trustBasis || 'user_approved', approvedAt: prior.approvedAt || nowIso(), approvedBy: prior.approvedBy || 'trusted_operator' };
        }
        return check;
      });
    }
    if (entry.unknowns !== undefined) {
      if (!Array.isArray(entry.unknowns) || entry.unknowns.some((x) => typeof x !== 'string')) throw new Error('unknowns must be an array of strings');
      item.unknowns = entry.unknowns.map((x) => x.trim().slice(0, 500)).filter(Boolean).slice(0, 20);
    }
    if (entry.status !== undefined) {
      if (!MUTABLE_STATUSES.has(entry.status)) throw new Error(`workItem status may only be ${[...MUTABLE_STATUSES].join('|')}; verified is produced by work_verify`);
      item.status = entry.status;
    }
    const after = JSON.stringify([item.goal, item.requirementIds, item.dependsOn, item.paths, item.checks]);
    if (!isNew && before !== after) {
      item.revision = (item.revision || 1) + 1;
      item.updatedAt = nowIso();
      if (item.status !== 'open' && item.status !== 'in_progress') item.status = 'stale';
      invalidateEvidence(state, item.id, 'work_item_spec_changed');
      changedWorkItems.push(item.id);
    } else if (isNew) {
      item.updatedAt = nowIso();
    }
  }
  for (const item of state.workItems) {
    for (const id of item.requirementIds) if (!state.requirements.some((r) => r.id === id)) throw new Error(`workItem ${item.id} references unknown requirement ${id}`);
    for (const id of item.dependsOn) {
      if (id === item.id) throw new Error(`workItem ${item.id} cannot depend on itself`);
      if (!state.workItems.some((x) => x.id === id)) throw new Error(`workItem ${item.id} depends on unknown workItem ${id}`);
    }
  }
  const dependencyGraph = refreshDependencyGraph(root, state);
  for (const id of changedRequirements) invalidateRequirementDependents(state, id, 'requirement_changed', dependencyGraph.inferredDependsOn);
  invalidateDependents(state, changedWorkItems, 'dependency_changed', dependencyGraph.inferredDependsOn);
  state.revision += 1;
  saveState(state, root, { storageRoot });
  appendEvent(storageRoot, root, 'work_plan_updated', { goal: state.goal, requirements: reqInputs.length, workItems: itemInputs.length, changedRequirements, changedWorkItems, inferredEdges: dependencyGraph.edges.length, inferredTestBindings: dependencyGraph.testBindings.length });
  return { status: 'updated', state, fresh, workingSet: buildWorkingSet(state) };
}

export function updateWorkItem(workspace, state, args = {}, meta = {}, { storageRoot = defaultStorageRoot() } = {}) {
  const root = canonicalWorkspace(workspace);
  if (!state) throw new Error('no task state; call work_plan first');
  state = ensureStateShape(state, root);
  if (args.workItemId !== undefined) {
    const item = state.workItems.find((x) => x.id === args.workItemId);
    if (!item) throw new Error(`unknown workItem: ${args.workItemId}`);
    if (args.status !== undefined) {
      if (!MUTABLE_STATUSES.has(args.status)) throw new Error(`workItem status may only be ${[...MUTABLE_STATUSES].join('|')}; verified is produced by work_verify`);
      if (item.status === 'verified' && args.status !== 'verified') {
        invalidateEvidence(state, item.id, `status_changed_to_${args.status}`);
      }
      item.status = args.status;
    }
    if (args.unknowns !== undefined) {
      if (!Array.isArray(args.unknowns) || args.unknowns.some((x) => typeof x !== 'string')) throw new Error('unknowns must be an array of strings');
      item.unknowns = args.unknowns.map((x) => x.trim().slice(0, 500)).filter(Boolean).slice(0, 20);
    }
    if (typeof args.note === 'string' && args.note.trim()) item.note = args.note.trim().slice(0, 1000);
    item.updatedAt = nowIso();
  }
  if (args.revokeRequirementIds !== undefined) {
    if (!Array.isArray(args.revokeRequirementIds)) throw new Error('revokeRequirementIds must be an array');
    for (const id of args.revokeRequirementIds) {
      const req = state.requirements.find((r) => r.id === id);
      if (!req) throw new Error(`unknown requirement: ${id}`);
      if (req.status !== 'revoked') {
        req.history.push({ version: req.version, text: req.text, revokedAt: nowIso() });
        req.version += 1; req.status = 'revoked'; req.updatedAt = nowIso();
        const graph = refreshDependencyGraph(root, state);
        invalidateRequirementDependents(state, req.id, 'requirement_revoked', graph.inferredDependsOn);
      }
    }
  }
  state.revision += 1;
  saveState(state, root, { storageRoot });
  appendEvent(storageRoot, root, 'work_item_updated', { workItemId: args.workItemId || null, revoked: args.revokeRequirementIds || [] });
  return { status: 'updated', state, workingSet: buildWorkingSet(state) };
}

export function approveWorkItemChecks(workspace, state, args = {}, meta = {}, { storageRoot = defaultStorageRoot() } = {}) {
  const root = canonicalWorkspace(workspace);
  if (!state) throw new Error('no task state; call work_plan first');
  state = ensureStateShape(state, root);
  const selected = Array.isArray(args.workItemIds) && args.workItemIds.length ? new Set(args.workItemIds) : null;
  const checkIds = Array.isArray(args.checkIds) && args.checkIds.length ? new Set(args.checkIds) : null;
  const changedWorkItems = [];
  for (const item of state.workItems) {
    if (selected && !selected.has(item.id)) continue;
    let changed = false;
    for (const check of item.checks) {
      if (checkIds && !checkIds.has(check.id)) continue;
      if (check.trust !== 'trusted') {
        check.trust = 'trusted';
        check.trustBasis = 'user_approved';
        check.approvedAt = nowIso();
        check.approvedBy = typeof meta.actor === 'string' && meta.actor.trim() ? meta.actor.trim() : 'trusted_host_ui';
        changed = true;
      }
    }
    if (changed) {
      item.revision += 1;
      invalidateEvidence(state, item.id, 'check_oracle_approved');
      if (['verified', 'implemented', 'unverifiable', 'blocked'].includes(item.status)) item.status = 'stale';
      item.updatedAt = nowIso();
      changedWorkItems.push(item.id);
    }
  }
  state.revision += 1;
  saveState(state, root, { storageRoot });
  appendEvent(storageRoot, root, 'work_checks_approved', { workItemIds: changedWorkItems, actor: meta.actor || 'trusted_host' });
  return { status: 'approved', changedWorkItems, state, workingSet: buildWorkingSet(state) };
}

export function evidenceStatusFor(state, item, manifest = null) {
  const current = [...state.evidence].reverse().find((e) => e.workItemId === item.id && !e.invalidatedAt);
  if (!current) return item.status === 'verified' ? 'missing_current_evidence' : 'none';
  if (current.workItemRevision !== item.revision) return 'revision_changed';
  if (current.checkFingerprint !== checkFingerprint(item)) return 'check_changed';
  if (current.status !== 'passed') return 'failed';
  if (manifest && current.artifactManifestHash !== manifest.hash) return 'artifact_changed';
  return 'current_pass';
}

export function workingStateSummary(workspace, state, { hash = true } = {}) {
  if (!state) return { goal: '', counts: { requirements: 0, workItems: 0, evidence: 0 }, items: [] };
  const root = canonicalWorkspace(workspace);
  const counts = {
    requirements: state.requirements.filter((r) => r.status === 'active').length,
    requirementsRevoked: state.requirements.filter((r) => r.status === 'revoked').length,
    workItems: state.workItems.length,
    verified: state.workItems.filter((w) => w.status === 'verified').length,
    stale: state.workItems.filter((w) => w.status === 'stale').length,
    evidence: state.evidence.length,
  };
  const items = state.workItems.map((item) => {
    const manifest = hash ? artifactManifest(root, artifactPathsForItem(root, item)) : null;
    const trustedChecks = item.checks.filter((c) => c.trust === 'trusted').length;
    const proposedChecks = item.checks.length - trustedChecks;
    return { id: item.id, title: item.title, status: item.status, revision: item.revision, requirementIds: item.requirementIds, dependsOn: item.dependsOn, inferredDependsOn: item.inferredDependsOn || [], inferredTestPaths: item.inferredTestPaths || [], paths: item.paths, checkCount: item.checks.length, trustedChecks, proposedChecks, needsCheckApproval: proposedChecks > 0, unknowns: item.unknowns, evidenceStatus: evidenceStatusFor(state, item, manifest) };
  });
  const inferredEdges = state.workItems.reduce((sum, item) => sum + (item.inferredDependsOn?.length || 0), 0);
  const inferredTests = state.workItems.reduce((sum, item) => sum + (item.inferredTestPaths?.length || 0), 0);
  counts.inferredEdges = inferredEdges;
  counts.inferredTestBindings = inferredTests;
  return { goal: state.goal, counts, items };
}

export function estimateTokens(text) {
  const value = String(text || '');
  const cjk = (value.match(/[\u3400-\u9fff]/gu) || []).length;
  return cjk + Math.ceil((value.length - cjk) / 4);
}

export function buildWorkingSet(state, { maxChars = 1600, maxTokens = 420 } = {}) {
  if (!state || (!state.goal && !state.workItems.length && !state.requirements.length)) return '';
  const priority = { stale: 0, blocked: 1, in_progress: 2, implemented: 3, open: 4, unverifiable: 5, verified: 6 };
  const items = [...state.workItems].sort((a, b) => (priority[a.status] ?? 9) - (priority[b.status] ?? 9) || a.id.localeCompare(b.id));
  const shown = items.slice(0, 6);
  const lines = ['[DSH Context Runtime｜工作集]'];
  const clip = (text, n) => { const s = String(text || '').replace(/\s+/gu, ' ').trim(); return s.length > n ? `${s.slice(0, n)}…` : s; };
  if (state.goal) lines.push(`目标：${clip(state.goal, 180)}`);
  lines.push(`工作项：${items.length} 条${items.length > shown.length ? `（优先显示 ${shown.length} 条）` : ''}`);
  for (const item of shown) {
    const reqs = item.requirementIds.length ? ` 需求:${item.requirementIds.join(',')}` : '';
    const explicitDeps = item.dependsOn || [];
    const inferredDeps = (item.inferredDependsOn || []).filter((id) => !explicitDeps.includes(id));
    const deps = explicitDeps.length || inferredDeps.length ? ` 依赖:${[...explicitDeps, ...inferredDeps].join(',')}${inferredDeps.length ? '(自动)' : ''}` : '';
    const unknown = item.unknowns.length ? ` 未决:${clip(item.unknowns[0], 55)}` : '';
    const unapproved = item.checks.some((c) => c.trust !== 'trusted') ? ' 待确认检查' : '';
    lines.push(`- ${item.id} [${item.status}] ${clip(item.title, 90)}${reqs}${deps}${unapproved}${unknown}`);
  }
  const shownReqIds = new Set(shown.flatMap((x) => x.requirementIds));
  const activeReqs = state.requirements.filter((r) => r.status === 'active' && (shownReqIds.size === 0 || shownReqIds.has(r.id)));
  const reqShown = activeReqs.slice(0, 6);
  if (reqShown.length) {
    lines.push('生效要求：');
    for (const req of reqShown) lines.push(`- ${req.id} v${req.version}: ${clip(req.text, 110)}`);
  }
  const stale = state.workItems.filter((x) => x.status === 'stale' || x.status === 'blocked').map((x) => x.id);
  if (stale.length) lines.push(`需要先处理：${stale.slice(0, 8).join(', ')}`);
  lines.push(`证据/详情：work_state（当前证据状态以 runtime 记录为准）；大型工具结果用 context_read 回读原文。`);
  const kept = [];
  for (const line of lines) {
    const candidate = [...kept, line].join('\n');
    if (candidate.length > maxChars || estimateTokens(candidate) > maxTokens) break;
    kept.push(line);
  }
  if (!kept.includes(lines[0])) kept.unshift(lines[0]);
  let text = kept.join('\n');
  if (text.length > maxChars) text = text.slice(0, maxChars);
  return text;
}

export function invalidateDependentsOf(state, ids, reason, inferredMap = null) { invalidateDependents(state, ids, reason, inferredMap); }
