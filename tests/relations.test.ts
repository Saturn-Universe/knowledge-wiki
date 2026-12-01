import { existsSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { frontmatter, json, serialize } from '../plugin/src/store.js';
import type { Store } from '../plugin/src/store.js';
import { fact, page, wikiFixture } from './helpers.js';

function setTypes(store: Store, relationTypes: string[]) {
  const schema = frontmatter(store.read('SCHEMA.md')!);
  store.write('SCHEMA.md', serialize({ ...schema.data as object, relationTypes }, schema.body));
}

function indexedRelations(store: Store) {
  const db = new DatabaseSync(store.resolve('.wiki-index.sqlite'), { readOnly: true });
  try {
    return db.prepare('SELECT from_slug, type, to_slug, note FROM relations ORDER BY from_slug, ordinal').all();
  } finally { db.close(); }
}

it('requires an explicit relation whitelist, validates both authoring gates and rechecks it at promotion', async () => {
  const { wiki, store } = await wikiFixture({ redactPatterns: ['^internal fixture marker$'] });
  const edge = { type: 'depends-on', target: 'store-alias', note: 'Configuration loaded at startup.' };
  const input = page({ relations: [edge] });
  await expect(wiki.run('wiki_upsert_page', input)).rejects.toMatchObject({ code: 'E_SCHEMA_VIOLATION' });
  await expect(wiki.run('wiki_stage_entry', input)).rejects.toMatchObject({ code: 'E_SCHEMA_VIOLATION' });
  setTypes(store, []);
  await expect(wiki.run('wiki_upsert_page', page({ relations: [] }))).rejects.toMatchObject({ code: 'E_SCHEMA_VIOLATION' });
  setTypes(store, ['depends-on']);
  store.write('aliases.json', json({ 'store-alias': 'config-store', 'proxy-alias': 'nginx' }));
  for (const relations of [
    [{ ...edge, type: 'unlisted' }], [{ ...edge, target: 'proxy-alias' }], [{ ...edge, note: 'a'.repeat(161) }],
  ]) {
    for (const tool of ['wiki_stage_entry', 'wiki_upsert_page'] as const) {
      await expect(wiki.run(tool, page({ relations }))).rejects.toMatchObject({ code: 'E_SCHEMA_VIOLATION' });
    }
  }
  await expect(wiki.run('wiki_stage_entry', page({ relations: [{ ...edge, note: 'internal fixture marker' }] })))
    .rejects.toMatchObject({ code: 'E_SECRET_DETECTED' });
  await wiki.run('wiki_stage_entry', input);
  await expect(wiki.run('wiki_list_staging', {})).resolves.toMatchObject({
    staging: [{ relations: [{ ...edge, target: 'config-store' }] }],
  });
  setTypes(store, ['replaces']);
  const promote = { slug: 'nginx', expected_base_rev: 0 };
  await expect(wiki.run('wiki_promote_staging', promote)).rejects.toMatchObject({ code: 'E_SCHEMA_VIOLATION' });
  setTypes(store, ['depends-on']);
  await wiki.run('wiki_promote_staging', promote);
  await expect(wiki.run('wiki_read', { slug: 'nginx' })).resolves.toMatchObject({
    frontmatter: { relations: [{ ...edge, target: 'config-store' }] },
  });
});

it('provides multi-hop read context, restores the SQLite edges, and lints missing and archived targets', async () => {
  const { wiki, store } = await wikiFixture();
  setTypes(store, ['depends-on', 'feeds']);
  const note = 'Loaded when a deployment starts.';
  await wiki.run('wiki_upsert_page', page({ slug: 'event-pipeline' }));
  await wiki.run('wiki_upsert_page', page({ slug: 'config-store', relations: [{ type: 'feeds', target: 'event-pipeline' }] }));
  await wiki.run('wiki_upsert_page', page({ slug: 'edge-service', links: ['config-store'], relations: [
    { type: 'depends-on', target: 'config-store', note },
    { type: 'depends-on', target: 'missing-config' },
  ] }));
  const edges = [
    { from_slug: 'config-store', type: 'feeds', to_slug: 'event-pipeline', note: null },
    { from_slug: 'edge-service', type: 'depends-on', to_slug: 'config-store', note },
    { from_slug: 'edge-service', type: 'depends-on', to_slug: 'missing-config', note: null },
  ];
  expect(indexedRelations(store)).toEqual(edges);
  const read = { slug: 'config-store' };
  const graph = {
    inbound_links: ['edge-service'],
    inbound_relations: [{ source: 'edge-service', type: 'depends-on', note }],
    outbound_relations: [{ type: 'feeds', target: 'event-pipeline' }],
  };
  await expect(wiki.run('wiki_read', read)).resolves.toMatchObject(graph);
  await expect(wiki.run('wiki_read', { slug: 'event-pipeline' })).resolves.toMatchObject({
    inbound_relations: [{ source: 'config-store', type: 'feeds' }],
  });
  const index = store.resolve('.wiki-index.sqlite');
  rmSync(index);
  await expect(wiki.run('wiki_read', read)).resolves.toMatchObject(graph);
  expect(existsSync(index)).toBe(false);
  await wiki.run('wiki_rebuild_index', {});
  expect(indexedRelations(store)).toEqual(edges);
  await wiki.run('wiki_archive', { slug: 'config-store' });
  expect(indexedRelations(store)).toEqual(edges.slice(1));
  await expect(wiki.run('wiki_lint', {})).resolves.toMatchObject({
    counts: { error: 2 },
    issues: expect.arrayContaining(['config-store', 'missing-config'].map(target => expect.objectContaining({
      code: 'broken-relation', severity: 'error', path: 'wiki/entities/edge-service.md', detail: expect.stringContaining(target),
    }))),
  });
  await expect(wiki.run('wiki_upsert_page', { slug: 'edge-service', expected_rev: 2, entries: [] }))
    .rejects.toMatchObject({ code: 'E_SCHEMA_VIOLATION' });
  await wiki.run('wiki_upsert_page', { slug: 'edge-service', expected_rev: 2, entries: [], relations: [] });
  await expect(wiki.run('wiki_read', { slug: 'edge-service' })).resolves.toMatchObject({
    frontmatter: { rev: 3, entries: [fact()] }, outbound_relations: [],
  });
  await expect(wiki.run('wiki_lint', {})).resolves.toMatchObject({ counts: { error: 0 } });
});

it('coalesces typed relations on merge, removes self-edges and redirects published inbound edges', async () => {
  const { wiki, store } = await wikiFixture();
  setTypes(store, ['depends-on']);
  await wiki.run('wiki_upsert_page', page({ slug: 'data-store' }));
  const same = { type: 'depends-on', target: 'data-store', note: 'Configuration backend' };
  await wiki.run('wiki_upsert_page', page({ slug: 'registry', relations: [same, { type: 'depends-on', target: 'registry-copy' }] }));
  await wiki.run('wiki_upsert_page', page({ slug: 'registry-copy', relations: [same, { type: 'depends-on', target: 'registry' }] }));
  await wiki.run('wiki_upsert_page', page({ slug: 'deployment-runner', relations: [{ type: 'depends-on', target: 'registry-copy' }] }));
  await wiki.run('wiki_merge_pages', {
    source_slug: 'registry-copy', target_slug: 'registry', expected_source_rev: 1, expected_target_rev: 1,
  });
  await expect(wiki.run('wiki_read', { slug: 'registry-copy' })).resolves.toMatchObject({
    frontmatter: { slug: 'registry', relations: [same] }, outbound_relations: [same],
    inbound_relations: [{ source: 'deployment-runner', type: 'depends-on' }],
  });
  await expect(wiki.run('wiki_read', { slug: 'deployment-runner' })).resolves.toMatchObject({
    frontmatter: { rev: 2, relations: [{ type: 'depends-on', target: 'registry' }] },
  });
  expect(indexedRelations(store)).toEqual([
    { from_slug: 'deployment-runner', type: 'depends-on', to_slug: 'registry', note: null },
    { from_slug: 'registry', type: 'depends-on', to_slug: 'data-store', note: same.note },
  ]);
  await expect(wiki.run('wiki_lint', {})).resolves.toMatchObject({ counts: { error: 0 } });
});
