import { execFile } from 'node:child_process';
import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { json, serialize } from '../plugin/src/store.js';
import { Wiki } from '../plugin/src/tools.js';
import { exampleQuote, exampleSource, fact, page, projectRoot, wikiFixture, workspace } from './helpers.js';

it('initializes a customized schema and promotes a proposed page only after it reaches the threshold', async () => {
  const root = workspace();
  const wiki = new Wiki(root, { wikiRoot: 'docs-wiki' });
  const schema = path.join(root, 'runbook-schema.md');
  const template = '---\nentityTypes: [runbook]\ntagTaxonomy: [service]\nminEntries: 2\n' +
    'typeDirectories:\n  runbook: decisions\n---\n# Platform runbooks\n';
  const fs = await import('node:fs/promises');
  await fs.writeFile(schema, template);
  await expect(wiki.run('wiki_init', { schemaTemplatePath: 'runbook-schema.md', entityTypes: ['runbook', 'service'], tagTaxonomy: ['deployment'] }))
    .resolves.toMatchObject({ initialized: true, wiki_root: path.join(root, 'docs-wiki') });
  expect(wiki.store.schema()).toMatchObject({ entityTypes: ['runbook', 'service'], tagTaxonomy: ['deployment'], minEntries: 2 });
  wiki.store.write(exampleSource, `# Nginx\n${exampleQuote}\n`);
  const input = page({ type: 'runbook', tags: ['deployment'] });
  await expect(wiki.run('wiki_upsert_page', input)).rejects.toMatchObject({ code: 'E_SCHEMA_VIOLATION' });
  await expect(wiki.run('wiki_upsert_page', { ...input, status: 'proposed' })).resolves.toMatchObject({ path: 'staging/nginx.md' });
  expect(await wiki.run('wiki_search', { query: 'nginx' })).toMatchObject({ results: [] });
  await expect(wiki.run('wiki_upsert_page', {
    slug: 'nginx', expected_rev: 1, status: 'verified', entries: [fact({ id: 'F-02' })],
  })).resolves.toMatchObject({ path: 'wiki/decisions/nginx.md', status: 'verified' });
  expect(wiki.store.pageFiles('staging')).toEqual([]);
  expect(await wiki.run('wiki_init', {})).toMatchObject({ initialized: false });
});

it('filters raw noise, schedules aliases and transitive ownership in one batch, and skips unchanged files', async () => {
  const { wiki, store } = await wikiFixture();
  store.write('raw/postgresql.md', '# PostgreSQL\nDatabase configuration notes.\n');
  store.write('raw/gateway.md', '# Gateway\nGateway headers use Nginx.\n');
  store.write('raw/runbook.md', '# Runbook\nThe service restarts after deployment.\n');
  store.write('raw/blank.md', '  \n\t');
  store.write('raw/npm-shrinkwrap.json', '{"name":"service-config"}');
  store.write('raw/routine.log', '2025-03-01T00:00:00Z INFO Service started\n[info] health check passed\n');
  store.write('aliases.json', json({ pg: 'postgresql', proxy: 'nginx' }));
  const args = {
    entities_by_path: {
      [exampleSource]: ['proxy'], 'raw/postgresql.md': ['pg'], 'raw/gateway.md': ['nginx', 'postgresql'],
    },
    trust_by_path: { 'raw/postgresql.md': 'secondary' },
  };
  const prepared = await wiki.run('wiki_prepare_batches', args);
  expect(prepared).toMatchObject({
    batches: [
      { parallel: true, exclusive_slugs: ['nginx', 'postgresql'], documents: [
        { path: 'raw/gateway.md' }, { path: 'raw/postgresql.md', trust_tier: 'secondary' },
        { path: exampleSource, trust_tier: 'primary' },
      ] },
      { parallel: false, documents: [{ path: 'raw/runbook.md' }] },
    ],
    skipped: [
      { path: 'raw/blank.md', status: 'SKIP', reason: 'blank' },
      { path: 'raw/npm-shrinkwrap.json', status: 'SKIP', reason: 'lock-file' },
      { path: 'raw/routine.log', status: 'SKIP', reason: 'routine-log' },
    ],
  });
  expect(store.manifest().files).toHaveLength(7);
  expect(await wiki.run('wiki_prepare_batches', args)).toMatchObject({ batches: [], unchanged: expect.arrayContaining([exampleSource]) });
  expect(await wiki.run('wiki_prepare_batches', { ...args, force: true })).toMatchObject({ batches: expect.arrayContaining([
    expect.objectContaining({ documents: expect.arrayContaining([expect.objectContaining({ path: exampleSource })]) }),
  ]) });
});

