import fs from 'node:fs';
import path from 'node:path';

const SKIP_NAMES = new Set(['.git', 'node_modules', '.dsh-context-runtime', '__pycache__', '.pytest_cache', '.DS_Store']);
const TEST_ROOT = /^(?:tests?|__tests__|specs?)\//iu;
const JS_EXT = ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json'];

function relInside(root, target) {
  const rel = path.relative(root, target);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}
function walkFiles(root, base = '') {
  const out = [];
  const start = path.resolve(root, base);
  if (!fs.existsSync(start)) return out;
  const stat = fs.statSync(start);
  if (stat.isFile()) return [path.relative(root, start).replaceAll('\\', '/')];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_NAMES.has(entry.name)) continue;
      const absolute = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(absolute);
      else if (entry.isFile()) out.push(path.relative(root, absolute).replaceAll('\\', '/'));
    }
  }
  walk(start);
  return out;
}
function resolveCandidate(root, fromRel, spec) {
  const baseDir = path.dirname(path.resolve(root, fromRel));
  const bases = [];
  if (spec.startsWith('.')) bases.push(path.resolve(baseDir, spec));
  else if (spec.startsWith('/')) bases.push(path.resolve(root, spec.slice(1)));
  else return null;
  for (const base of bases) {
    const candidates = [base, ...JS_EXT.map((ext) => `${base}${ext}`), ...JS_EXT.map((ext) => path.join(base, `index${ext}`)), `${base}.py`, path.join(base, '__init__.py')];
    for (const candidate of candidates) {
      if (relInside(root, candidate) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return path.relative(root, candidate).replaceAll('\\', '/');
    }
  }
  return null;
}
function resolvePythonModule(root, fromRel, dots, module) {
  let base = dots ? path.dirname(path.resolve(root, fromRel)) : path.resolve(root);
  if (dots) for (let i = 1; i < dots.length; i += 1) base = path.dirname(base);
  const suffix = module ? module.split('.').join(path.sep) : '';
  const target = path.resolve(base, suffix);
  for (const candidate of [`${target}.py`, path.join(target, '__init__.py')]) {
    if (relInside(root, candidate) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return path.relative(root, candidate).replaceAll('\\', '/');
  }
  return null;
}
export function extractLocalImports(root, rel) {
  let text;
  try { text = fs.readFileSync(path.resolve(root, rel), 'utf8'); } catch { return []; }
  const found = new Set();
  if (/\.(?:[cm]?[jt]sx?)$/iu.test(rel)) {
    const re = /(?:from\s+|require\s*\(\s*|import\s*\(\s*)['"]([^'"]+)['"]/gu;
    let match;
    while ((match = re.exec(text))) {
      const resolved = resolveCandidate(root, rel, match[1]);
      if (resolved && resolved !== rel) found.add(resolved);
    }
  }
  if (/\.py$/iu.test(rel)) {
    for (const rawLine of text.split(/\r?\n/u)) {
      const line = rawLine.trim();
      let match = /^from\s+(\.+)([A-Za-z0-9_.]*)\s+import\b/u.exec(line);
      if (match) {
        const resolved = resolvePythonModule(root, rel, match[1], match[2]);
        if (resolved && resolved !== rel) found.add(resolved);
        continue;
      }
      match = /^from\s+([A-Za-z0-9_.]+)\s+import\b/u.exec(line);
      if (match) {
        const resolved = resolvePythonModule(root, rel, '', match[1]);
        if (resolved && resolved !== rel) found.add(resolved);
        continue;
      }
      match = /^import\s+([A-Za-z0-9_.]+)/u.exec(line);
      if (match) {
        const resolved = resolvePythonModule(root, rel, '', match[1]);
        if (resolved && resolved !== rel) found.add(resolved);
      }
    }
  }
  return [...found].sort();
}

export function discoverDependencyGraph(root, state) {
  const canonicalRoot = fs.realpathSync.native(path.resolve(root));
  const ownership = new Map();
  const itemFiles = new Map();
  for (const item of state.workItems || []) {
    const files = new Set();
    for (const rel of item.paths || []) for (const file of walkFiles(canonicalRoot, rel)) files.add(file);
    itemFiles.set(item.id, files);
    for (const file of files) {
      if (!ownership.has(file)) ownership.set(file, new Set());
      ownership.get(file).add(item.id);
    }
  }
  const inferredDependsOn = new Map((state.workItems || []).map((item) => [item.id, new Set()]));
  const inferredTestPaths = new Map((state.workItems || []).map((item) => [item.id, new Set()]));
  const edges = [];
  for (const [itemId, files] of itemFiles) {
    for (const file of files) {
      for (const target of extractLocalImports(canonicalRoot, file)) {
        for (const owner of ownership.get(target) || []) {
          if (owner === itemId) continue;
          if (!inferredDependsOn.get(itemId).has(owner)) {
            inferredDependsOn.get(itemId).add(owner);
            edges.push({ from: itemId, to: owner, basis: 'local_import', evidence: `${file} -> ${target}` });
          }
        }
      }
    }
  }
  // Tests are read-only oracle inputs for work items whose source files they import.
  const testFiles = walkFiles(canonicalRoot, '.').filter((rel) => TEST_ROOT.test(rel));
  const testBindings = [];
  for (const testFile of testFiles) {
    for (const target of extractLocalImports(canonicalRoot, testFile)) {
      for (const owner of ownership.get(target) || []) {
        if (inferredTestPaths.get(owner).has(testFile)) continue;
        inferredTestPaths.get(owner).add(testFile);
        testBindings.push({ workItemId: owner, test: testFile, source: target, basis: 'test_import' });
      }
    }
  }
  return {
    inferredDependsOn: new Map([...inferredDependsOn].map(([id, set]) => [id, [...set].sort()])),
    inferredTestPaths: new Map([...inferredTestPaths].map(([id, set]) => [id, [...set].sort()])),
    edges, testBindings,
  };
}
