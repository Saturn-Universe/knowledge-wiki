import { execFileSync } from 'node:child_process';
import { mkdirSync, renameSync, rmSync, rmdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { dreamStatePath, json, logRows, markdown } from '../plugin/src/store.js';
import { exampleQuote, exampleSource, fact, page, wikiFixture } from './helpers.js';

const git = (root: string, ...args: string[]) => execFileSync('git', [
  '-C', root, '-c', 'user.name=Wiki Test', '-c', 'user.email=wiki-test@localhost',
  '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null', ...args,
], { encoding: 'utf8', windowsHide: true }).trimEnd();

it('requires both default gates after a checkpoint and resets activity without counting its audit row', async () => {
  const { wiki, store, setDate } = await wikiFixture();
  rmSync(store.resolve(exampleSource));
  await expect(wiki.run('wiki_dream_status', {})).resolves.toMatchObject({
    due: false, last_dream_at: null, hours_since_last: null, activity_since_last: 0,
  });
  store.write(exampleSource, `# Nginx proxy\n${exampleQuote}\n`);
  await expect(wiki.run('wiki_dream_status', {})).resolves.toMatchObject({ due: true, activity_since_last: 1 });
  await wiki.run('wiki_dream_checkpoint', { summary: 'Daily review', actions_taken: { read: 1, repaired: 0 } });
  setDate('2025-03-02T00:00:00Z');
  await expect(wiki.run('wiki_dream_status', {})).resolves.toMatchObject({
    due: false, hours_since_last: 24, activity_since_last: 0,
  });
  await expect(wiki.run('wiki_dream_checkpoint', { summary: 'Daily review', actions_taken: { repaired: 0, read: 1 } }))
    .resolves.toMatchObject({ checkpointed: false, last_dream_at: '2025-03-01T00:00:00.000Z' });
  await wiki.run('wiki_upsert_page', page());
  await expect(wiki.run('wiki_dream_status', {})).resolves.toMatchObject({
    due: false, hours_since_last: 24, activity_since_last: 1,
  });
  for (let i = 1; i <= 4; i++) store.write(`raw/service-${i}.md`, `# Service ${i}\n`);
  setDate('2025-03-01T23:59:59Z');
  await expect(wiki.run('wiki_dream_status', {})).resolves.toMatchObject({ due: false, activity_since_last: 5 });
  setDate('2025-03-02T00:00:00Z');
  await expect(wiki.run('wiki_dream_status', {})).resolves.toMatchObject({ due: true, hours_since_last: 24, activity_since_last: 5 });
  await wiki.run('wiki_dream_checkpoint', { summary: 'Checked service notes' });
  await expect(wiki.run('wiki_dream_status', {})).resolves.toMatchObject({ due: false, hours_since_last: 0, activity_since_last: 0 });
  expect(logRows(store.read('log.md')).filter(row => row.includes(' dream '))).toHaveLength(2);
});

it('counts raw edits and removals against the checkpoint even when the log rotates', async () => {
  const { wiki, store, setDate } = await wikiFixture({ dreamMinHours: 2, dreamMinActivity: 3 });
  store.write('raw/scheduler.md', '# Scheduler\n');
  store.write('log.md', markdown('# Wiki operation log', Array.from({ length: 500 }, (_, index) =>
    `- 2025-03-01T00:00:00.000Z update service-${index}`)));
  await wiki.run('wiki_dream_checkpoint', { summary: 'Reviewed the service catalog' });
  expect(store.read('log-2025.md')).toContain('update service-0');
  await expect(wiki.run('wiki_dream_status', {})).resolves.toMatchObject({ due: false, activity_since_last: 0 });
  setDate('2025-03-01T02:00:00Z');
  store.write(exampleSource, store.read(exampleSource)! + 'A new note.\n');
  rmSync(store.resolve('raw/scheduler.md'));
  await expect(wiki.run('wiki_dream_status', {})).resolves.toMatchObject({
    due: false, hours_since_last: 2, activity_since_last: 2,
  });
  await wiki.run('wiki_upsert_page', page());
  await expect(wiki.run('wiki_dream_status', {})).resolves.toMatchObject({ due: true, activity_since_last: 3 });
});

it('corrects three drifted facts, repairs two links, merges duplicates and archives stale knowledge in one revertible commit', async () => {
  const { wiki, store, setDate } = await wikiFixture();
  const observed = [
    { slug: 'request-timeout', before: 'Requests time out after 10 seconds.', after: 'Requests time out after 20 seconds.' },
    { slug: 'retry-policy', before: 'Workers attempt one retry.', after: 'Workers attempt two retries.' },
    { slug: 'health-probe', before: 'Probes run every five seconds.', after: 'Probes run every ten seconds.' },
  ];
  const settings = 'raw/primary/deployment-settings.md';
  const retired = 'raw/primary/retired-scheduler.md';
  const retiredQuote = 'The old scheduler queues hourly builds.';
  store.write(settings, observed.map(item => item.before).join('\n') + '\n');
  store.write(retired, retiredQuote + '\n');
  await wiki.run('wiki_prepare_batches', {});
  for (const [index, item] of observed.entries()) {
    await wiki.run('wiki_upsert_page', page({ slug: item.slug, title: item.slug, entries: [fact({
      claim: item.before, evidence_quote: item.before, source_ref: `${settings}#L${index + 1}`,
    })] }));
    await wiki.run('wiki_search', { query: item.slug, limit: 1 });
  }
  const oldFacts = new Map(store.pages().map(item => [item.data.slug, item.data.entries[0]]));
  await wiki.run('wiki_upsert_page', page({ slug: 'edge-proxy', title: 'Edge proxy' }));
  await wiki.run('wiki_upsert_page', page({
    slug: 'edge-duplicate', title: 'Edge proxy settings', links: ['retry-policy'], entries: [
      fact({ id: 'D-01' }),
      fact({ claim: 'A reload applies the new setting.', source_ref: exampleSource + '#L3',
        evidence_quote: 'A reload applies the new setting.' }),
    ],
  }));
  const originalDuplicate = store.read('wiki/entities/edge-duplicate.md');
  const [unused, unique] = store.pages().find(item => item.data.slug === 'edge-duplicate')!.data.entries;
  expect(unused.id).toBe('D-01');
  store.write('aliases.json', json({ 'edge-settings': 'legacy-edge', 'legacy-edge': 'edge-duplicate' }));
  await wiki.run('wiki_upsert_page', page({
    slug: 'deployment-checklist', title: 'Deployment checklist',
    links: ['edge-duplicate', 'edge-settings', 'old-timeout', 'obsolete-settings'],
  }));
  await wiki.run('wiki_upsert_page', page({ slug: 'retired-scheduler', title: 'Retired scheduler', entries: [
    fact({ claim: retiredQuote, evidence_quote: retiredQuote, source_ref: retired + '#L1' }),
  ] }));
  await wiki.run('wiki_commit', { init_repo: true, message: 'Baseline before Dreaming' });
  const baseline = git(store.root, 'rev-parse', 'HEAD^{tree}');

  store.write(settings, observed.map(item => item.after).join('\n') + '\n');
  rmSync(store.resolve(retired));
  setDate('2025-04-05T00:00:00Z');
  await expect(wiki.run('wiki_dream_status', {})).resolves.toMatchObject({
    due: true, stale_candidates: ['retired-scheduler'], broken_link_pages: ['deployment-checklist'],
  });
  await expect(wiki.run('wiki_lint', {})).resolves.toMatchObject({ counts: { error: 4 } });
  for (const [index, item] of observed.entries()) {
    const source_ref = `${settings}#L${index + 1}`;
    await expect(wiki.run('wiki_trace', { source_ref })).resolves.toMatchObject({ text: item.after });
    await wiki.run('wiki_upsert_page', { slug: item.slug, expected_rev: 1, entries: [fact({
      id: 'F-02', claim: item.after, evidence_quote: item.after, source_ref,
      valid_from: '2025-04-05', as_of: '2025-04-05', supersede_entry_id: 'F-01',
    })] });
    await expect(wiki.run('wiki_read', { slug: item.slug })).resolves.toMatchObject({ frontmatter: { entries: [
      { ...oldFacts.get(item.slug), valid_to: '2025-04-05' },
      { id: 'F-02', claim: item.after, valid_to: null, source_ref },
    ] } });
  }
  await wiki.run('wiki_repair_links', {
    slug: 'deployment-checklist', expected_rev: 1, replace_links: [{ from: 'old-timeout', to: 'request-timeout' }],
    remove_links: ['obsolete-settings'], add_links: ['health-probe'], register_aliases: { 'old-probe': 'health-probe' },
  });
  const merge = await wiki.run('wiki_merge_pages', {
    source_slug: 'edge-duplicate', target_slug: 'edge-proxy', expected_source_rev: 1, expected_target_rev: 1,
    reason: 'Both pages describe the same proxy configuration.',
  });
  expect(merge).toMatchObject({ rev: 2, rewritten_pages: ['deployment-checklist'] });
  await wiki.run('wiki_archive', { slug: 'retired-scheduler', expected_rev: 1, reason: 'This scheduler was replaced.' });
  expect(store.aliases()).toEqual({
    'edge-duplicate': 'edge-proxy', 'edge-settings': 'edge-proxy', 'legacy-edge': 'edge-proxy', 'old-probe': 'health-probe',
  });
  expect(store.read('_archive/edge-duplicate.md')).toBe(originalDuplicate);
  expect(store.read('_archive/retired-scheduler.md')).toContain(retiredQuote);
  expect(store.read('index.md')).not.toMatch(/edge-duplicate|retired-scheduler/);
  await expect(wiki.run('wiki_read', { slug: 'edge-settings' })).resolves.toMatchObject({
    frontmatter: { slug: 'edge-proxy', entries: [{ id: 'F-01' }, { ...unique, id: 'F-02' }] },
    inbound_links: ['deployment-checklist'],
    markdown: expect.stringContaining('[[retry-policy]]'),
  });
  await expect(wiki.run('wiki_read', { slug: 'deployment-checklist' })).resolves.toMatchObject({
    frontmatter: { rev: 3 }, markdown: expect.stringContaining('[[edge-proxy]]'),
  });
  expect(store.read('wiki/entities/deployment-checklist.md')).not.toMatch(/\[\[(?:edge-duplicate|edge-settings|old-timeout|obsolete-settings)\]\]/);
  await expect(wiki.run('wiki_lint', {})).resolves.toMatchObject({ counts: { error: 0 } });
  const upkeep = await wiki.run('wiki_commit', { message: 'Correct and consolidate the published Wiki' });
  if (!('sha' in upkeep) || typeof upkeep.sha !== 'string') throw new Error('Expected the maintenance commit.');
  await wiki.run('wiki_dream_checkpoint', { summary: 'Corrected deployments and consolidated proxy notes',
    actions_taken: { corrected: 3, repaired: 2, merged: 1, archived: 1 } });
  await expect(wiki.run('wiki_dream_status', {})).resolves.toMatchObject({ due: false, activity_since_last: 0 });
  expect(store.read('log.md')).toContain('archive retired-scheduler rev=1 reason="This scheduler was replaced."');
  expect(store.read('log.md')).toContain('dream summary="Corrected deployments');
  expect(git(store.root, 'rev-list', '--count', 'HEAD')).toBe('2');
  expect(git(store.root, 'ls-tree', '-r', '--name-only', 'HEAD')).not.toContain(dreamStatePath);
  expect(git(store.root, 'check-ignore', '--', dreamStatePath)).toBe(dreamStatePath);
  git(store.root, 'stash', 'push', '-m', 'Keep the local checkpoint audit', '--', 'log*.md');
  git(store.root, 'revert', '--no-edit', upkeep.sha);
  expect(git(store.root, 'rev-parse', 'HEAD^{tree}')).toBe(baseline);
  await wiki.run('wiki_rebuild_index', {});
  await expect(wiki.run('wiki_read', { slug: 'edge-settings' })).resolves.toMatchObject({
    frontmatter: { slug: 'edge-duplicate', rev: 1 }, inbound_links: ['deployment-checklist'],
  });
  await expect(wiki.run('wiki_read', { slug: 'request-timeout' })).resolves.toMatchObject({
    frontmatter: { entries: [oldFacts.get('request-timeout')] },
  });
  await expect(wiki.run('wiki_search', { query: 'retired scheduler' })).resolves.toMatchObject({
    results: expect.arrayContaining([expect.objectContaining({ slug: 'retired-scheduler' })]),
  });
  expect(store.pageFiles('_archive')).toEqual([]);
  expect(store.read(dreamStatePath)).toBeDefined();
}, 45_000);

it('rejects stale or unsafe repairs before changing page, log or aliases', async () => {
  const { wiki, store } = await wikiFixture({ redactPatterns: ['\\bblocked-label\\b'] });
  await wiki.run('wiki_upsert_page', page({ links: ['lost-upstream'] }));
  await wiki.run('wiki_upsert_page', page({ slug: 'upstream' }));
  await wiki.run('wiki_upsert_page', page({ slug: 'retired-upstream' }));
  await wiki.run('wiki_archive', { slug: 'retired-upstream' });
  store.write('aliases.json', json({ 'current-upstream': 'upstream' }));
  const files = ['wiki/entities/nginx.md', 'aliases.json', 'index.md', 'log.md'];
  const before = files.map(file => store.read(file));
  const repair = { slug: 'nginx', expected_rev: 1 };
  for (const [input, code] of [
    [{ ...repair, expected_rev: 2 }, 'E_REV_CONFLICT'],
    [{ ...repair, add_links: ['current-upstream'] }, 'E_NOT_FOUND'],
    [{ ...repair, replace_links: [{ from: 'lost-upstream', to: 'retired-upstream' }] }, 'E_NOT_FOUND'],
    [{ ...repair, register_aliases: { one: 'two', two: 'one' } }, 'E_SCHEMA_VIOLATION'],
    [{ ...repair, register_aliases: { 'current-upstream': 'nginx' } }, 'E_SCHEMA_VIOLATION'],
    [{ ...repair, register_aliases: { 'upstream': 'nginx' } }, 'E_SCHEMA_VIOLATION'],
    [{ ...repair, register_aliases: { 'blocked-label': 'upstream' } }, 'E_SECRET_DETECTED'],
  ]) await expect(wiki.run('wiki_repair_links', input)).rejects.toMatchObject({ code });
  await expect(wiki.run('wiki_archive', { slug: 'nginx', reason: 'blocked-label' }))
    .rejects.toMatchObject({ code: 'E_SECRET_DETECTED' });
  await expect(wiki.run('wiki_dream_checkpoint', { summary: 'blocked-label' }))
    .rejects.toMatchObject({ code: 'E_SECRET_DETECTED' });
  expect(files.map(file => store.read(file))).toEqual(before);
  expect(store.read(dreamStatePath)).toBeUndefined();
  expect(store.pending()).toBe(false);
});

it('refuses a merge that would exceed the page limit or fail either CAS check', async () => {
  const { wiki, store } = await wikiFixture();
  for (const slug of ['source-page', 'target-page']) {
    await wiki.run('wiki_upsert_page', page({
      slug, entries: Array.from({ length: 12 }, (_, index) => fact({
        id: `F-${index + 1}`, claim: `Deployment configuration ${slug} option ${index + 1}.`,
      })),
    }));
  }
  const merge = { source_slug: 'source-page', target_slug: 'target-page', expected_source_rev: 1, expected_target_rev: 1 };
  await expect(wiki.run('wiki_merge_pages', { ...merge, expected_source_rev: 2 }))
    .rejects.toMatchObject({ code: 'E_REV_CONFLICT', details: { slug: 'source-page' } });
  await expect(wiki.run('wiki_merge_pages', { ...merge, expected_target_rev: 2 }))
    .rejects.toMatchObject({ code: 'E_REV_CONFLICT', details: { slug: 'target-page' } });
  await expect(wiki.run('wiki_merge_pages', merge)).rejects.toMatchObject({ code: 'E_PAGE_BLOAT' });
  expect(store.aliases()).toEqual({});
  expect(store.pageFiles('_archive')).toEqual([]);
  expect(store.pages().map(item => item.data.rev)).toEqual([1, 1]);
});

it('recovers the merge, remapped conflict and redirected index after interrupted SQLite replacement', async () => {
  const { wiki, store } = await wikiFixture();
  await wiki.run('wiki_upsert_page', page());
  await wiki.run('wiki_upsert_page', page({
    slug: 'proxy-settings', entries: [
      fact({ claim: 'Configuration requires a reload.' }),
      fact({ id: 'F-02', claim: 'Configuration is applied without a restart.', conflict_with: 'F-01' }),
    ],
  }));
  await wiki.run('wiki_upsert_page', page({ slug: 'proxy-runbook', entries: [
    fact({ claim: 'Review [[proxy-settings|the proxy settings]] before a rollout.' }),
  ] }));
  const index = store.resolve('.wiki-index.sqlite');
  renameSync(index, store.resolve('.wiki-previous.tmp'));
  mkdirSync(index);
  await expect(wiki.run('wiki_merge_pages', {
    source_slug: 'proxy-settings', target_slug: 'nginx', expected_source_rev: 1, expected_target_rev: 1,
  })).rejects.toThrow();
  expect(store.pending()).toBe(true);
  await expect(wiki.run('wiki_dream_status', {})).rejects.toMatchObject({ code: 'E_RECOVERY_REQUIRED' });
  rmdirSync(index);
  await wiki.run('wiki_rebuild_index', {});
  expect(store.pending()).toBe(false);
  expect(store.read('log.md')!.match(/ merge proxy-settings /g)).toHaveLength(1);
  await expect(wiki.run('wiki_read', { slug: 'proxy-settings' })).resolves.toMatchObject({
    frontmatter: { status: 'conflict', entries: [{ id: 'F-01' }, { id: 'F-03' }, { id: 'F-02', conflict_with: 'F-03' }] },
    inbound_links: ['proxy-runbook'],
  });
  expect(store.read('wiki/entities/proxy-runbook.md')).toContain('[[nginx|the proxy settings]]');
  const sqlite = new DatabaseSync(index, { readOnly: true });
  try {
    expect(sqlite.prepare('SELECT to_slug FROM links WHERE from_slug = ?').all('proxy-runbook')).toEqual([{ to_slug: 'nginx' }]);
  } finally { sqlite.close(); }
});
