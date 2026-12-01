import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { contextProvider } from '../plugin/src/context-provider.js';
import { digest, json, logRows, markdown, serialize } from '../plugin/src/store.js';
import { lines } from '../plugin/src/types.js';
import { exampleQuote, exampleSource, fact, page, wikiFixture } from './helpers.js';

it.each(['source_ref', 'as_of', 'evidence_quote'] as const)('rejects a fact missing %s', async field => {
  const { wiki, store } = await wikiFixture();
  const entry = { ...fact() } as Partial<ReturnType<typeof fact>>;
  delete entry[field];
  await expect(wiki.run('wiki_upsert_page', page({ entries: [entry] })))
    .rejects.toMatchObject({ code: 'E_PROVENANCE_FAILED' });
  expect(store.pages()).toEqual([]);
});

it('checks line bounds, source digest and exact normalized evidence before any write', async () => {
  const { wiki, store } = await wikiFixture();
  const binaryBefore = readFileSync(store.resolve(exampleSource));
  const originalLog = store.read('log.md');
  for (const overrides of [
    { entries: [fact({ evidence_quote: 'The Nginx upstream idle timeout is 600 seconds.' })] },
    { entries: [fact({ source_ref: exampleSource + '#L1' })] },
    { entries: [fact({ source_ref: 'raw/../SCHEMA.md' })] },
    { entries: [fact({ source_ref: exampleSource + '#L999' })] },
    { sources: [{ path: exampleSource, sha256: '1'.repeat(64) }] },
  ]) {
    await expect(wiki.run('wiki_upsert_page', page(overrides))).rejects.toMatchObject({ code: 'E_PROVENANCE_FAILED' });
  }
  expect(store.read('log.md')).toBe(originalLog);
  await expect(wiki.run('wiki_upsert_page', page({
    entries: [fact({ evidence_quote: exampleQuote.replace('open for', 'open\n  for') })],
  }))).resolves.toMatchObject({ rev: 1 });
  expect(store.pages()[0].data.sources).toEqual([{ path: exampleSource, sha256: digest(binaryBefore) }]);
  expect(readFileSync(store.resolve(exampleSource))).toEqual(binaryBefore);
});

it.each([
  'AKIA' + '0000000000000000',
  '-----BEGIN OPENSSH PRIVATE KEY-----',
  'Bearer ' + 'diagnostic.fixture.token',
])('rejects credential-shaped test data in a copied source %s', async credential => {
  const { wiki, store } = await wikiFixture();
  const text = `Nginx migration note for test configuration: ${credential}`;
  store.write(exampleSource, text + '\n');
  await expect(wiki.run('wiki_upsert_page', page({
    entries: [fact({ source_ref: exampleSource, evidence_quote: text })],
  }))).rejects.toMatchObject({ code: 'E_SECRET_DETECTED' });
  expect(store.pages()).toHaveLength(0);
});

it('supports scoped redaction exceptions without bypassing a credential on the same page', async () => {
  const hash = digest('Nginx configuration fingerprint');
  const pattern = '[a-f0-9]{64}';
  const strict = await wikiFixture({ redactPatterns: [pattern] });
  const input = page({ entries: [fact({ claim: `The approved Nginx configuration fingerprint is ${hash}.` })] });
  await expect(strict.wiki.run('wiki_upsert_page', input)).rejects.toMatchObject({ code: 'E_SECRET_DETECTED' });
  const allowed = await wikiFixture({ redactPatterns: [pattern], redactAllowlist: [`^${pattern}$`] });
  await expect(allowed.wiki.run('wiki_upsert_page', input)).resolves.toMatchObject({ rev: 1 });
  await expect(allowed.wiki.run('wiki_upsert_page', page({
    expected_rev: 1,
    entries: [fact({ id: 'F-02', claim: `Digest ${hash}, copied Nginx header Bearer diagnostic.fixture.token` })],
  }))).rejects.toMatchObject({ code: 'E_SECRET_DETECTED' });
});

