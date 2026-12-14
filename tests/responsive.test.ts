import { expect, it, vi } from 'vitest';
import { wikiExecutor } from '../plugin/src/worker.js';
import { fact, page, wikiFixture, exampleSource } from './helpers.js';

it('reads requested proposals and current revisions without parsing unrelated pages', async () => {
  const { wiki, store } = await wikiFixture();
  await wiki.run('wiki_upsert_page', page());
  const published = vi.spyOn(store, 'readPublishedPages');
  await wiki.run('wiki_stage_entry', page({ base_rev: 1, entries: [fact({ id: 'F-02' })] }));
  store.write('staging/other.md', 'invalid');
  const scan = vi.spyOn(store, 'pages');
  expect(await wiki.run('wiki_list_staging', { slugs: ['nginx'], summary_only: true }))
    .toMatchObject({ staging: [{ slug: 'nginx', current_rev: 1, stale: false }] });
  expect(scan).not.toHaveBeenCalled();
  expect(published).not.toHaveBeenCalled();
});

it('checks only the requested page and its sources, leaving full lint global', async () => {
  const { wiki, store } = await wikiFixture();
  await wiki.run('wiki_upsert_page', page());
  store.write('wiki/entities/other.md', 'invalid');
  store.write(exampleSource, 'source changed');
  const scan = vi.spyOn(store, 'pageFiles');
  expect(await wiki.run('wiki_lint', { page_slug: 'nginx' })).toMatchObject({
    scope: 'page', checked_pages: 1, issues: expect.arrayContaining([expect.objectContaining({ code: 'raw-sha-drift' })]),
  });
  expect(scan).not.toHaveBeenCalled();
  expect(await wiki.run('wiki_lint', { path_prefix: 'wiki/entities/other.md' })).toMatchObject({
    issues: [expect.objectContaining({ code: 'invalid-frontmatter' })],
  });
  await expect(wiki.run('wiki_lint', { page_slug: 'missing' })).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
});

it('allows extractors to read the schema without the catalog and activity log', async () => {
  const { wiki } = await wikiFixture();
  const info = await wiki.run('wiki_orient', { schema_only: true });
  expect(info).toHaveProperty('schema');
  expect(info).not.toHaveProperty('recent_log');
  expect(info).not.toHaveProperty('index');
});
it('keeps timers live during packaged lint and drops an aborted queued writer', async () => {
  const { wiki, store, root } = await wikiFixture();
  await wiki.run('wiki_upsert_page', page());
  const original = store.read('wiki/entities/nginx.md')!;
  for (let i = 0; i < 100; i++) {
    store.write(`wiki/entities/test-${i}.md`, original.replaceAll('nginx', `test-${i}`));
  }
  const executor = wikiExecutor(root, wiki.config);
  const active = new AbortController();
  const queued = new AbortController();
  try {
    await executor.run({ name: 'wiki_orient', input: { schema_only: true } }, active.signal);
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    try {
      const lint = executor.run({ name: 'wiki_lint', input: { summary_only: true } }, active.signal);
      const write = executor.run({ name: 'wiki_stage_entry', input: page({ slug: 'cancelled' }) }, queued.signal);
      queued.abort();
      await expect(write).rejects.toMatchObject({ name: 'AbortError' });
      await expect(lint).resolves.toMatchObject({ data: { checked_pages: 101 } });
      expect(ticks).toBeGreaterThan(0);
      expect(store.read('staging/cancelled.md')).toBeUndefined();
      expect(store.pending()).toBe(false);
    } finally { clearInterval(timer); }
  } finally { await executor.dispose(); }
});
