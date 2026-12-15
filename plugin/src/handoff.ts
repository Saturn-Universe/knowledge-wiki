import { randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { digest, Store } from './store.js';
import { fail, WikiError } from './types.js';

export const handoff = z.strictObject({
  path: z.string().min(1).max(1024),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

// Called under the Wiki writer lock. Never accept a destination from the caller.
export function importMarkdown(workspace: string, directory: string, store: Store, input: z.infer<typeof handoff>) {
  const prefix = directory + '/';
  const parts = input.path.slice(prefix.length).split('/');
  if (!input.path.startsWith(prefix) || parts.length !== 2 || !parts[1].endsWith('.md')) {
    fail('E_PATH_INVALID', `Expected ${prefix}<event>/<file>.md in the workspace.`);
  }
  const source = new Store(workspace).resolve(input.path);
  let bytes: Buffer;
  try {
    const info = statSync(source);
    if (!info.isFile() || info.size > 8 * 1024 * 1024) fail('E_RAW_TEXT', 'Expected Markdown up to 8 MiB.');
    bytes = readFileSync(source);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') fail('E_NOT_FOUND', 'Local export missing from this workspace.');
    throw error;
  }
  return importDocument(store, bytes, input.sha256, 'raw/ctf/' + parts.join('/'));
}

export const artifactInput = z.strictObject({ id: z.string().regex(/^sx1\.\d{5,6}\.[0-9a-f]{64}$/) });

// A generated report can be hundreds of bytes long without a single observation.
// Check only the producer's envelope. A short note or arbitrary Markdown is valid.
function emptyReport(text: string) {
  const source = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!source.startsWith('---\n')) return false;
  const end = source.indexOf('\n---\n', 4);
  if (end < 0 || !/^source_type:[ \t]*["']?ctf-writeup["']?[ \t]*$/m.test(source.slice(4, end))) return false;
  let header = true;
  for (const line of source.slice(end + 5).split('\n')) {
    const value = line.trim();
    if (!value) continue;
    if (header && (/^#\s/.test(value) || /^- (Event|Category|Status|Points|ElapsedMs|ExportedAt):/.test(value))) continue;
    header = false;
    if (/^## (Methodology Summary|Verified Facts|Inferred Facts|Falsified Hypotheses & Pitfalls|Verified & Open Hypotheses)$/.test(value)) continue;
    if (value !== '- (none recorded)') return false;
  }
  return true;
}

export function importDocument(store: Store, bytes: Buffer, sha256: string, ref = 'raw/imports/' + sha256 + '.md') {
  if (bytes.length > 8 * 1024 * 1024 || digest(bytes) !== sha256) fail('E_SOURCE_CHANGED', 'Export changed. Request a fresh export receipt.');
  const text = bytes.toString('utf8');
  if (bytes.includes(0) || !Buffer.from(text).equals(bytes) || !text.trim()) {
    fail('E_RAW_TEXT', 'Expected non-empty UTF-8 Markdown.');
  }
  if (emptyReport(text)) fail('E_RAW_TEXT', 'Report has no recorded content. Check the source session before exporting again.');
  const verify = () => {
    const file = store.raw(ref);
    if (file.sha256 !== sha256) fail('E_SOURCE_CONFLICT', 'Different content already exists. Export under a new event name.');
    return file.path;
  };
  try { return verify(); }
  catch (error) {
    if (!(error instanceof WikiError && error.code === 'E_NOT_FOUND')) throw error;
  }
  const destination = store.resolve(ref);
  mkdirSync(path.dirname(destination), { recursive: true });
  const temp = store.resolve(`.import-${randomUUID()}.tmp`);
  writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600, flush: true });
  try { linkSync(temp, destination); }
  finally { unlinkSync(temp); }
  return verify();
}
