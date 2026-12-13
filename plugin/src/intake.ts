import path from 'node:path';
import { byPath, canonical, frontmatter } from './store.js';
import type { Store } from './store.js';
import { lines, WikiError } from './types.js';
import type { Manifest, ManifestFile, RawFile } from './types.js';

const locks = /(?:^|\/)(?:[^/]+\.lock(?:\.json)?|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml)$/i;
const logLine = /^(?:\[?\d{4}-\d{2}-\d{2}[T\s]|\[(?:info|warn|error|debug)\]|(?:INFO|WARN|ERROR|DEBUG)\s|\d{1,3}(?:\.\d{1,3}){3} \S+ \S+ \[)/;

function summarizeRaw(text: string): string {
  const parts: string[] = [];
  let body = text;
  if (/^(?:\uFEFF)?---\r?\n/.test(text)) {
    try {
      const parsed = frontmatter(text);
      body = parsed.body;
      if (parsed.data && typeof parsed.data === 'object') {
        const meta = parsed.data as Record<string, unknown>;
        for (const key of ['title', 'category', 'event', 'status', 'source_type']) {
          const value = meta[key];
          if (typeof value === 'string' && value.trim()) parts.push(`${key}=${value.trim()}`);
        }
      }
    } catch {
      // Ignore malformed frontmatter in arbitrary raw docs and fall back to headings/first line.
    }
  }
  const bodyLines = lines(body).map(row => row.trim()).filter(Boolean);
  const heading = bodyLines.find(row => /^#{1,3}\s+/.test(row));
  if (heading) parts.push(heading.replace(/^#{1,3}\s+/, ''));
  const firstText = bodyLines.find(row => row !== heading && !/^[-*]\s+[A-Za-z]+:/.test(row));
  if (firstText && parts.join(' | ').length < 180) parts.push(firstText);
  const combined = parts.join(' | ').replace(/\s+/gu, ' ').trim();
  return combined.length > 220 ? `${combined.slice(0, 219)}…` : combined;
}

export function inspectRaw(store: Store, filename: string): { file?: RawFile; skip?: string } {
  try {
    const file = store.raw(filename);
    const rows = lines(file.text).map(row => row.trim()).filter(Boolean);
    if (locks.test(filename)) return { file, skip: 'lock-file' };
    if (!rows.length) return { file, skip: 'blank' };
    if (rows.every(row => logLine.test(row))) return { file, skip: 'routine-log' };
    return { file };
  } catch (error) {
    if (error instanceof WikiError && error.code === 'E_RAW_TEXT') return { skip: 'non-text' };
    throw error;
  }
}

export function prepareBatches(
  store: Store, previous: Manifest, aliases: Record<string, string>,
  options: { selectedPath?: string; force?: boolean; entities_by_path?: Record<string, string[]>; trust_by_path?: Record<string, ManifestFile['trust_tier']> },
  now: Date,
) {
  const files = new Map(previous.files.map(file => [file.path, file]));
  const changed: RawFile[] = [];
  const missing = new Set<string>(options.selectedPath ? [] : files.keys());
  const unchanged: string[] = [];
  const skipped: { path: string; status: 'SKIP'; reason: string }[] = [];
  const tasks: {
    path: string; sha256: string; trust_tier: ManifestFile['trust_tier']; exclusive_slugs: string[];
    bytes: number; total_lines: number; preview: string;
  }[] = [];
  for (const filename of options.selectedPath ? [options.selectedPath] : store.rawPaths()) {
    missing.delete(filename);
    const { file, skip } = inspectRaw(store, filename);
    if (skip) skipped.push({ path: filename, status: 'SKIP', reason: skip });
    if (!file) continue;
    const old = files.get(filename);
    const trust = Object.hasOwn(options.trust_by_path ?? {}, filename)
      ? options.trust_by_path![filename] : old?.trust_tier ??
        (/(?:^|\/)primary\//i.test(filename) ? 'primary' :
          /(?:^|\/)secondary\//i.test(filename) ? 'secondary' : 'unverified');
    const same = old?.sha256 === file.sha256 && old.trust_tier === trust && old.skip === skip;
    if (!same) files.set(filename, {
      path: filename, sha256: file.sha256, trust_tier: trust, ingested_at: now.toISOString(),
      ...(skip ? { skip } : {}),
    });
    if (same && !options.force) {
      if (!skip) unchanged.push(filename);
      continue;
    }
    if (skip) continue;
    changed.push(file);
    const supplied = Object.hasOwn(options.entities_by_path ?? {}, filename) ? options.entities_by_path![filename] : [];
    tasks.push({
      path: filename, sha256: file.sha256, trust_tier: trust,
      exclusive_slugs: [...new Set(supplied.map(value => canonical(value, aliases)))].sort(byPath),
      bytes: Buffer.byteLength(file.text, 'utf8'),
      total_lines: lines(file.text).length,
      preview: summarizeRaw(file.text),
    });
  }

  // Merge transitive overlaps so a canonical entity belongs to only one worker.
  type Group = { documents: typeof tasks; slugs: Set<string> };
  const ownership = new Map<string, Group>();
  const groups = new Set<Group>();
  const serial: typeof tasks = [];
  for (const task of tasks) {
    if (!task.exclusive_slugs.length) {
      serial.push(task);
      continue;
    }
    const group: Group = { documents: [task], slugs: new Set(task.exclusive_slugs) };
    const overlaps = new Set(task.exclusive_slugs.map(value => ownership.get(value)).filter(value => value !== undefined));
    for (const existing of overlaps) {
      group.documents.push(...existing.documents);
      for (const value of existing.slugs) group.slugs.add(value);
      groups.delete(existing);
    }
    for (const value of group.slugs) ownership.set(value, group);
    groups.add(group);
  }
  const batches = [...groups].map(group => ({
    parallel: true,
    exclusive_slugs: [...group.slugs].sort(byPath),
    documents: group.documents.sort((a, b) => byPath(a.path, b.path)),
  })).sort((a, b) => byPath(a.documents[0].path, b.documents[0].path));
  for (const task of serial) batches.push({ parallel: false, exclusive_slugs: [], documents: [task] });
  const manifest: Manifest = { version: 1, files: [...files.values()].sort((a, b) => byPath(a.path, b.path)) };
  return { manifest, changed, missing: [...missing], unchanged, skipped, batches };
}

export const rawTitle = (filename: string) => path.posix.basename(filename);
