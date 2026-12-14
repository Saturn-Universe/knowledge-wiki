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

export function importDocument(store: Store, bytes: Buffer, sha256: string, ref = 'raw/imports/' + sha256 + '.md') {
  if (bytes.length > 8 * 1024 * 1024 || digest(bytes) !== sha256) fail('E_SOURCE_CHANGED', 'Export changed. Request a fresh export receipt.');
  if (bytes.includes(0) || !Buffer.from(bytes.toString('utf8')).equals(bytes) || !bytes.toString('utf8').trim()) {
    fail('E_RAW_TEXT', 'Expected non-empty UTF-8 Markdown.');
  }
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
