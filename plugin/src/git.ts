import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { byPath, dreamStatePath } from './store.js';
import type { Store } from './store.js';
import { fail } from './types.js';
import type { Changes } from './types.js';

const ignoreRules = [
  '.wiki-index.sqlite', '.wiki-index.sqlite*', '_meta/recalls.md', '.wiki-transaction.json',
  '.wiki-*.tmp', '.wiki-*.tmp*', '.wiki-lock/', 'staging/',
  dreamStatePath,
];

export function planGitIgnore(store: Store, changes: Changes) {
  const before = store.read('.gitignore') ?? '';
  const rules = before.split(/\r?\n/);
  const lastNegation = rules.findLastIndex(rule => rule.startsWith('!'));
  const missing = ignoreRules.filter(rule => rules.lastIndexOf(rule) <= lastNegation);
  if (missing.length) changes.set('.gitignore', before + (before && !before.endsWith('\n') ? '\n' : '') + missing.join('\n') + '\n');
}

function git(store: Store, args: string[], options: { input?: string; index?: string; allowMissing?: boolean } = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const result = spawnSync('git', [
    '-C', store.root, '--git-dir=.git', '--no-optional-locks', '--literal-pathspecs',
    '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args,
  ], {
    env: { ...env, GIT_TERMINAL_PROMPT: '0', ...(options.index ? { GIT_INDEX_FILE: options.index } : {}) },
    input: options.input, encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024,
  });
  if (options.allowMissing && result.status === 1) return undefined;
  if (result.status !== 0) fail('E_GIT_FAILED', 'Git could not complete the Wiki operation.', { command: args[0] });
  return result.stdout;
}

function inside(root: string, candidate: string) {
  const relative = path.relative(root, candidate);
  return Boolean(relative) && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

function isolatedRepository(store: Store) {
  const marker = store.resolve('.git');
  if (!existsSync(marker)) return undefined;
  const root = realpathSync.native(store.root);
  const checkMetadata = (candidate: string) => {
    const actual = existsSync(candidate) ? realpathSync.native(candidate) : undefined;
    if (!actual || !inside(root, actual)) {
      fail('E_GIT_BOUNDARY', 'Git metadata must be inside the Wiki root.');
    }
    return actual;
  };
  if (lstatSync(marker).isFile()) {
    const target = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(readFileSync(marker, 'utf8'))?.[1];
    if (!target) fail('E_GIT_BOUNDARY', 'Invalid Wiki .git file.');
    checkMetadata(path.resolve(root, target));
  }
  const files = ['objects', 'HEAD', 'index', 'packed-refs', 'logs/HEAD'];
  const ref = git(store, ['symbolic-ref', '--quiet', 'HEAD'], { allowMissing: true })?.trim();
  if (ref) files.push(ref, `logs/${ref}`);
  const [worktree, directory, common, ...metadata] = git(store, [
    'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir',
    ...files.flatMap(name => ['--git-path', name]),
  ])!.trimEnd().split(/\r?\n/);
  if (path.relative(root, realpathSync.native(worktree)) !== '') {
    fail('E_GIT_BOUNDARY', 'The Git worktree must be the Wiki root.');
  }
  const [objects, ...state] = metadata;
  const roots = [directory, common, objects].map(checkMetadata);
  for (let target of state) {
    while (!existsSync(target) && inside(root, target)) target = path.dirname(target);
    checkMetadata(target);
  }
  return [...new Set(roots.map(item => path.relative(root, item).split(path.sep).join('/') + '/'))];
}

export function initializeGit(store: Store) {
  const current = isolatedRepository(store);
  if (current) return current;
  git(store, ['init', '--quiet', '--template=']);
  return isolatedRepository(store) ?? fail('E_GIT_FAILED', 'Git did not create a local repository.');
}

function controlled(file: string, metadata: string[]) {
  return !file.endsWith('/') &&
    /^(?:SCHEMA\.md|index\.md|aliases\.json|log[^/]*\.md|_meta\/topic-map\.md|raw\/manifest\.json|\.gitignore|(?:_meta\/topics|wiki|_archive)\/.+)$/.test(file) &&
    !metadata.some(directory => file.startsWith(directory)) &&
    !file.split('/').some(part => /^(?:\.git|\.wiki-lock|\.wiki-transaction\.json|\.wiki-index\.sqlite.*|\.wiki-.*\.tmp.*)$/i.test(part));
}

const nulPaths = (value: string) => value.split('\0').filter(Boolean);
const pathspec = ['--pathspec-from-file=-', '--pathspec-file-nul'];
const pathInput = (files: string[]) => files.join('\0') + '\0';

export function uncommittedChanges(store: Store) {
  const metadata = isolatedRepository(store);
  if (!metadata) return [];
  const status = git(store, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'])!;
  return [...new Set(nulPaths(status).map(record => record.slice(3)).filter(file => controlled(file, metadata)))].sort(byPath);
}

export function commitWiki(store: Store, input: { message?: string; init_repo?: boolean }) {
  const metadata = input.init_repo ? initializeGit(store) : isolatedRepository(store) ??
    fail('E_GIT_NOT_INITIALIZED', 'Run wiki_commit with init_repo or wiki_init with initGit.');

  const changes: Changes = new Map();
  planGitIgnore(store, changes);
  store.commit(changes, () => undefined);

  // Compare the working files against HEAD in an isolated index, independent of existing staged edits.
  const index = store.resolve(`.wiki-${randomUUID()}.tmp`);
  let files: string[];
  try {
    const head = git(store, ['rev-parse', '--verify', '--quiet', 'HEAD'], { allowMissing: true });
    if (head) git(store, ['read-tree', head.trim()], { index });
    const paths = new Set([...nulPaths(git(store, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { index })!), '.gitignore']);
    const selected = [...paths].filter(file => controlled(file, metadata));
    for (const file of selected) store.resolve(file);
    git(store, ['add', '--all', '--force', ...pathspec], { index, input: pathInput(selected) });
    files = nulPaths(git(store, ['diff', '--cached', '--name-only', '--no-renames', '-z'], { index })!).sort(byPath);
  } finally {
    rmSync(index, { force: true });
  }
  if (!files.length) return { committed: false, no_changes: true } as const;

  // A scoped native commit updates HEAD and the real index while retaining unrelated staged changes.
  const indexed = new Set(nulPaths(git(store, ['ls-files', '--cached', '-z'])!));
  const intents = files.filter(file => !indexed.has(file) && existsSync(store.resolve(file)));
  const identity: string[] = [];
  if (!git(store, ['config', '--get', 'user.name'], { allowMissing: true })?.trim()) identity.push('-c', 'user.name=Saturn Knowledge Wiki');
  if (!git(store, ['config', '--get', 'user.email'], { allowMissing: true })?.trim()) identity.push('-c', 'user.email=wiki@localhost');
  try {
    if (intents.length) git(store, ['add', '--intent-to-add', '--force', ...pathspec], { input: pathInput(intents) });
    git(store, [...identity, '-c', 'commit.gpgSign=false', 'commit', '--quiet', '--only',
      '-m', input.message ?? 'Update Knowledge Wiki', ...pathspec], { input: pathInput(files) });
  } catch (error) {
    if (intents.length) git(store, ['rm', '--cached', '--force', '--ignore-unmatch', ...pathspec], { input: pathInput(intents) });
    throw error;
  }
  const [sha, summary] = git(store, ['show', '-s', '--format=%H%n%s', 'HEAD'])!.trimEnd().split('\n');
  return { committed: true, sha: sha.trim(), summary, files } as const;
}