it('ingests sixteen neutral documents, ranks matches, traces raw evidence and rebuilds SQLite losslessly', async () => {
  const { wiki, store, setDate } = await wikiFixture();
  rmSync(store.resolve(exampleSource));
  cpSync(path.join(projectRoot, 'tests', 'fixtures', 'raw'), store.resolve('raw'), { recursive: true });
  store.write('aliases.json', json({ pg: 'postgresql' }));
  const preparation = await wiki.run('wiki_prepare_batches', {});
  expect(preparation).toMatchObject({ batches: expect.arrayContaining([
    { parallel: false, exclusive_slugs: [], documents: [expect.objectContaining({ path: 'raw/primary/postgresql-wal.md' })] },
  ]) });
  const files = store.manifest().files;
  expect(files).toHaveLength(16);
  for (const file of files) {
    const [title, typical, , replicaHint] = store.raw(file.path).text.split('\n');
    const slug = path.posix.basename(file.path, '.md');
    const postgresql = slug === 'postgresql-wal';
    const hint = slug === 'replica-lag' ? replicaHint : typical;
    const line = slug === 'replica-lag' ? 4 : 2;
    await wiki.run('wiki_upsert_page', page({
      slug, title: postgresql ? 'PostgreSQL checkpoint journaling retention' : title,
      type: postgresql ? 'decision' : 'entity', trust_tier: file.trust_tier,
      entries: [fact({ claim: hint, evidence_quote: hint, source_ref: `${file.path}#L${line}` })],
      ...(slug === 'nginx-proxy' ? { links: ['reverse-proxy'] } : {}),
    }));
  }
  expect(store.pages()).toHaveLength(16);
  const ranked = await wiki.run('wiki_search', { query: 'checkpoint journaling' });
  if (!('results' in ranked)) throw new Error('Expected ranked results.');
  expect(['fts5-bm25', 'memory-bm25']).toContain(ranked.engine);
  expect(ranked.results.map(hit => hit.slug)).toEqual(['postgresql-wal', 'replica-lag']);
  expect(ranked.results[0].score).toBeGreaterThan(ranked.results[1].score);
  expect(await wiki.run('wiki_search', { query: 'pg', type: 'decision', tags: ['configuration'], status: 'verified' }))
    .toMatchObject({ results: [{ slug: 'postgresql-wal', recall_count: 2, last_recalled_at: '2025-03-01T00:00:00.000Z' }] });
  expect(await wiki.run('wiki_search', { query: 'pg', type: 'entity' })).toMatchObject({ results: [] });
  store.write('raw/staged-database-rollout.md', '# Rollout\nThe migration introduces connection multiplexing.\ncheckpoint journaling\n');
  expect(await wiki.run('wiki_search', { query: 'multiplexing', include_raw: true }))
    .toMatchObject({ results: [{ kind: 'raw', path: 'raw/staged-database-rollout.md' }] });
  expect(await wiki.run('wiki_trace', { source_ref: 'raw/staged-database-rollout.md#L2-L2' }))
    .toMatchObject({ text: 'The migration introduces connection multiplexing.', start_line: 2, end_line: 2 });
  for (const scope of ['all', 'raw', 'wiki']) {
    const hits = await wiki.run('wiki_search', { query: 'checkpoint journaling', scope, include_raw: true });
    if (!('results' in hits)) throw new Error('Expected scoped results.');
    expect(hits.results.some(row => row.kind === 'raw')).toBe(scope !== 'wiki');
    expect(hits.results.some(row => row.kind === 'wiki')).toBe(scope !== 'raw');
  }
  setDate('2025-04-05T00:00:00Z');
  expect(await wiki.run('wiki_read', { slug: 'postgresql-wal' })).toMatchObject({ freshness_warning: expect.stringContaining('35 days') });

  const index = store.resolve('.wiki-index.sqlite');
  const readDb = () => {
    const db = new DatabaseSync(index, { readOnly: true });
    try {
      return { docs: db.prepare('SELECT * FROM documents ORDER BY path').all(), links: db.prepare('SELECT * FROM links ORDER BY from_slug, to_slug').all() };
    } finally { db.close(); }
  };
  const snapshot = readDb();
  const oldCatalog = store.read('index.md');
  rmSync(index);
  store.write('index.md', '# Outdated catalog\n');
  expect(await wiki.run('wiki_rebuild_index', {})).toEqual({ wiki_pages: 16, raw_files: 17, engine: ranked.engine });
  expect(readDb()).toEqual(snapshot);
  expect(store.read('index.md')).toBe(oldCatalog);
});