it('normalizes chained aliases and rejects duplicate creation, invalid types, and illegal tags', async () => {
  const { wiki, store } = await wikiFixture();
  store.write('aliases.json', json({ proxy: 'web-proxy', 'web-proxy': 'nginx' }));
  for (const input of [page({ tags: ['undefined-label'] }), page({ type: 'undefined-type' })]) {
    await expect(wiki.run('wiki_upsert_page', input)).rejects.toMatchObject({ code: 'E_SCHEMA_VIOLATION' });
  }
  await expect(wiki.run('wiki_upsert_page', page({ slug: 'proxy' }))).resolves.toMatchObject({ slug: 'nginx', rev: 1 });
  await expect(wiki.run('wiki_upsert_page', page({ slug: 'web-proxy' })))
    .rejects.toMatchObject({ code: 'E_REV_CONFLICT', details: { actual_rev: 1 } });
  expect(store.pageFiles()).toEqual(['wiki/entities/nginx.md']);
});

it('admits exactly one concurrent revision across independent Wiki instances', async () => {
  const { wiki, store, root } = await wikiFixture();
  const { Wiki } = await import('../plugin/src/tools.js');
  await wiki.run('wiki_upsert_page', page());
  const contenders = [wiki, new Wiki(root)];
  const results = await Promise.allSettled(contenders.map((instance, index) => instance.run('wiki_upsert_page', {
    slug: 'nginx', expected_rev: 1, entries: [fact({ id: `F-${index + 2}` })],
  })));
  const rejected = results.filter(result => result.status === 'rejected');
  expect(rejected).toHaveLength(1);
  expect(rejected[0].reason).toMatchObject({ code: 'E_REV_CONFLICT', details: { actual_rev: 2 } });
  expect(store.pages()[0].data).toMatchObject({ rev: 2, entries: [expect.anything(), expect.anything()] });
});

it('rejects a 200-plus-line update without mutating the previous revision', async () => {
  const { wiki, store } = await wikiFixture();
  await wiki.run('wiki_upsert_page', page());
  const entries = Array.from({ length: 31 }, (_, index) => fact({ id: `F-${index + 10}` }));
  await expect(wiki.run('wiki_upsert_page', { slug: 'nginx', expected_rev: 1, entries }))
    .rejects.toMatchObject({ code: 'E_PAGE_BLOAT' });
  expect(store.pages()[0].data.rev).toBe(1);
});

it('splits the 151-page catalog by topic without dropping pages or exceeding 150 context lines', async () => {
  const { wiki, store } = await wikiFixture();
  await wiki.run('wiki_upsert_page', page());
  const template = store.pages()[0];
  for (let item = 1; item < 149; item++) {
    const slug = `nginx-setting-${item}`;
    store.write(`wiki/entities/${slug}.md`, serialize({ ...template.data, slug, title: `Nginx setting ${item}` }, template.body));
  }
  await wiki.run('wiki_rebuild_index', {});
  const provider = contextProvider(store);
  const before = (await provider.collect()).background[0].text;
  expect(lines(before)).toHaveLength(150);
  expect(before).toContain('wiki_trace');
  await wiki.run('wiki_upsert_page', page({ slug: 'nginx-reload', title: 'Nginx reload' }));
  await wiki.run('wiki_upsert_page', page({ slug: 'nginx-decision', type: 'decision', title: 'Nginx rollout decision' }));
  expect(store.read('index.md')).toContain('151 pages by topic');
  expect(store.read('_meta/topic-map.md')).toContain('decisions/decision');
  expect(store.read('_meta/topic-map.md')).toContain('entities/entity (2)');
  expect((await provider.collect()).background[0].text).toContain('Wiki topic map (151 pages)');
  const shards = store.list('_meta/topics');
  expect(shards.every(file => lines(store.read(file)!).length <= 150)).toBe(true);
  expect(shards.flatMap(file => lines(store.read(file)!).slice(1))).toHaveLength(151);
  const health = await wiki.run('wiki_lint', {});
  expect(health).toMatchObject({ checked_pages: 151, counts: { error: 0 } });
});

