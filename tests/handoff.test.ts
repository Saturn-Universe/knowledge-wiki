import { existsSync, linkSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { lintPage } from '../plugin/src/lint.js';
import { digest, Store } from '../plugin/src/store.js';
import { Wiki } from '../plugin/src/tools.js';
import { exampleSource, wikiFixture, workspace } from './helpers.js';

it('verifies a typed Markdown import and deduplicates after reopening the Wiki', async () => {
  const { root, wiki, store } = await wikiFixture();
  const input = { id: 'sx1.24000.' + 'c'.repeat(64) };
  const bytes = Buffer.from('# Build notes\nReady for review.');
  const sha256 = digest(bytes);
  const source_ref = 'raw/imports/' + sha256 + '.md';
  const document = { bytes, sha256 };
  await expect(wiki.run('wiki_import_artifact', input, undefined, [], document)).resolves.toMatchObject({ source_ref });
  expect(store.read(source_ref)).toBe(bytes.toString());
  const restarted = new Wiki(root, {});
  await expect(restarted.run('wiki_import_artifact', input, undefined, [], document)).resolves.toMatchObject({ source_ref, unchanged: [source_ref] });
  await expect(restarted.run('wiki_import_artifact', input, undefined, [], { bytes: Buffer.from('changed'), sha256 })).rejects.toMatchObject({ code: 'E_SOURCE_CHANGED' });
  await expect(restarted.run('wiki_import_artifact', input)).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
});

const ref = 'raw/ctf/demo/report.md';
const content = '# Example\nSpecificMarker';
const receipt = { path: '.saturn-wiki/' + ref, sha256: digest(content) };

it('rejects a placeholder before writing the source, manifest or search index through either route', async () => {
  const { root, wiki, store } = await wikiFixture({ wikiRoot: workspace() });
  const text = ['---', 'source_type: "ctf-writeup"', '---', '# Example', '- Event: test', '- Status: queued',
    '## Verified Facts', '- (none recorded)', '## Falsified Hypotheses & Pitfalls', '- (none recorded)', ''].join('\r\n');
  const sha256 = digest(text);
  const before = store.manifest();
  const id = 'sx1.24000.' + 'd'.repeat(64);
  const local = new Store(root);
  local.write(receipt.path, text);
  await expect(wiki.run('wiki_import_raw', { path: receipt.path, sha256 })).rejects.toMatchObject({ code: 'E_RAW_TEXT' });
  await expect(wiki.run('wiki_import_artifact', { id }, undefined, [], { bytes: Buffer.from(text), sha256 })).rejects.toMatchObject({ code: 'E_RAW_TEXT' });
  expect(store.manifest()).toEqual(before);
  expect(store.read(ref)).toBeUndefined();
  expect(store.read('raw/imports/' + sha256 + '.md')).toBeUndefined();
  const valid = text + '\n## Methodology Summary\nReviewed.';
  const note = Buffer.from(text + '\n## Methodology Summary\n- Status: manually reviewed');
  await expect(wiki.run('wiki_import_artifact', { id }, undefined, [], { bytes: note, sha256: digest(note) }))
    .resolves.toMatchObject({ source_ref: 'raw/imports/' + digest(note) + '.md' });
  local.write(receipt.path, valid);
  await expect(wiki.run('wiki_import_raw', { path: receipt.path, sha256: digest(valid) })).resolves.toMatchObject({ source_ref: ref });
});

it('imports and traces only the requested local source across roots, including retry', async () => {
  const wikiRoot = workspace();
  const { root, wiki, store } = await wikiFixture({ wikiRoot });
  const local = new Store(root);
  local.write(receipt.path, content);
  await wiki.run('wiki_prepare_batches', {});
  await expect(wiki.run('wiki_trace', { source_ref: ref })).rejects.toThrow(/wiki_import_raw/);
  await expect(wiki.run('wiki_import_raw', receipt)).resolves.toMatchObject({
    source_ref: ref, missing: [], batches: [{ documents: [{ path: ref }] }],
  });
  expect(store.manifest().files.map(f => f.path)).toContain(exampleSource);
  await expect(wiki.run('wiki_import_raw', receipt)).resolves.toMatchObject({ source_ref: ref, unchanged: [ref] });
  const reader = new Wiki(root, { wikiRoot, readOnly: true });
  await expect(reader.run('wiki_import_raw', receipt)).rejects.toMatchObject({ code: 'E_READ_ONLY' });
  await expect(reader.run('wiki_trace', { source_ref: ref })).resolves.toMatchObject({ text: content });
  await expect(reader.run('wiki_search', { query: 'SpecificMarker', scope: 'raw' }))
    .resolves.toMatchObject({ results: [{ path: ref }] });
  local.write(receipt.path, 'updated');
  await expect(wiki.run('wiki_import_raw', receipt)).rejects.toMatchObject({ code: 'E_SOURCE_CHANGED' });
  await expect(wiki.run('wiki_import_raw', { ...receipt, sha256: digest('updated') }))
    .rejects.toMatchObject({ code: 'E_SOURCE_CONFLICT' });
  expect(store.read(ref)).toBe(content);
});

it('keeps missing and corrupt indexes untouched during read-only raw search', async () => {
  const { store, root } = await wikiFixture();
  const reader = new Wiki(root, { readOnly: true });
  const index = store.resolve('.wiki-index.sqlite');
  rmSync(index);
  const search = () => reader.run('wiki_search', { query: 'Nginx', scope: 'raw' });
  await expect(search()).resolves.toMatchObject({ results: [{ path: exampleSource }] });
  expect(existsSync(index)).toBe(false);
  writeFileSync(index, 'invalid database');
  await expect(search()).resolves.toMatchObject({ results: [{ path: exampleSource }] });
  expect(readFileSync(index, 'utf8')).toBe('invalid database');
});

it('rejects traversal, hard links and unrelated files, accepts a shared root', async () => {
  const { wiki, store } = await wikiFixture();
  for (const path of ['other/event/test.md', '.saturn-wiki/raw/ctf/../test.md', receipt.path + '.txt']) {
    await expect(wiki.run('wiki_import_raw', { ...receipt, path })).rejects.toMatchObject({ code: 'E_PATH_INVALID' });
  }
  store.write(ref, content);
  await expect(wiki.run('wiki_import_raw', receipt)).resolves.toMatchObject({ source_ref: ref });
  linkSync(store.resolve(ref), store.resolve('raw/duplicate.md'));
  await expect(wiki.run('wiki_import_raw', receipt)).rejects.toMatchObject({ code: 'E_PATH_INVALID' });
});

it('bounds lint output even with 18541 findings and supports filters and paging', () => {
  const issues = Array.from({ length: 18541 }, (_, i) => ({
    code: 'orphan', path: 'wiki/' + i, severity: 'warning' as const, detail: 'x'.repeat(200),
  }));
  const report = { checked_pages: 18939, counts: { error: 0, warning: issues.length, info: 0 }, issues };
  expect(lintPage(report, {})).toMatchObject({ matched: 18541, next_offset: 25 });
  expect(lintPage(report, { summary_only: true })).toMatchObject({ issues: [], next_offset: null });
  expect(lintPage(report, { offset: 25, limit: 1 }).issues).toEqual([issues[25]]);
  expect(lintPage(report, { path_prefix: 'wiki/18540', code: 'orphan' }).issues).toEqual([issues[18540]]);
  expect(lintPage(report, { severity: 'error' }).matched).toBe(0);
  for (const row of issues.slice(0, 100)) row.detail = '文'.repeat(10000);
  const page = lintPage(report, { limit: 100 });
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(66000);
  expect(page.next_offset).toBe(page.issues.length);
});