it('ranks and filters deterministically when SQLite FTS5 is unavailable', async () => {
  const { wiki, store } = await wikiFixture({}, true);
  await wiki.run('wiki_upsert_page', page({ title: 'Nginx upstream connections' }));
  await wiki.run('wiki_upsert_page', page({ slug: 'gateway-settings', title: 'Gateway settings' }));
  store.write('aliases.json', json({ proxy: 'nginx' }));
  const outcome = await wiki.run('wiki_search', { query: 'proxy' });
  expect(outcome).toMatchObject({ engine: 'memory-bm25', results: [{ slug: 'nginx' }, { slug: 'gateway-settings' }] });
});

it('matches a canonical slug via its aliases even when the title and facts omit the slug', async () => {
  const { wiki, store } = await wikiFixture();
  store.write('aliases.json', json({ pg: 'postgresql', psql: 'postgresql' }));
  await wiki.run('wiki_upsert_page', page({ slug: 'postgresql', title: 'Shared infrastructure component' }));
  expect(await wiki.run('wiki_search', { query: 'pg' })).toMatchObject({ results: [{ slug: 'postgresql' }] });
});

it('replaces a corrupt derived database without changing the source page', async () => {
  const { wiki, store } = await wikiFixture();
  await wiki.run('wiki_upsert_page', page());
  const filename = store.resolve('.wiki-index.sqlite');
  const source = store.read('wiki/entities/nginx.md');
  writeFileSync(filename, 'Simulated invalid SQLite file from a service migration.');
  await expect(wiki.run('wiki_rebuild_index', {})).resolves.toMatchObject({ wiki_pages: 1 });
  expect(await wiki.run('wiki_search', { query: 'nginx' })).toMatchObject({ results: [{ slug: 'nginx' }] });
  expect(store.read('wiki/entities/nginx.md')).toBe(source);
});

it('finds index errors, orphan links, raw drift, missing provenance and stale zero-recall pages', async () => {
  const { wiki, store, setDate } = await wikiFixture();
  await wiki.run('wiki_prepare_batches', {});
  await wiki.run('wiki_upsert_page', page({ links: ['missing-upstream'], confidence: 'low' }));
  store.write(exampleSource, exampleQuote.replace('60', '75') + '\n');
  const good = store.pages()[0];
  const broken = serialize({
    ...good.data, slug: 'invalid-nginx',
    entries: [Object.fromEntries(Object.entries(fact()).filter(([key]) => key !== 'source_ref'))],
  }, 'Nginx configuration details\n'.repeat(201));
  store.write('wiki/entities/invalid-nginx.md', broken);
  store.write('index.md', '# Wiki index\n- [Retired service](wiki/entities/retired-service.md)\n');
  setDate('2025-04-05T00:00:00Z');
  const result = await wiki.run('wiki_lint', {});
  if (!('issues' in result)) throw new Error('Expected lint findings.');
  expect(new Set(result.issues.map(issue => issue.code))).toEqual(new Set([
    'broken-link', 'orphan', 'raw-sha-drift', 'stale-unrecalled', 'index-mismatch', 'missing-provenance',
    'invalid-frontmatter', 'low-confidence-single-source', 'page-bloat',
  ]));
  expect(result.issues.filter(issue => issue.code === 'index-mismatch')).toHaveLength(2);
});

