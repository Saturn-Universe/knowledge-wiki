import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { Wiki } from '../plugin/src/tools.js';
import { exampleQuote, exampleSource, fact, page, projectRoot, wikiFixture, workspace } from './helpers.js';

const git = (root: string, ...args: string[]) => execFileSync('git', [
  '-C', root, '-c', 'user.name=Wiki Test', '-c', 'user.email=wiki-test@localhost',
  '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null', ...args,
], { encoding: 'utf8', windowsHide: true }).trimEnd();
const entries = (output: string) => output.split('\n').filter(Boolean);

function parent(root: string) {
  git(root, 'init', '--quiet', '--template=');
  writeFileSync(path.join(root, 'worktree.md'), 'Workspace notes\n');
  git(root, 'add', '--', 'worktree.md');
  git(root, 'commit', '--quiet', '-m', 'Workspace baseline');
  return git(root, 'rev-parse', 'HEAD');
}

it('requires an explicit nested Wiki repository even when the workspace has a Git parent', async () => {
  const { wiki, root, store } = await wikiFixture();
  const outside = parent(root);
  await wiki.run('wiki_upsert_page', page());
  await expect(wiki.run('wiki_commit', {})).rejects.toMatchObject({ code: 'E_GIT_NOT_INITIALIZED' });
  expect(existsSync(store.resolve('.git'))).toBe(false);
  expect(git(root, 'rev-parse', 'HEAD')).toBe(outside);
  expect(git(root, 'diff', '--cached', '--name-only')).toBe('');
  expect(await wiki.run('wiki_lint', {})).toMatchObject({ issues: [expect.objectContaining({ code: 'orphan' })] });
});

it('commits only controlled files once and keeps the outer repo and unrelated staged files intact', async () => {
  const { wiki, root, store } = await wikiFixture();
  const outside = parent(root);
  await wiki.run('wiki_upsert_page', page());
  await wiki.run('wiki_search', { query: 'nginx' });
  await wiki.run('wiki_stage_entry', page({ slug: 'reload' }));
  store.write('local-notes.md', 'Local test workspace notes\n');
  store.write('.wiki-fixture.tmp', 'Local scratch file\n');
  const baseline = await wiki.run('wiki_commit', { init_repo: true, message: 'Publish baseline' });
  expect(baseline).toMatchObject({ committed: true, summary: 'Publish baseline', sha: expect.stringMatching(/^[a-f0-9]{40,64}$/) });
  expect(entries(git(store.root, 'ls-tree', '-r', '--name-only', 'HEAD'))).toEqual([
    '.gitignore', 'SCHEMA.md', 'aliases.json', 'index.md', 'log.md', 'raw/manifest.json', 'wiki/entities/nginx.md',
  ]);
  for (const ignored of ['.wiki-index.sqlite', 'staging/nginx.md', '_meta/recalls.md', '.wiki-transaction.json', '.wiki-fixture.tmp']) {
    expect(git(store.root, 'check-ignore', '--', ignored)).toBe(ignored);
  }
  expect(git(root, 'rev-parse', 'HEAD')).toBe(outside);
  expect(git(root, 'diff', '--cached', '--name-only')).toBe('');
  git(store.root, 'add', '--', 'local-notes.md');
  await expect(wiki.run('wiki_commit', {})).resolves.toEqual({ committed: false, no_changes: true });
  await wiki.run('wiki_promote_staging', { slug: 'reload', expected_base_rev: 0 });
  await expect(wiki.run('wiki_commit', {})).resolves.toMatchObject({
    committed: true, files: ['index.md', 'log.md', 'wiki/entities/reload.md'],
  });
  expect(git(store.root, 'diff', '--cached', '--name-only')).toBe('local-notes.md');
  expect(entries(git(store.root, 'ls-tree', '-r', '--name-only', 'HEAD'))).not.toContain('local-notes.md');
  expect(git(store.root, 'rev-list', '--count', 'HEAD')).toBe('2');
}, 25_000);

