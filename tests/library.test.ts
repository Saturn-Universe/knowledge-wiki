import {
  readdirSync,
  linkSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  realpathSync,
  existsSync,
} from 'node:fs';
import path from 'node:path';
import { expect, it, vi, afterEach } from 'vitest';
import { selectedWikiRoot, setupCommands, type CommandRegistrar } from '../plugin/src/library.js';
import { exampleSource, workspace, wikiFixture, page } from './helpers.js';
import { Wiki } from '../plugin/src/tools.js';
import plugin from '../plugin/src/index.js';

afterEach(() => vi.unstubAllEnvs());

function client(home: string, root: string, onNotify?: (text: string) => Promise<void>) {
  let execute!: Parameters<CommandRegistrar['registerCommand']>[1];
  setupCommands({
    registerCommand(name, handler) {
      expect(name).toBe('wiki');
      execute = handler;
    },
  });
  return async (args: string, confirm = true) => {
    let output = '';
    await execute({
      args,
      workspaceRoot: root,
      saturnHome: home,
      ui: {
        async select() {
          return null;
        },
        async input() {
          return null;
        },
        async confirm() {
          return confirm;
        },
        async notify(text) {
          await onNotify?.(text);
          output = text;
        },
        async page(_, text) {
          output = text;
        },
      },
    });
    return output;
  };
}

it('uses one named library from two workspaces, preserves explicit defaults and honors cancellation', async () => {
  const home = workspace(),
    a = workspace(),
    b = workspace(),
    call = client(home, a);
  expect(selectedWikiRoot(a, 'docs/wiki', home)).toBe(path.join(a, 'docs/wiki'));
  await call('create research', false);
  expect(existsSync(path.join(home, 'knowledge'))).toBe(false);
  await call('create research');
  const shared = selectedWikiRoot(a, undefined, home);
  expect(shared).toBe(realpathSync(path.join(home, 'knowledge/libraries/research')));
  expect(selectedWikiRoot(b, undefined, home)).toBe(path.join(b, '.saturn-wiki'));
  await client(home, b)('use research');
  expect(selectedWikiRoot(b, undefined, home)).toBe(shared);
  expect(await call('create research')).toContain('同名');
  expect(await call('create ../escape')).toContain('名称不可用');
  await call('reset');
  expect(selectedWikiRoot(a, 'old', home)).toBe(path.join(a, 'old'));
  rmSync(shared, { recursive: true });
  expect(() => selectedWikiRoot(b, undefined, home)).toThrow(/不可用/);
  await client(home, b)('reset');
  expect(selectedWikiRoot(b, undefined, home)).toBe(path.join(b, '.saturn-wiki'));
});

it('copies an existing Wiki independently and rebuilds the index without copying Git metadata', async () => {
  const { root, store, wiki } = await wikiFixture(),
    home = workspace();
  await wiki.run('wiki_prepare_batches', {});
  await wiki.run('wiki_upsert_page', page());
  const published = store.read('wiki/entities/nginx.md');
  expect(published).toBeDefined();
  mkdirSync(store.resolve('raw/.git'));
  writeFileSync(store.resolve('raw/.git/config'), 'private');
  mkdirSync(store.resolve('.git'));
  const file = store.resolve(exampleSource);
  const before = readFileSync(file, 'utf8');
  expect(await client(home, root)('import imported')).toContain('当前知识库');
  const target = selectedWikiRoot(root, undefined, home);
  expect(target).not.toBe(store.root);
  expect(existsSync(path.join(target, '.git'))).toBe(false);
  const copy = new Wiki(root, { wikiRoot: target });
  expect(copy.store.read(exampleSource)).toEqual(before);
  expect(existsSync(path.join(target, 'raw/.git'))).toBe(false);
  expect(copy.store.read('wiki/entities/nginx.md')).toEqual(published);
  expect(await copy.run('wiki_read', { slug: 'nginx' })).toMatchObject({
    frontmatter: { title: 'Nginx proxy' },
  });
  expect(store.read('wiki/entities/nginx.md')).toEqual(published);
  expect(await copy.run('wiki_search', { scope: 'raw', query: 'Nginx' })).toMatchObject({
    results: [{ path: exampleSource }],
  });
  copy.store.write(exampleSource, 'edited');
  expect(readFileSync(file, 'utf8')).toEqual(before);
});

it('switches an already loaded plugin and its worker, but never retargets a running tool chain', async () => {
  const home = workspace(),
    root = workspace();
  vi.stubEnv('SATURN_HOME', home);
  const { store } = await wikiFixture();
  const call = client(home, root);
  const handlers = new Map<
    string,
    { invoke: (input: unknown, context: { signal: AbortSignal; runId: string }) => Promise<unknown> }
  >();
  let dispose!: () => void | Promise<void>;
  plugin.setup(
    {
      workspaceRoot: root,
      pluginId: 'knowledge-wiki',
      registerTool(def, handler) {
        handlers.set(def.name, handler);
      },
      registerContextProvider() {},
      onDispose(fn) {
        dispose = fn;
      },
    },
    { readOnly: true },
  );
  const trace = (runId: string) =>
    handlers
      .get('wiki_trace')!
      .invoke({ source_ref: exampleSource }, { signal: new AbortController().signal, runId });
  try {
    expect(await call('connect shared ' + store.root)).toContain('当前知识库');
    expect(await trace('run-1')).toMatchObject({ outcome: { status: 'success' } });
    await call('reset');
    expect(await trace('run-1')).toMatchObject({ outcome: { status: 'error' } });
    expect(await trace('run-2')).toMatchObject({ outcome: { status: 'error' } });
    await call('use shared');
    expect(await trace('run-3')).toMatchObject({ outcome: { status: 'success' } });
  } finally {
    await dispose();
  }
});
it('rechecks names before publishing a snapshot and never blocks another workspace during copying', async () => {
  const { root, store } = await wikiFixture();
  const home = workspace(),
    other = workspace();
  const winner = client(home, other);
  const loser = client(home, root, async (text) => {
    if (text.includes('正在重建索引')) await winner('create research');
  });
  expect(await loser('import research')).toContain('名称冲突');
  expect(selectedWikiRoot(root, undefined, home)).toBe(store.root);
  const dest = selectedWikiRoot(other, undefined, home);
  expect(readdirSync(dest)).toEqual([]);
  expect(readdirSync(path.join(home, 'knowledge/libraries'))).toEqual(['research']);
});

it('abandons a snapshot on a hard link without switching or leaving temporary data', async () => {
  const { root, store } = await wikiFixture(),
    home = workspace();
  const filename = store.resolve(exampleSource);
  const original = readFileSync(filename);
  linkSync(filename, store.resolve('raw/linked.md'));
  const call = client(home, root);
  expect(await call('import broken')).toContain('未切换');
  expect(selectedWikiRoot(root, undefined, home)).toBe(store.root);
  expect(readdirSync(path.join(home, 'knowledge/libraries'))).toEqual([]);
  expect(readFileSync(filename)).toEqual(original);
});

it('fails closed on a damaged registry', () => {
  const home = workspace(),
    root = workspace();
  mkdirSync(path.join(home, 'knowledge'));
  writeFileSync(path.join(home, 'knowledge', 'libraries.json'), '{');
  expect(() => selectedWikiRoot(root, undefined, home)).toThrow(/损坏/);
});