it('archives a page, marks live links without altering source content, and increments affected revisions', async () => {
  const { wiki, store } = await wikiFixture();
  await wiki.run('wiki_upsert_page', page());
  await wiki.run('wiki_upsert_page', page({
    slug: 'gateway-rollout', title: 'Gateway rollout', entries: [fact({ claim: 'The rollout covers [[nginx]].' })],
  }));
  const original = readFileSync(store.resolve(exampleSource));
  await expect(wiki.run('wiki_archive', { slug: 'nginx', expected_rev: 1 }))
    .resolves.toMatchObject({ path: '_archive/nginx.md', marked_pages: 1 });
  expect(store.read('index.md')).not.toContain('wiki/entities/nginx.md');
  expect(store.pages()[0]).toMatchObject({ body: expect.stringContaining('[[nginx]] (archived)'), data: { rev: 2 } });
  expect(store.read('log.md')).toContain('archive nginx');
  expect(await wiki.run('wiki_search', { query: 'nginx' })).toMatchObject({ results: [{ slug: 'gateway-rollout' }] });
  expect(await wiki.run('wiki_lint', {})).toMatchObject({ counts: { error: 0 } });
  expect(readFileSync(store.resolve(exampleSource))).toEqual(original);
  await expect(wiki.run('wiki_upsert_page', page())).rejects.toMatchObject({ code: 'E_ARCHIVED' });
});

it('recovers a pending file transaction before rebuilding the catalog', async () => {
  const { wiki, store } = await wikiFixture();
  await wiki.run('wiki_upsert_page', page());
  const first = store.pages()[0];
  const filename = 'wiki/entities/gateway-settings.md';
  store.write('.wiki-transaction.json', json([[filename, serialize({
    ...first.data, slug: 'gateway-settings', title: 'Gateway settings',
  }, 'Gateway settings use the same proxy configuration.\n')]]));
  await expect(wiki.run('wiki_orient', {})).rejects.toMatchObject({ code: 'E_RECOVERY_REQUIRED' });
  await expect(wiki.run('wiki_rebuild_index', {})).resolves.toMatchObject({ wiki_pages: 2 });
  expect(store.pending()).toBe(false);
  expect(store.read('index.md')).toContain(filename);
});

it('enforces CAS across independent Node processes using the standalone bundle', async () => {
  const { wiki, store } = await wikiFixture();
  await wiki.run('wiki_upsert_page', page());
  const exec = promisify(execFile);
  const entry = path.join(projectRoot, 'plugin', 'index.mjs');
  const invoke = (id: string) => exec(process.execPath, [
    entry, 'wiki_upsert_page', JSON.stringify({ slug: 'nginx', expected_rev: 1, entries: [fact({ id })] }),
    JSON.stringify({ wikiRoot: store.root }),
  ]);
  const results = await Promise.allSettled([invoke('F-02'), invoke('F-03')]);
  expect(results.filter(value => value.status === 'fulfilled')).toHaveLength(1);
  const rejected = results.find(value => value.status === 'rejected');
  expect(rejected?.reason.stderr).toContain('E_REV_CONFLICT');
  expect(store.pages()[0].data.rev).toBe(2);
});

it('rejects traversal and external hard-linked raw sources', async () => {
  const { wiki, store, root } = await wikiFixture();
  const { writeFile, link } = await import('node:fs/promises');
  const external = path.join(root, 'service-config.md');
  await writeFile(external, '# Service config\n');
  await link(external, path.join(store.root, 'raw', 'external.md'));
  await expect(wiki.run('wiki_trace', { source_ref: 'raw/../SCHEMA.md' })).rejects.toMatchObject({ code: 'E_PATH_INVALID' });
  await expect(wiki.run('wiki_trace', { source_ref: 'raw/external.md' })).rejects.toMatchObject({ code: 'E_PATH_INVALID' });
  expect(store.rawPaths()).toEqual([exampleSource]);
});

