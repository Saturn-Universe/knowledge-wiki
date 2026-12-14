import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { copyFile, mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { Store } from './store.js';
import { Wiki } from './tools.js';

const namePattern = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const libraryName = z
  .string()
  .regex(namePattern)
  .refine(
    (n) =>
      !['local', 'default', 'constructor', 'prototype', 'con', 'prn', 'aux', 'nul'].includes(n) &&
      !/^(?:com|lpt)[1-9]$/.test(n),
  );
const registrySchema = z.strictObject({
  version: z.literal(1),
  libraries: z.record(
    libraryName,
    z.string().refine((v) => path.isAbsolute(v) && !/[\p{Cc}\p{Cf}]/u.test(v)),
  ),
  selections: z.record(z.string().regex(/^[a-f0-9]{64}$/), z.union([libraryName, z.literal('local')])),
});
type Registry = z.infer<typeof registrySchema>;
function key(workspace: string) {
  const dir = realpathSync(workspace);
  return createHash('sha256')
    .update(process.platform === 'win32' ? dir.toLowerCase() : dir)
    .digest('hex');
}
function registryFile(home: string) {
  return path.join(home, 'knowledge', 'libraries.json');
}
export function wikiHome() {
  return path.resolve(process.env.SATURN_HOME?.trim() || path.join(os.homedir(), '.saturn'));
}

class LibraryError extends Error {}
function readRegistry(home: string): Registry {
  const filename = registryFile(home);
  if (!existsSync(filename)) return { version: 1, libraries: {}, selections: {} };
  try {
    const info = lstatSync(filename);
    if (!info.isFile() || info.nlink !== 1 || info.size > 1024 * 1024) throw new Error();
    return registrySchema.parse(JSON.parse(readFileSync(filename, 'utf8')));
  } catch {
    throw new LibraryError('知识库配置损坏，请检查 SATURN_HOME/knowledge/libraries.json。');
  }
}

function validRoot(directory: string) {
  try {
    if (lstatSync(directory).isDirectory() && realpathSync(directory) === directory) return directory;
  } catch {
    /* The drive may be offline. */
  }
  throw new LibraryError('知识库目录不可用，已停止访问。请检查路径或使用 /wiki reset。');
}
export function selectedWikiRoot(workspace: string, configured?: string, home = wikiHome()) {
  const registry = readRegistry(home);
  const selected = Object.keys(registry.selections).length ? registry.selections[key(workspace)] : undefined;
  if (!selected) return path.resolve(workspace, configured ?? '.saturn-wiki');
  if (selected === 'local') return path.resolve(workspace, '.saturn-wiki');
  const directory = registry.libraries[selected];
  if (!directory) throw new LibraryError('所选知识库未注册，请重新选择。');
  return validRoot(directory);
}

async function update(home: string, change: (registry: Registry) => Promise<void>) {
  const file = registryFile(home);
  await new Store(path.dirname(file)).locked(true, async () => {
    const registry = readRegistry(home);
    await change(registry);
    const data = JSON.stringify(registrySchema.parse(registry), null, 2) + '\n';
    if (Buffer.byteLength(data) > 1024 * 1024) throw new LibraryError('知识库配置过大。');
    const tmp = file + '.' + randomUUID() + '.tmp';
    writeFileSync(tmp, data, { mode: 0o600, flag: 'wx', flush: true });
    try {
      renameSync(tmp, file);
    } finally {
      await rm(tmp, { force: true });
    }
  });
}

// Import an independent snapshot, never a live database, Git hooks or unfinished transactions.
async function snapshot(
  source: Store,
  destination: string,
  ui: UI,
  publish: (stage: string) => Promise<void>,
) {
  const relative = path.relative(source.root, realpathSync(path.dirname(destination)));
  if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
    throw new LibraryError('不能导入到源库内。');
  const stage = destination + '.import-' + randomUUID();
  let count = 0;
  let lastUpdate = Date.now();
  const copy = async (relative: string): Promise<void> => {
    const original = source.resolve(relative);
    const target = path.join(stage, relative);
    const info = await stat(original);
    if (info.isDirectory()) {
      await mkdir(target, { recursive: true });
      for (const name of await readdir(original)) {
        if (
          /^(?:\.git|\.wiki-lock|\.wiki-transaction\.json|\.wiki-index\.sqlite.*|\.wiki-.*\.tmp.*)$/i.test(
            name,
          )
        )
          continue;
        await copy(relative + '/' + name);
      }
    } else {
      await copyFile(original, target);
      count++;
      if (Date.now() - lastUpdate > 15000) {
        await ui.notify('正在导入 · 已复制 ' + count + ' 个文件');
        lastUpdate = Date.now();
      }
    }
  };
  await mkdir(stage, { mode: 0o700 });
  try {
    await ui.notify('正在复制知识库，原库将保留。');
    await source.locked(false, async () => {
      if (source.pending() || !source.initialized())
        throw new LibraryError('请先在原库完成初始化或恢复事务。');
      for (const name of await readdir(source.root)) {
        if (
          !/^(?:raw|wiki|staging|_archive|_meta|SCHEMA\.md|aliases\.json|index\.md|log[^/]*\.md)$/.test(name)
        )
          continue;
        await copy(name);
      }
    });
    await ui.notify('已复制 ' + count + ' 个文件，正在重建索引…');
    await new Wiki(stage, { wikiRoot: stage }).run('wiki_rebuild_index', {});
    await publish(stage);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

type UI = {
  select(
    title: string,
    options: readonly { id: string; label: string; meta?: string; current?: boolean }[],
    subtitle?: string,
  ): Promise<string | null>;
  confirm(title: string, detail?: string): Promise<boolean>;
  input(label: string): Promise<string | null>;
  notify(text: string): Promise<void>;
  page(title: string, text: string): Promise<void>;
};
type Context = { workspaceRoot: string; saturnHome: string; args: string; ui: UI };
export interface CommandRegistrar {
  registerCommand(name: string, execute: (ctx: Context) => Promise<void>): void;
}

export function setupCommands(api: CommandRegistrar, config: unknown = {}) {
  const configured = (config as { wikiRoot?: string })?.wikiRoot;
  api.registerCommand('wiki', async (ctx) => {
    try {
      await manage(ctx, configured);
    } catch (error) {
      await ctx.ui.notify(
        error instanceof LibraryError
          ? error.message
          : '操作失败，请检查目录权限、Wiki 格式和写锁。未切换知识库。',
      );
    }
  });
}

async function manage(
  { workspaceRoot: workspace, saturnHome: home, args, ui }: Context,
  configured?: string,
) {
  const registry = readRegistry(home),
    workspaceId = key(workspace);
  const current = registry.selections[workspaceId] ?? 'default';
  const local = path.resolve(workspace, '.saturn-wiki');
  const fallback = path.resolve(workspace, configured ?? '.saturn-wiki');
  const paths = new Map([['default', fallback], ['local', local], ...Object.entries(registry.libraries)]);
  const library = paths.get(current);
  const active = library ?? '目录不可用';
  let [action = '', name = '', ...rest] = args.trim().split(/\s+/);
  if (!action || action === 'list') {
    const entries = [...paths].filter(
      ([id]) => !(id === 'local' && local === fallback && current !== 'local'),
    );
    const choice = await ui.select(
      'Knowledge Wiki',
      [
        ...entries.map(([id, root]) => ({
          id: 'use:' + id,
          label: id === 'default' ? '默认配置' : id === 'local' ? '当前工作区' : id,
          meta: root,
          current: current === id,
        })),
        { id: 'create', label: '+ 创建个人知识库' },
        { id: 'connect', label: '+ 连接已有知识库' },
        { id: 'import', label: '+ 导入为独立副本' },
        { id: 'status', label: '查看当前库详情' },
      ],
      '当前 · ' + current + '   ' + active,
    );
    if (!choice) return;
    [action = '', name = ''] = choice.split(':');
    if (action === 'use' && name === current) action = 'status';
  }
  if (action === 'status') {
    const store = new Store(selectedWikiRoot(workspace, configured, home));
    const ready = store.initialized();
    return ui.page(
      'Knowledge Wiki',
      [
        current,
        store.root,
        '',
        ready
          ? '已发布  ' + store.pageFiles('wiki').length + '    待审核  ' + store.pageFiles('staging').length
          : '尚未初始化，首次 Build 时初始化。',
      ].join('\n'),
    );
  }
  if (action === 'reset') {
    action = 'use';
    name = 'default';
  }
  if (!['use', 'create', 'connect', 'import'].includes(action))
    return ui.page(
      'Knowledge Wiki',
      '/wiki use <名称>\n/wiki create <名称>\n/wiki connect <名称> <绝对路径>\n/wiki import <名称> [源库绝对路径]\n/wiki status\n/wiki reset',
    );
  if (!name) name = (await ui.input('知识库名称 · 小写字母、数字、- 或 _'))?.trim() ?? '';
  if (!name) return;
  if (action === 'use') {
    const target = paths.get(name);
    if (!target) throw new LibraryError('找不到知识库，请用 /wiki 查看可用库。');
    if (!(await ui.confirm('切换此工作区到 ' + name + '？', target))) return;
    await update(home, async (next) => {
      if (name === 'default') delete next.selections[workspaceId];
      else {
        if (name !== 'local' && validRoot(next.libraries[name] ?? '') !== target)
          throw new LibraryError('路径已变化，请重新选择。');
        next.selections[workspaceId] = name;
      }
    });
    return ui.notify('当前知识库 · ' + name + '  ' + target);
  }
  if (!libraryName.safeParse(name).success)
    throw new LibraryError('名称不可用，请使用小写字母、数字、- 或 _。');
  if (paths.has(name)) throw new LibraryError('同名知识库已存在，请选择其他名称。');
  const managed = path.join(home, 'knowledge', 'libraries', name);
  let source: string | undefined;
  if (action !== 'create') {
    const input = (
      rest.join(' ') ||
      (action === 'import' && args.trim() ? local : await ui.input('已有 Wiki 根目录 · 绝对路径'))
    )
      ?.trim()
      .replace(/^"(.*)"$/, '$1');
    if (!input) return;
    if (!path.isAbsolute(input) || /[\p{Cc}\p{Cf}]/u.test(input)) throw new LibraryError('请输入绝对路径。');
    source = realpathSync(input);
    const store = new Store(source);
    if (!store.initialized() || store.pending())
      throw new LibraryError('请选择包含 SCHEMA.md 且没有待恢复事务的 Wiki 目录。');
  }
  const destination = action === 'connect' ? source! : managed;
  const title =
    action === 'import' ? '复制并切换到 ' : action === 'connect' ? '连接并切换到 ' : '创建并切换到 ';
  if (
    !(await ui.confirm(title + name + '？', action === 'import' ? source + ' → ' + destination : destination))
  )
    return;
  // Do not hold the registry lock during a large import. Recheck the name under lock.
  const publish = (stage?: string) =>
    update(home, async (next) => {
      if (Object.hasOwn(next.libraries, name) || Object.keys(next.libraries).length >= 120)
        throw new LibraryError('名称冲突或已达到 120 个库的上限。');
      if (action !== 'connect') {
        await mkdir(path.dirname(managed), { recursive: true });
        if (existsSync(managed)) throw new LibraryError('目标目录已存在，请改用连接或更换名称。');
        if (stage) await rename(stage, managed);
        else mkdirSync(managed, { mode: 0o700 });
      }
      next.libraries[name] = realpathSync(destination);
      next.selections[workspaceId] = name;
    });
  if (action === 'import') {
    if (existsSync(managed)) throw new LibraryError('目标目录已存在，请改用连接或更换名称。');
    await mkdir(path.dirname(managed), { recursive: true });
    await snapshot(new Store(source!), managed, ui, publish);
  } else await publish();
  await ui.notify(
    '当前知识库 · ' + name + '  ' + destination + (action === 'create' ? ' · 首次 Build 时初始化' : ''),
  );
}
