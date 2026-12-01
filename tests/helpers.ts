import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach } from 'vitest';
import { Wiki } from '../plugin/src/tools.js';
import type { EntryInput } from '../plugin/src/types.js';

export const projectRoot = fileURLToPath(new URL('..', import.meta.url));
export const exampleSource = 'raw/primary/nginx.md';
export const exampleQuote = 'Nginx keeps upstream connections open for 60 seconds.';
export const firstDay = '2025-03-01';
const workspaces: string[] = [];

export function workspace() {
  const root = mkdtempSync(path.join(tmpdir(), 'knowledge-wiki-'));
  workspaces.push(root);
  return root;
}

afterEach(() => {
  for (const directory of workspaces.splice(0)) rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
});

export async function wikiFixture(config: Record<string, unknown> = {}, forceFallback = false) {
  let now = new Date(`${firstDay}T00:00:00Z`);
  const root = workspace();
  const wiki = new Wiki(root, config, {
    forceFallback, now: () => now, defaultTemplate: path.join(projectRoot, 'templates', 'default-schema.md'),
  });
  await wiki.run('wiki_init', {});
  mkdirSync(wiki.store.resolve('raw/primary'));
  wiki.store.write(exampleSource, `# Nginx proxy\n${exampleQuote}\nA reload applies the new setting.\n`);
  return { wiki, root, store: wiki.store, setDate: (value: string) => { now = new Date(value); } };
}

export function fact(overrides: Partial<EntryInput> = {}): EntryInput {
  return {
    id: 'F-01', claim: exampleQuote, valid_from: firstDay, valid_to: null,
    source_ref: exampleSource + '#L2', as_of: firstDay, evidence_quote: exampleQuote,
    ...overrides,
  };
}

export function page(overrides: Record<string, unknown> = {}) {
  return {
    slug: 'nginx', title: 'Nginx proxy', type: 'entity', tags: ['configuration'],
    entries: [fact()], ...overrides,
  };
}
