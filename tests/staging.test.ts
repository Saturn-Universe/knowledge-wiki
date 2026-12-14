import { existsSync, mkdirSync, renameSync, rmdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { digest, parseStaging, serialize } from '../plugin/src/store.js';
import { exampleQuote, exampleSource, fact, page, wikiFixture } from './helpers.js';

const staging = 'staging/nginx.md';
const published = 'wiki/entities/nginx.md';
const nextDay = '2025-03-02';
const followUp = 'A reload applies the new setting.';
const addition = (overrides: Parameters<typeof fact>[0] = {}) => fact({
  id: 'F-02', claim: followUp, source_ref: `${exampleSource}#L3`, evidence_quote: followUp,
  valid_from: nextDay, as_of: nextDay, ...overrides,
});

it('stages a canonical new proposal without touching published Markdown, log or SQLite', async () => {
  const { wiki, store } = await wikiFixture();
  store.write('aliases.json', '{"proxy":"nginx","reload":"service-reload"}');
  const before = ['index.md', 'log.md', '.wiki-index.sqlite'].map(file => store.read(file));
  await expect(wiki.run('wiki_stage_entry', page({ slug: 'proxy', links: ['reload', 'service-reload'] })))
    .resolves.toEqual({ slug: 'nginx', base_rev: 0, status: 'proposed', path: staging });
  expect(store.pageFiles()).toEqual([]);
  expect(['index.md', 'log.md', '.wiki-index.sqlite'].map(file => store.read(file))).toEqual(before);
  expect(parseStaging(staging, store.read(staging)!).data).toMatchObject({
    status: 'proposed', base_rev: 0, links: ['service-reload'], tags: ['configuration'],
    entries: [{ id: 'F-01', source_sha256: digest(store.read(exampleSource)!) }],
  });
  await expect(wiki.run('wiki_list_staging', {})).resolves.toEqual({ staging: [expect.objectContaining({
    slug: 'nginx', base_rev: 0, current_rev: 0, stale: false, has_conflict: false,
    raw_paths: [exampleSource], entries: [expect.objectContaining({ claim: exampleQuote, source_ref: `${exampleSource}#L2` })],
  })] });
  await expect(wiki.run('wiki_read', { slug: 'nginx' })).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
  await expect(wiki.run('wiki_search', { query: 'nginx' })).resolves.toMatchObject({ results: [] });
  await expect(wiki.run('wiki_stage_entry', page())).rejects.toMatchObject({ code: 'E_STAGING_EXISTS' });
});

it.each([
  ['forged quotation', { entries: [fact({ evidence_quote: 'A fabricated observation.' })] }, 'E_PROVENANCE_FAILED'],
  ['missing citation', { entries: [{ ...fact(), source_ref: undefined }] }, 'E_PROVENANCE_FAILED'],
  ['source digest mismatch', { sources: [{ path: exampleSource, sha256: 'a'.repeat(64) }] }, 'E_PROVENANCE_FAILED'],
  ['neutral redaction canary', { title: 'Internal fixture-code=DEMO1234' }, 'E_SECRET_DETECTED'],
  ['unknown type', { type: 'unknown' }, 'E_SCHEMA_VIOLATION'],
  ['unknown tag', { tags: ['unknown'] }, 'E_SCHEMA_VIOLATION'],
  ['new page revision mismatch', { base_rev: 1 }, 'E_REV_CONFLICT'],
  ['oversized page', { entries: Array.from({ length: 25 }, (_, item) => fact({ id: `F-${item}` })) }, 'E_PAGE_BLOAT'],
])('rejects %s before writing any proposal', async (_label, overrides, code) => {
  const { wiki, store } = await wikiFixture({ redactPatterns: ['fixture-code=[A-Z0-9]+'] });
  await expect(wiki.run('wiki_stage_entry', page(overrides))).rejects.toMatchObject({ code });
  expect(store.pageFiles('staging')).toEqual([]);
  expect(store.pageFiles()).toEqual([]);
});

it('checks the merged line count, including the facts already published', async () => {
  const { wiki, store } = await wikiFixture();
  const entries = (prefix: string) => Array.from({ length: 12 }, (_, item) => fact({ id: `${prefix}-${item}` }));
  await wiki.run('wiki_upsert_page', page({ entries: entries('old') }));
  const original = store.read(published);
  await expect(wiki.run('wiki_stage_entry', { slug: 'nginx', base_rev: 1, entries: entries('new') }))
    .rejects.toMatchObject({ code: 'E_PAGE_BLOAT' });
  expect(store.read(published)).toBe(original);
  expect(store.read(staging)).toBeUndefined();
});

it('stages only the proposed updates and promotes them with history, links and a searchable index', async () => {
  const { wiki, store } = await wikiFixture();
  await wiki.run('wiki_upsert_page', page());
  const original = store.read(published);
  const proposal = { slug: 'nginx', entries: [addition({ supersede_entry_id: 'F-01' })], links: ['reload'], tags: ['operations'] };
  for (const revisions of [{}, { base_rev: 0 }, { base_rev: 2 }]) {
    await expect(wiki.run('wiki_stage_entry', { ...proposal, ...revisions })).rejects.toMatchObject({ code: 'E_REV_CONFLICT' });
  }
  await wiki.run('wiki_stage_entry', { ...proposal, base_rev: 1 });
  expect(store.read(published)).toBe(original);
  expect(parseStaging(staging, store.read(staging)!).data).toMatchObject({
    base_rev: 1, status: 'proposed', tags: ['operations'], links: ['reload'],
    entries: [{ id: 'F-02', supersede_entry_id: 'F-01' }],
  });
  await expect(wiki.run('wiki_promote_staging', { slug: 'nginx', expected_base_rev: 0 }))
    .rejects.toMatchObject({ code: 'E_REV_CONFLICT' });
  await expect(wiki.run('wiki_promote_staging', { slug: 'nginx', expected_base_rev: 1, verification_note: 'Checked the reload requirement.' }))
    .resolves.toMatchObject({ path: published, rev: 2, status: 'verified' });
  expect(store.read(staging)).toBeUndefined();
  expect(store.pending()).toBe(false);
  expect(store.read('index.md')).toContain(published);
  expect(store.read('log.md')).toContain('promote nginx rev=2 verification_note="Checked the reload requirement."');
  const current = store.pages()[0];
  expect(current.body).toContain('[[reload]]');
  expect(current.data.entries).toMatchObject([{ id: 'F-01', valid_to: nextDay }, { id: 'F-02', valid_to: null }]);
  await expect(wiki.run('wiki_search', { query: 'reload', tags: ['operations'] })).resolves.toMatchObject({ results: [{ slug: 'nginx' }] });
  const db = new DatabaseSync(store.resolve('.wiki-index.sqlite'));
  try {
    expect(db.prepare("SELECT path FROM documents WHERE kind = 'wiki'").get()).toMatchObject({ path: published });
  } finally { db.close(); }
});

it.each(['appending unrelated bytes', 'changing the cited quote'])('blocks promotion after %s', async change => {
  const { wiki, store } = await wikiFixture();
  await wiki.run('wiki_stage_entry', page());
  const proposal = store.read(staging);
  const source = store.read(exampleSource)!;
  const raw = change === 'appending unrelated bytes' ? `${source}\n# Editor note\n` : source.replace(exampleQuote, followUp);
  store.write(exampleSource, raw);
  const log = store.read('log.md');
  await expect(wiki.run('wiki_promote_staging', { slug: 'nginx', expected_base_rev: 0 }))
    .rejects.toMatchObject({ code: 'E_PROVENANCE_FAILED' });
  expect(store.read(staging)).toBe(proposal);
  expect(store.read('log.md')).toBe(log);
  expect(store.pageFiles()).toEqual([]);
});

it('publishes into a ready index without enumerating raw files or losing unrelated documents', async () => {
  const { wiki, store } = await wikiFixture();
  await wiki.run('wiki_upsert_page', page({ slug: 'other' }));
  await wiki.run('wiki_rebuild_index', {});
  await wiki.run('wiki_stage_entry', page({ links: ['other'] }));
  const scan = vi.spyOn(store, 'rawPaths');
  await wiki.run('wiki_promote_staging', { slug: 'nginx', expected_base_rev: 0 });
  expect(scan).not.toHaveBeenCalled();
  const db = new DatabaseSync(store.resolve('.wiki-index.sqlite'), { readOnly: true });
  try {
    expect(db.prepare('SELECT path FROM documents ORDER BY path').all().map(r => r.path))
      .toEqual([exampleSource, published, 'wiki/entities/other.md']);
    expect(db.prepare('SELECT from_slug, to_slug FROM links').all())
      .toEqual([{ from_slug: 'nginx', to_slug: 'other' }]);
  } finally { db.close(); }
});

it('keeps the writer lock across a scan and leaves staging intact on cancellation', async () => {
  const { wiki, store } = await wikiFixture();
  await wiki.run('wiki_stage_entry', page());
  const controller = new AbortController();
  const read = store.readPublishedPages.bind(store);
  const lock = store.resolve('.wiki-lock');
  vi.spyOn(store, 'readPublishedPages').mockImplementationOnce(async signal => {
    const pages = await read(signal);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(existsSync(lock)).toBe(true);
    controller.abort();
    return pages;
  });
  await expect(wiki.run('wiki_promote_staging', { slug: 'nginx', expected_base_rev: 0 }, controller.signal))
    .rejects.toMatchObject({ name: 'AbortError' });
  expect(existsSync(lock)).toBe(false);
  expect(store.read(staging)).toBeDefined();
  expect(store.read(published)).toBeUndefined();
  expect(store.pending()).toBe(false);
});

it('rebuilds a missing index on promotion and keeps previously published pages searchable', async () => {
  const { wiki, store } = await wikiFixture();
  await wiki.run('wiki_upsert_page', page({ slug: 'other', title: 'PriorDocument' }));
  await wiki.run('wiki_stage_entry', page());
  renameSync(store.resolve('.wiki-index.sqlite'), store.resolve('.wiki-test-index.tmp'));
  await wiki.run('wiki_promote_staging', { slug: 'nginx', expected_base_rev: 0 });
  await expect(wiki.run('wiki_search', { query: 'PriorDocument' })).resolves.toMatchObject({
    results: [{ slug: 'other' }],
  });
  expect(store.pending()).toBe(false);
});

it('recovers a promotion when replacing SQLite is interrupted', async () => {
  const { wiki, store } = await wikiFixture();
  await wiki.run('wiki_stage_entry', page());
  const index = store.resolve('.wiki-index.sqlite');
  renameSync(index, store.resolve('.wiki-test-index.tmp'));
  mkdirSync(index);
  await expect(wiki.run('wiki_promote_staging', { slug: 'nginx', expected_base_rev: 0 })).rejects.toThrow();
  expect(store.pending()).toBe(true);
  await expect(wiki.run('wiki_read', { slug: 'nginx' })).rejects.toMatchObject({ code: 'E_RECOVERY_REQUIRED' });
  rmdirSync(index);
  await wiki.run('wiki_rebuild_index', {});
  expect(store.pending()).toBe(false);
  expect(store.read(staging)).toBeUndefined();
  expect(store.read('log.md')!.match(/promote nginx/g)).toHaveLength(1);
  await expect(wiki.run('wiki_search', { query: 'nginx' })).resolves.toMatchObject({ results: [{ slug: 'nginx' }] });
});

it('lints superseded proposals and only rejects them when the Verifier supplies a reason', async () => {
  const { wiki, store } = await wikiFixture();
  await wiki.run('wiki_upsert_page', page());
  await wiki.run('wiki_stage_entry', { slug: 'nginx', base_rev: 1, entries: [addition()] });
  await wiki.run('wiki_upsert_page', { slug: 'nginx', expected_rev: 1, entries: [fact({ id: 'F-03' })] });
  await expect(wiki.run('wiki_list_staging', {})).resolves.toMatchObject({ staging: [{ base_rev: 1, current_rev: 2, stale: true }] });
  for (const expected_base_rev of [1, 2]) {
    await expect(wiki.run('wiki_promote_staging', { slug: 'nginx', expected_base_rev }))
      .rejects.toMatchObject({ code: 'E_REV_CONFLICT' });
  }
  expect(await wiki.run('wiki_lint', {})).toMatchObject({ issues: expect.arrayContaining([
    expect.objectContaining({ code: 'stale-staging', severity: 'warning', path: staging }),
  ]) });
  await expect(wiki.run('wiki_reject_staging', { slug: 'nginx', reason: '' })).rejects.toMatchObject({ code: 'E_SCHEMA_VIOLATION' });
  const before = store.read(published);
  await expect(wiki.run('wiki_reject_staging', { slug: 'nginx', reason: 'Rebase on the revised page.' }))
    .resolves.toEqual({ slug: 'nginx', rejected: true });
  expect(store.read(published)).toBe(before);
  expect(store.read('log.md')).toContain('reject nginx reason="Rebase on the revised page."');
  expect(store.pending()).toBe(false);
  await expect(wiki.run('wiki_list_staging', {})).resolves.toEqual({ staging: [] });
});

it('reports aged new-page proposals even when their base revision is unchanged', async () => {
  const { wiki, setDate } = await wikiFixture({ freshnessWarnDays: 7 });
  await wiki.run('wiki_stage_entry', page());
  await expect(wiki.run('wiki_lint', {})).resolves.toMatchObject({ issues: [] });
  setDate('2025-03-09T00:00:00Z');
  await expect(wiki.run('wiki_list_staging', {})).resolves.toMatchObject({ staging: [{ stale: false }] });
  await expect(wiki.run('wiki_lint', {})).resolves.toMatchObject({ issues: [{ code: 'stale-staging', severity: 'warning' }] });
});

it('reviews a legacy Phase A proposed page without requiring restaging', async () => {
  const { wiki, store } = await wikiFixture();
  await wiki.run('wiki_upsert_page', page({ status: 'proposed', links: ['reload'] }));
  await expect(wiki.run('wiki_list_staging', {})).resolves.toMatchObject({
    staging: [{ slug: 'nginx', base_rev: 0, current_rev: 0, links: ['reload'], raw_paths: [exampleSource] }],
  });
  await expect(wiki.run('wiki_promote_staging', { slug: 'nginx', expected_base_rev: 0 }))
    .resolves.toMatchObject({ rev: 1, status: 'verified' });
  expect(store.read(staging)).toBeUndefined();
  expect(store.pages()[0].body).toContain('[[reload]]');
});

it('publishes conflicts, resolves one pair at a time and keeps the superseded facts', async () => {
  const { wiki, store } = await wikiFixture();
  await wiki.run('wiki_stage_entry', page({ entries: [fact(), addition({ conflict_with: 'F-01' }),
    fact({ id: 'F-03', conflict_with: 'F-01' })] }));
  await expect(wiki.run('wiki_list_staging', {})).resolves.toMatchObject({ staging: [{ has_conflict: true }] });
  await expect(wiki.run('wiki_promote_staging', { slug: 'nginx', expected_base_rev: 0 }))
    .resolves.toMatchObject({ status: 'conflict', rev: 1 });
  const resolution = { slug: 'nginx', expected_rev: 1, winning_entry_id: 'F-01', superseded_entry_id: 'F-02', resolved_on: '2025-03-03' };
  await expect(wiki.run('wiki_resolve_conflict', { ...resolution, expected_rev: 2 })).rejects.toMatchObject({ code: 'E_REV_CONFLICT' });
  await expect(wiki.run('wiki_resolve_conflict', { ...resolution, resolved_on: nextDay })).rejects.toMatchObject({ code: 'E_SCHEMA_VIOLATION' });
  await expect(wiki.run('wiki_resolve_conflict', resolution)).resolves.toMatchObject({ status: 'conflict', rev: 2 });
  await expect(wiki.run('wiki_resolve_conflict', {
    ...resolution, expected_rev: 2, superseded_entry_id: 'F-03', resolution_note: 'Confirmed documented behavior.',
    resolution_entry: fact({ id: 'F-04', valid_from: '2025-03-03' }),
  })).resolves.toMatchObject({ status: 'verified', rev: 3 });
  expect(store.pages()[0].data.entries).toMatchObject([
    { id: 'F-01', valid_to: null }, { id: 'F-02', valid_to: '2025-03-03', conflict_with: 'F-01' },
    { id: 'F-03', valid_to: '2025-03-03' }, { id: 'F-04', source_sha256: expect.any(String) },
  ]);
  expect(store.read('log.md')).toContain('resolve_conflict nginx rev=3 winner=F-01 superseded=F-03 resolved_on=2025-03-03 resolution_note="Confirmed documented behavior."');
  await expect(wiki.run('wiki_search', { query: 'nginx', status: 'verified' })).resolves.toMatchObject({ results: [{ status: 'verified' }] });
});

it('splits the published topic index when promotion takes it past 150 pages', async () => {
  const { wiki, store } = await wikiFixture();
  await wiki.run('wiki_upsert_page', page());
  const template = store.pages()[0];
  for (let index = 1; index < 150; index++) {
    const slug = `proxy-setting-${index}`;
    store.write(`wiki/entities/${slug}.md`, serialize({ ...template.data, slug }, template.body));
  }
  await wiki.run('wiki_stage_entry', page({ slug: 'reload', title: 'Reload procedure', type: 'decision' }));
  await wiki.run('wiki_promote_staging', { slug: 'reload', expected_base_rev: 0 });
  expect(store.read('index.md')).toContain('151 pages by topic');
  expect(store.read('_meta/topic-map.md')).toContain('decisions/decision');
  expect(store.pageFiles('staging')).toEqual([]);
  await expect(wiki.run('wiki_lint', {})).resolves.toMatchObject({ checked_pages: 151, counts: { error: 0 } });
});

it('supports summary_only and slugs filtering on wiki_list_staging', async () => {
  const { wiki } = await wikiFixture();
  await wiki.run('wiki_stage_entry', page({ slug: 'nginx', title: 'Nginx keepalive' }));
  await wiki.run('wiki_stage_entry', page({ slug: 'reload', title: 'Reload procedure', type: 'decision' }));

  const summary = await wiki.run('wiki_list_staging', { summary_only: true }) as { staging: Record<string, unknown>[] };
  expect(summary.staging).toHaveLength(2);
  expect(summary.staging[0]).toMatchObject({ slug: 'nginx', entry_count: 1 });
  expect(summary.staging[0]).not.toHaveProperty('entries');

  const filtered = await wiki.run('wiki_list_staging', { slugs: ['reload'] }) as { staging: Record<string, unknown>[] };
  expect(filtered.staging).toHaveLength(1);
  expect(filtered.staging[0]).toMatchObject({ slug: 'reload', entries: [expect.objectContaining({ id: 'F-01' })] });
});

it('revises pending proposals in place via patch_entries and replace_existing', async () => {
  const { wiki, store } = await wikiFixture();
  await wiki.run('wiki_stage_entry', page({ entries: [fact(), addition()] }));

  // Patch only F-02 while keeping F-01 and existing title/type/tags intact.
  await expect(wiki.run('wiki_stage_entry', {
    slug: 'nginx',
    patch_entries: true,
    entries: [addition({ claim: 'Reloading Nginx applies updated keepalive settings.' })],
  })).resolves.toEqual({ slug: 'nginx', base_rev: 0, status: 'proposed', path: staging });

  expect(parseStaging(staging, store.read(staging)!).data).toMatchObject({
    title: 'Nginx proxy',
    entries: [
      { id: 'F-01', claim: exampleQuote },
      { id: 'F-02', claim: 'Reloading Nginx applies updated keepalive settings.' },
    ],
  });

  // Remove F-02 via remove_entry_ids without rewriting F-01.
  await wiki.run('wiki_stage_entry', {
    slug: 'nginx',
    patch_entries: true,
    entries: [],
    remove_entry_ids: ['F-02'],
  });
  expect(parseStaging(staging, store.read(staging)!).data.entries).toHaveLength(1);

  // Replace entire pending proposal in place.
  await wiki.run('wiki_stage_entry', page({ title: 'Nginx keepalive revised', replace_existing: true, entries: [addition()] }));
  expect(parseStaging(staging, store.read(staging)!).data).toMatchObject({
    title: 'Nginx keepalive revised',
    entries: [{ id: 'F-02' }],
  });

  // Reject conflicting flags and patching a missing slug.
  await expect(wiki.run('wiki_stage_entry', page({ patch_entries: true, replace_existing: true })))
    .rejects.toMatchObject({ code: 'E_SCHEMA_VIOLATION' });
  await expect(wiki.run('wiki_stage_entry', { slug: 'missing', patch_entries: true, entries: [fact()] }))
    .rejects.toMatchObject({ code: 'E_NOT_FOUND' });
});