it('detects published changes and rebuilds the pre-publication knowledge state after Git revert', async () => {
  const root = workspace();
  const wiki = new Wiki(root, {}, { defaultTemplate: path.join(projectRoot, 'templates', 'default-schema.md') });
  const store = wiki.store;
  await wiki.run('wiki_init', { initGit: true });
  expect(existsSync(store.resolve('.git'))).toBe(true);
  git(store.root, 'config', '--local', 'user.name', '');
  git(store.root, 'config', '--local', 'user.email', '');
  store.write(exampleSource, `# Nginx\n${exampleQuote}\n`);
  await wiki.run('wiki_commit', { message: 'Initialize Wiki' });
  expect(git(store.root, 'show', '-s', '--format=%an <%ae>', 'HEAD')).toBe('Saturn Knowledge Wiki <wiki@localhost>');
  expect(execFileSync('git', ['-C', store.root, 'config', '--local', '--get', 'user.name'], { encoding: 'utf8' }).trim()).toBe('');
  const baseline = git(store.root, 'rev-parse', 'HEAD^{tree}');
  await wiki.run('wiki_stage_entry', page({ entries: [fact()] }));
  await expect(wiki.run('wiki_lint', {})).resolves.toMatchObject({ issues: [] });
  await wiki.run('wiki_promote_staging', { slug: 'nginx', expected_base_rev: 0 });
  await expect(wiki.run('wiki_lint', {})).resolves.toMatchObject({ issues: expect.arrayContaining([
    expect.objectContaining({ code: 'uncommitted-changes', severity: 'info' }),
  ]) });
  const committed = await wiki.run('wiki_commit', { message: 'Publish Nginx\n\nVerified source lines' });
  expect(committed).toMatchObject({ committed: true, summary: 'Publish Nginx' });
  expect(git(store.root, 'show', '-s', '--format=%b', 'HEAD')).toBe('Verified source lines');
  await expect(wiki.run('wiki_search', { query: 'nginx' })).resolves.toMatchObject({ results: [{ slug: 'nginx' }] });
  git(store.root, 'revert', '--no-edit', 'HEAD');
  await wiki.run('wiki_rebuild_index', {});
  expect(git(store.root, 'rev-parse', 'HEAD^{tree}')).toBe(baseline);
  expect(store.read('index.md')).not.toContain('Nginx');
  expect(store.read('log.md')).not.toContain('promote');
  await expect(wiki.run('wiki_read', { slug: 'nginx' })).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
  await expect(wiki.run('wiki_search', { query: 'nginx' })).resolves.toMatchObject({ results: [] });
  await expect(wiki.run('wiki_commit', {})).resolves.toEqual({ committed: false, no_changes: true });
}, 25_000);

it('rejects a .git file pointing to the outer repository', async () => {
  const { wiki, root, store } = await wikiFixture();
  const outside = parent(root);
  store.write('.git', 'gitdir: ../.git\n');
  await expect(wiki.run('wiki_commit', { init_repo: true })).rejects.toMatchObject({ code: 'E_GIT_BOUNDARY' });
  expect(git(root, 'rev-parse', 'HEAD')).toBe(outside);
});

it('never falls back to the parent when the local .git directory is malformed', async () => {
  const { wiki, root, store } = await wikiFixture();
  const outside = parent(root);
  mkdirSync(store.resolve('.git'));
  await expect(wiki.run('wiki_commit', {})).rejects.toMatchObject({ code: 'E_GIT_FAILED' });
  expect(git(root, 'rev-parse', 'HEAD')).toBe(outside);
  expect(git(root, 'diff', '--cached', '--name-only')).toBe('');
});

it('does not leave staged additions behind when Git refuses a commit during a merge', async () => {
  const { wiki, store } = await wikiFixture();
  await wiki.run('wiki_commit', { init_repo: true });
  const before = git(store.root, 'rev-parse', 'HEAD');
  await wiki.run('wiki_upsert_page', page());
  writeFileSync(path.join(store.root, '.git', 'MERGE_HEAD'), `${before}\n`);
  await expect(wiki.run('wiki_commit', {})).rejects.toMatchObject({ code: 'E_GIT_FAILED' });
  expect(git(store.root, 'rev-parse', 'HEAD')).toBe(before);
  expect(git(store.root, 'diff', '--cached', '--name-only')).toBe('');
  expect(store.pageFiles()).toEqual(['wiki/entities/nginx.md']);
}, 25_000);

it('accepts an in-root gitdir file and ignores inherited Git redirects', async () => {
  const { wiki, root, store } = await wikiFixture();
  const outside = parent(root);
  git(store.root, 'init', '--quiet', '--template=', '--separate-git-dir', path.join(store.root, 'wiki', 'test-gitdir'));
  vi.stubEnv('GIT_DIR', path.join(root, '.git'));
  vi.stubEnv('GIT_WORK_TREE', root);
  vi.stubEnv('GIT_INDEX_FILE', path.join(root, '.git', 'index'));
  try {
    await expect(wiki.run('wiki_commit', {})).resolves.toMatchObject({ committed: true });
  } finally { vi.unstubAllEnvs(); }
  expect(git(root, 'rev-parse', 'HEAD')).toBe(outside);
  expect(git(root, 'diff', '--cached', '--name-only')).toBe('');
  expect(entries(git(store.root, 'ls-tree', '-r', '--name-only', 'HEAD'))).toEqual([
    '.gitignore', 'SCHEMA.md', 'aliases.json', 'index.md', 'log.md', 'raw/manifest.json',
  ]);
}, 25_000);