it('announces an externally oversized context index without quietly slicing its entries', async () => {
  const { store } = await wikiFixture();
  store.write('index.md', markdown('# Wiki', Array.from({ length: 151 }, (_, n) => `Nginx configuration ${n}`)));
  const text = (await contextProvider(store).collect()).background[0].text;
  expect(text).toContain('exceeds 150 lines');
  expect(text).toContain('wiki_search');
  expect(lines(text).length).toBeLessThanOrEqual(150);
});

it('rotates older log records into their originating years and returns the last twenty', async () => {
  const { wiki, store } = await wikiFixture();
  const initial = Array.from({ length: 501 }, (_, n) =>
    `- ${n === 0 ? '2024' : '2025'}-01-01T00:00:00.000Z nginx-config rev=${n}`);
  store.write('log.md', markdown('# Wiki operation log', initial));
  await wiki.run('wiki_upsert_page', page());
  expect(logRows(store.read('log-2024.md'))).toEqual([initial[0]]);
  expect(logRows(store.read('log-2025.md'))).toEqual([initial[1]]);
  expect(logRows(store.read('log.md'))).toHaveLength(500);
  expect(await wiki.run('wiki_orient', {})).toMatchObject({ recent_log: logRows(store.read('log.md')).slice(-20) });
});

it('supersedes an old fact using an exclusive end date and keeps its evidence', async () => {
  const { wiki, store } = await wikiFixture();
  await wiki.run('wiki_upsert_page', page());
  const note = 'Nginx now keeps upstream connections open for 90 seconds.';
  const reference = 'raw/nginx-change.md';
  store.write(reference, note + '\n');
  await wiki.run('wiki_upsert_page', {
    slug: 'nginx', expected_rev: 1, entries: [fact({
      id: 'F-02', supersede_entry_id: 'F-01', source_ref: reference, evidence_quote: note,
      valid_from: '2025-04-01', as_of: '2025-04-02', claim: note,
    })],
  });
  expect(store.pages()[0].data.entries).toEqual([
    expect.objectContaining({ id: 'F-01', valid_to: '2025-04-01', evidence_quote: exampleQuote }),
    expect.objectContaining({ id: 'F-02', valid_to: null, as_of: '2025-04-02' }),
  ]);
});

it('preserves both sources of a contradiction and lints the unresolved conflict', async () => {
  const { wiki, store } = await wikiFixture();
  const note = 'Nginx closes idle upstream connections after 15 seconds.';
  const reference = 'raw/nginx-operations.md';
  store.write(reference, note + '\n');
  await expect(wiki.run('wiki_upsert_page', page({
    status: 'verified', entries: [fact(), fact({
      id: 'F-02', conflict_with: 'F-01', source_ref: reference, evidence_quote: note, claim: note,
    })],
  }))).resolves.toMatchObject({ status: 'conflict' });
  expect(store.pages()[0].data.sources).toHaveLength(2);
  expect(store.pages()[0].data.entries).toHaveLength(2);
  expect(await wiki.run('wiki_lint', {})).toMatchObject({
    issues: expect.arrayContaining([expect.objectContaining({ code: 'unresolved-conflict' })]),
  });
});

it('binds each fact to its own digest when a raw configuration changes in place', async () => {
  const { wiki, store } = await wikiFixture();
  await wiki.run('wiki_upsert_page', page());
  const changed = exampleQuote.replace('60', '90');
  store.write(exampleSource, `# Nginx configuration\n${changed}\n`);
  await wiki.run('wiki_upsert_page', {
    slug: 'nginx', expected_rev: 1, entries: [fact({
      id: 'F-02', claim: changed, evidence_quote: changed,
      supersede_entry_id: 'F-01', valid_from: '2025-04-01', as_of: '2025-04-01',
    })],
  });
  const data = store.pages()[0].data;
  expect(new Set(data.entries.map(entry => entry.source_sha256)).size).toBe(2);
  const lint = await wiki.run('wiki_lint', {});
  if (!('issues' in lint)) throw new Error('Expected a lint report.');
  expect(lint.issues.map(issue => issue.code)).toContain('raw-sha-drift');
  expect(lint.issues.map(issue => issue.code)).not.toContain('missing-provenance');
});
