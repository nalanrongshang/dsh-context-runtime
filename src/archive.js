import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const MAX_STORE_BYTES = 8 * 1024 * 1024;
const DEFAULT_ARCHIVE_BYTES = 64 * 1024 * 1024;
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
function keyFor(root) { return sha256(root.toLowerCase()).slice(0, 24); }
function dirFor(storageRoot, root) { return path.join(storageRoot, 'observations', keyFor(root)); }
function fileFor(storageRoot, root, ref) { return path.join(dirFor(storageRoot, root), `${ref}.json`); }
function inside(root, target) {
  const rel = path.relative(root, target);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}
function lineIndex(text) {
  const lines = text.split(/\r?\n/u);
  const outline = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line) continue;
    // Deliberately do not treat arbitrary "KEY: value" lines as headings: large
    // logs are full of hashes and metadata, and an outline flooded by them is
    // worse than no outline. Prefer explicit sections and error markers.
    if (/^#{1,6}\s+/u.test(line) || /^\[[^\]]+\]/u.test(line)
      || /^(?:ERROR|WARN(?:ING)?|FAIL(?:ED)?|FATAL|SUMMARY|RESULT|SECTION|STAGE|STEP|PHASE)\b/u.test(line)
      || /^[A-Z][A-Z0-9 _./-]{4,}$/u.test(line)) {
      outline.push(`L${index + 1}: ${line.slice(0, 160)}`);
      if (outline.length >= 12) break;
    }
  }
  return { lines, outline };
}
export function observationCapsule(ref, tool, text) {
  const { lines, outline } = lineIndex(text);
  const preview = lines.map((line) => line.trim()).filter(Boolean).slice(0, 3).join(' ').slice(0, 240);
  const body = [
    '[大型工具结果已外置 · 不是完整原文]',
    `工具：${tool || 'unknown'}`,
    `大小：${text.length} 字符 / ${lines.length} 行`,
    `引用：${ref}`,
  ];
  if (outline.length) body.push('目录：', ...outline.map((line) => `- ${line}`));
  if (preview) body.push(`开头：${preview}${preview.length >= 240 ? '…' : ''}`);
  body.push("需要精确内容时调用 context_read：op='grep' 查关键词，op='lines' 读指定行段，op='read' 读字符片段。不要把目录/预览当成完整原文。");
  return body.join('\n');
}
export function archiveObservation(storageRoot, root, tool, text, { maxBytes = DEFAULT_ARCHIVE_BYTES } = {}) {
  if (typeof text !== 'string' || Buffer.byteLength(text) < 3000 || Buffer.byteLength(text) > MAX_STORE_BYTES) return null;
  const ref = `ctx_${sha256(`${root}\0${tool || ''}\0${text}`).slice(0, 24)}`;
  const file = fileFor(storageRoot, root, ref);
  const dir = dirFor(storageRoot, root);
  if (!inside(path.resolve(storageRoot, 'observations'), path.resolve(file))) throw new Error('archive path escaped');
  fs.mkdirSync(dir, { recursive: true });
  const bytes = Buffer.byteLength(text);
  const lines = text.split(/\r?\n/u).length;
  if (fs.existsSync(file)) {
    try {
      const existing = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (existing?.schema === 'dsh-context-runtime-observation/v1' && existing.ref === ref && existing.rootKey === keyFor(root) && existing.text === text) {
        return { ref, bytes: existing.bytes, lines: existing.lines, capsule: observationCapsule(ref, tool, text) };
      }
    } catch {}
  }
  // Bound the per-workspace archive without letting one large output evict itself.
  if (bytes > maxBytes) return null;
  let used = bytes;
  const files = fs.readdirSync(dir).filter((name) => /^ctx_[a-f0-9]{24}\.json$/u.test(name)).map((name) => {
    const full = path.join(dir, name);
    try { const st = fs.statSync(full); return { full, size: st.size, mtimeMs: st.mtimeMs }; } catch { return null; }
  }).filter(Boolean).sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const entry of files) {
    if (used + entry.size <= maxBytes) break;
    if (entry.full === file) continue;
    try { fs.rmSync(entry.full, { force: true }); } catch {}
  }
  const record = { schema: 'dsh-context-runtime-observation/v1', ref, rootKey: keyFor(root), tool: tool || 'unknown', bytes, lines, text, createdAt: new Date().toISOString() };
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(record)}\n`, 'utf8');
  fs.renameSync(temp, file);
  return { ref, bytes: record.bytes, lines: record.lines, capsule: observationCapsule(ref, tool, text) };
}
export function readObservation(storageRoot, root, args = {}) {
  const ref = String(args.ref || '');
  if (!/^ctx_[a-f0-9]{24}$/u.test(ref)) throw new Error('invalid observation reference');
  const file = fileFor(storageRoot, root, ref);
  if (!inside(path.resolve(storageRoot, 'observations'), path.resolve(file))) throw new Error('observation path escaped');
  let record;
  try { record = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { throw new Error('observation not found in this workspace'); }
  if (record.schema !== 'dsh-context-runtime-observation/v1' || record.ref !== ref || record.rootKey !== keyFor(root)) throw new Error('observation belongs to another workspace');
  const text = record.text;
  const lines = text.split(/\r?\n/u);
  const op = args.op || 'read';
  if (op === 'grep') {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (!query) throw new Error("context_read op='grep' requires query");
    const needle = query.toLowerCase();
    const matches = [];
    for (let i = 0; i < lines.length && matches.length < 20; i += 1) {
      if (lines[i].toLowerCase().includes(needle)) matches.push({ line: i + 1, text: lines[i].slice(0, 500) });
    }
    return JSON.stringify({ ref, source: record.tool, op, query, totalLines: lines.length, matches, truncated: lines.some((line, i) => i >= 0 && line.toLowerCase().includes(needle)) && matches.length >= 20 });
  }
  if (op === 'lines') {
    const start = Math.max(1, Number.isInteger(args.start) ? args.start : 1);
    const end = Math.min(lines.length, Number.isInteger(args.end) ? args.end : Math.min(lines.length, start + 59));
    if (start > lines.length || end < start) throw new Error('invalid line range');
    const selected = lines.slice(start - 1, end).map((line, i) => `${start + i}: ${line}`).join('\n').slice(0, 5000);
    return JSON.stringify({ ref, source: record.tool, op, start, end, totalLines: lines.length, text: selected });
  }
  if (op === 'read') {
    const offset = Math.max(0, Number.isInteger(args.offset) ? args.offset : 0);
    const limit = Math.max(1, Math.min(5000, Number.isInteger(args.limit) ? args.limit : 4000));
    if (offset > text.length) throw new Error('offset out of range');
    const chunk = text.slice(offset, offset + limit);
    return JSON.stringify({ ref, source: record.tool, op, offset, nextOffset: offset + chunk.length < text.length ? offset + chunk.length : null, totalChars: text.length, text: chunk });
  }
  throw new Error("context_read op must be 'grep' | 'lines' | 'read'");
}