it('supports numbered wiki_trace, EOF clamping, pagination, wiki_read line budgets, and intake previews', async () => {
  const { wiki, store } = await wikiFixture();
  const bigLines = [
    '---',
    'title: Large Trace Sample',
    'category: Web',
    '---',
    '# Large Trace Sample',
    ...Array.from({ length: 350 }, (_, index) => `Line payload ${index + 1}`),
  ];
  store.write('raw/primary/large.md', bigLines.join('\n') + '\n');

  // Intake metadata includes bytes, total_lines, and frontmatter/heading preview.
  const prepared = await wiki.run('wiki_prepare_batches', {}) as {
    batches: { documents: { path: string; bytes: number; total_lines: number; preview: string }[] }[];
  };
  const largeDoc = prepared.batches.flatMap(b => b.documents).find(d => d.path === 'raw/primary/large.md');
  expect(largeDoc).toMatchObject({
    path: 'raw/primary/large.md',
    total_lines: 355,
  });
  expect(largeDoc!.bytes).toBeGreaterThan(5000);
  expect(largeDoc!.preview).toContain('title=Large Trace Sample');
  expect(largeDoc!.preview).toContain('category=Web');

  // Unbounded trace auto-paginates large files and returns next_source_ref.
  const firstPage = await wiki.run('wiki_trace', { source_ref: 'raw/primary/large.md', numbered: true }) as {
    start_line: number; end_line: number; total_lines: number; truncated: boolean; clamped: boolean; next_source_ref?: string; text: string;
  };
  expect(firstPage).toMatchObject({
    start_line: 1, end_line: 300, total_lines: 355, truncated: true, clamped: false,
    next_source_ref: 'raw/primary/large.md#L301-L355',
  });
  expect(firstPage.text.startsWith('L1: ---\nL2: title: Large Trace Sample')).toBe(true);

  // Out-of-bounds end line clamps to EOF, and short #L350-355 syntax is accepted.
  const clamped = await wiki.run('wiki_trace', { source_ref: 'raw/primary/large.md#L350-500', numbered: true }) as {
    start_line: number; end_line: number; total_lines: number; clamped: boolean; truncated: boolean; text: string;
  };
  expect(clamped).toMatchObject({
    start_line: 350, end_line: 355, total_lines: 355, clamped: true, truncated: false,
  });
  expect(clamped.text).toContain('L355: Line payload 350');

  const shortRange = await wiki.run('wiki_trace', { source_ref: 'raw/primary/large.md#L5-5' }) as { text: string };
  expect(shortRange.text).toBe('# Large Trace Sample');

  // Start line beyond EOF still errors, reporting total_lines.
  await expect(wiki.run('wiki_trace', { source_ref: 'raw/primary/large.md#L999' }))
    .rejects.toMatchObject({ code: 'E_PATH_INVALID', details: { total_lines: 355 } });

  // wiki_read reports line_count and remaining_lines before the 200-line ceiling.
  await wiki.run('wiki_upsert_page', page());
  const readResult = await wiki.run('wiki_read', { slug: 'nginx' }) as { line_count: number; remaining_lines: number };
  expect(readResult.line_count).toBeGreaterThan(10);
  expect(readResult.line_count + readResult.remaining_lines).toBe(200);

  // Parallel pure reads execute cleanly without exclusive lock contention.
  const parallelReads = await Promise.all(Array.from({ length: 16 }, () => Promise.all([
    wiki.run('wiki_trace', { source_ref: `${exampleSource}#L2` }),
    wiki.run('wiki_read', { slug: 'nginx' }),
    wiki.run('wiki_list_staging', { summary_only: true }),
  ])));
  expect(parallelReads).toHaveLength(16);
});
