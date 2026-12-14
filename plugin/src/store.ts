import { createHash, randomUUID } from 'node:crypto';
import {
  lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { parse, stringify } from 'yaml';
import { z } from 'zod';
import {
  defaultDirectories, directories, fail, lines, manifestData, pageData, schemaData, slug, stagingData, validate,
} from './types.js';
import type { Changes, Manifest, Page, PageData, RawFile, Recalls, Schema, StagedPage } from './types.js';

export const INDEX_LIMIT = 150;
export const PAGE_LIMIT = 200;
const journal = '.wiki-transaction.json';
const recallPath = '_meta/recalls.md';
export const dreamStatePath = '_meta/dream-state.json';
const indexHeading = '# Wiki index';
const logHeading = '# Wiki operation log';
export const topicMap = '_meta/topic-map.md';
export const markdown = (heading: string, rows: readonly string[]) => [heading, ...rows].join('\n') + '\n';
export const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
export const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
export const byPath = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

function exists(file: string) {
  try { return lstatSync(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

function safeParts(relative: string): string[] {
  const parts = relative.split('/');
  if (parts.some(part => !part || /^\.{1,2}$/.test(part) || /[\\<>:"|?*#\u0000-\u001f]/.test(part) ||
    /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) {
    fail('E_PATH_INVALID', 'A portable, Wiki-relative path is required.');
  }
  return parts;
}

export function frontmatter(text: string) {
  const match = /^(?:\uFEFF)?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) fail('E_SCHEMA_VIOLATION', 'YAML frontmatter is required.');
  try {
    return { data: parse(match[1], { maxAliasCount: 0 }) as unknown, body: text.slice(match[0].length) };
  } catch {
    return fail('E_SCHEMA_VIOLATION', 'Invalid YAML frontmatter.');
  }
}

export function serialize(data: object, body: string) {
  return `---\n${stringify(data, { lineWidth: 0 })}---\n${body}`;
}

export function parseSchema(text: string) {
  const data = validate(schemaData, frontmatter(text).data);
  if (new Set(data.entityTypes).size !== data.entityTypes.length ||
      new Set(data.tagTaxonomy).size !== data.tagTaxonomy.length ||
      new Set(data.relationTypes).size !== data.relationTypes.length ||
      Object.keys(data.typeDirectories).some(type => !data.entityTypes.includes(type))) {
    fail('E_SCHEMA_VIOLATION', 'Schema whitelist values must be unique and directory mappings must use known types.');
  }
  return data;
}

export function parsePage(file: string, text: string): Page {
  const parsed = frontmatter(text);
  const data = validate(pageData, parsed.data);
  if (path.posix.basename(file) !== `${data.slug}.md`) {
    fail('E_SCHEMA_VIOLATION', 'A page filename must match its slug.');
  }
  return { path: file, data, body: parsed.body };
}

export function parseStaging(file: string, text: string): StagedPage | Page {
  const parsed = frontmatter(text);
  if (!parsed.data || typeof parsed.data !== 'object' || !Object.hasOwn(parsed.data, 'base_rev')) {
    const legacy = parsePage(file, text);
    if (legacy.data.status !== 'proposed') fail('E_SCHEMA_VIOLATION', 'A staged page must be proposed.');
    return legacy;
  }
  const data = validate(stagingData, parsed.data);
  if (file !== `staging/${data.slug}.md`) fail('E_SCHEMA_VIOLATION', 'A staging filename must match its slug.');
  return { path: file, data };
}

export function pagePath(data: Pick<PageData, 'type' | 'slug' | 'status'>, schema: Schema) {
  if (data.status === 'proposed') return `staging/${data.slug}.md`;
  const folder = (Object.hasOwn(schema.typeDirectories, data.type) ? schema.typeDirectories[data.type] : undefined) ??
    (Object.hasOwn(defaultDirectories, data.type) ? defaultDirectories[data.type] : 'entities');
  return `wiki/${folder}/${data.slug}.md`;
}

export class Store {
  constructor(readonly root: string) {}
  beforeWrite?: () => void;

  resolve(relative: string) {
    let current = this.root;
    const rootInfo = exists(current);
    if (rootInfo && !rootInfo.isDirectory()) fail('E_PATH_INVALID', 'wikiRoot must be a real directory.');
    const parts = safeParts(relative);
    for (const [index, part] of parts.entries()) {
      current = path.join(current, part);
      const info = exists(current);
      if (info && (info.isSymbolicLink() ||
        (!info.isDirectory() && (!info.isFile() || info.nlink !== 1)) ||
        (index < parts.length - 1 && !info.isDirectory()))) {
        fail('E_PATH_INVALID', 'Wiki paths must use regular files and real directories.', { path: relative });
      }
    }
    return current;
  }

  read(relative: string): string | undefined {
    const file = this.resolve(relative);
    if (!exists(file)) return undefined;
    return readFileSync(file, 'utf8');
  }

  write(relative: string, content: string) {
    const file = this.resolve(relative);
    mkdirSync(path.dirname(file), { recursive: true });
    const temporary = path.join(path.dirname(file), `.wiki-${randomUUID()}.tmp`);
    try {
      writeFileSync(temporary, content, { flag: 'wx', encoding: 'utf8', flush: true });
      renameSync(temporary, file);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  list(directory: string): string[] {
    const start = this.resolve(directory);
    if (!exists(start)) return [];
    const files: string[] = [];
    const visit = (relative: string, absolute: string) => {
      for (const item of readdirSync(absolute, { withFileTypes: true })) {
        if (item.isSymbolicLink() || /^\.wiki-.*\.tmp$/.test(item.name)) continue;
        const logical = `${relative}/${item.name}`;
        try { safeParts(logical); } catch { continue; }
        const physical = path.join(absolute, item.name);
        if (item.isDirectory()) visit(logical, physical);
        else if (item.isFile() && exists(physical)?.nlink === 1) files.push(logical);
      }
    };
    visit(directory, start);
    return files.sort(byPath);
  }

  initialized() {
    return this.read('SCHEMA.md') !== undefined;
  }

  pending() {
    return this.read(journal) !== undefined;
  }

  async locked<T>(initialize: boolean, work: () => T): Promise<T> {
    if (initialize) mkdirSync(this.root, { recursive: true });
    if (!exists(this.root)?.isDirectory()) fail('E_NOT_INITIALIZED', 'Run wiki_init first.');
    const release = await lockfile.lock(this.root, {
      realpath: false,
      lockfilePath: this.resolve('.wiki-lock'),
      stale: 120_000,
      retries: { retries: 60, minTimeout: 20, maxTimeout: 250 },
    }).catch(error => {
      if (error.code === 'ELOCKED') fail('E_BUSY', 'The Wiki is busy. Retry the operation.');
      throw error;
    });
    try { return await work(); }
    finally { await release(); }
  }

  async readable<T>(work: () => T): Promise<T> {
    if (!exists(this.root)?.isDirectory()) fail('E_NOT_INITIALIZED', 'Run wiki_init first.');
    // Fast path: pure reads bypass the exclusive lock when no write transaction journal is present.
    // If a journal is visible, wait on the lock once so an in-flight atomic commit can finish cleanly.
    if (!this.pending()) return work();
    return this.locked(false, work);
  }

  ensureLayout() {
    for (const directory of ['raw', 'staging', '_archive', '_meta', ...directories.map(v => `wiki/${v}`)]) {
      mkdirSync(this.resolve(directory), { recursive: true });
    }
  }

  commit<T>(changes: Changes, updateDerived: () => T) {
    this.beforeWrite?.();
    if (changes.size === 0) return updateDerived();
    const records = [...changes];
    for (const [file] of records) this.checkChange(file);
    this.write(journal, json(records));
    return this.apply(records, updateDerived);
  }

  recover(updateDerived: () => void) {
    const text = this.read(journal);
    if (text === undefined) return;
    const records = validate(z.array(z.tuple([z.string(), z.string().nullable()])), JSON.parse(text));
    this.apply(records, updateDerived);
  }

  private checkChange(file: string) {
    if (file !== dreamStatePath &&
        !/^(?:SCHEMA\.md|index\.md|aliases\.json|log(?:-\d{4})?\.md|\.gitignore|raw\/manifest\.json|(?:wiki|staging|_archive|_meta)\/.+\.md)$/.test(file)) {
      fail('E_PATH_INVALID', 'The transaction targets a file outside Wiki storage.');
    }
    this.resolve(file);
  }

  private apply<T>(records: [string, string | null][], updateDerived: () => T) {
    for (const [file] of records) this.checkChange(file);
    for (const [file, content] of records) {
      if (content === null) rmSync(this.resolve(file), { force: true });
      else this.write(file, content);
    }
    const result = updateDerived();
    rmSync(this.resolve(journal));
    return result;
  }

  schema() {
    return parseSchema(this.read('SCHEMA.md') ?? fail('E_NOT_INITIALIZED', 'Run wiki_init first.'));
  }

  aliases() {
    const aliases = validate(z.record(slug, slug), JSON.parse(this.read('aliases.json') ?? '{}'));
    for (const key of Object.keys(aliases)) canonical(key, aliases);
    return aliases;
  }

  pageFiles(layer = 'wiki') {
    return this.list(layer).filter(file => /\.md$/i.test(file));
  }

  pages(layer = 'wiki'): Page[] {
    const pages = this.pageFiles(layer).map(file => parsePage(file, this.read(file)!));
    return this.checkPages(layer, pages);
  }

  // Yield to Host IPC, cancellation and the lock heartbeat without releasing the writer lock.
  async readPublishedPages(signal?: Pick<AbortSignal, 'throwIfAborted'>) {
    const pages: Page[] = [];
    let until = performance.now() + 12;
    for (const file of this.pageFiles()) {
      pages.push(parsePage(file, this.read(file)!));
      if (performance.now() >= until) {
        await new Promise<void>(resolve => setImmediate(resolve));
        signal?.throwIfAborted();
        until = performance.now() + 12;
      }
    }
    return this.checkPages('wiki', pages);
  }

  private checkPages(layer: string, pages: Page[]) {
    if (new Set(pages.map(page => page.data.slug)).size !== pages.length) {
      fail('E_SCHEMA_VIOLATION', `Duplicate slugs in ${layer}/.`);
    }
    return pages;
  }

  publishedFile(key: string) {
    const matches = directories.map(dir => `wiki/${dir}/${key}.md`).filter(file => exists(this.resolve(file)));
    if (matches.length > 1) fail('E_SCHEMA_VIOLATION', 'Duplicate slugs in wiki/.');
    return matches[0];
  }

  publishedPage(key: string) {
    const file = this.publishedFile(key);
    return file ? parsePage(file, this.read(file)!) : undefined;
  }

  stagingFor(slugs: string[], aliases: Record<string, string>) {
    const keys = new Set(slugs.map(value => canonical(value, aliases)));
    const candidates = [...keys, ...Object.keys(aliases).filter(value => keys.has(canonical(value, aliases)))];
    return candidates.map(key => `staging/${key}.md`).sort(byPath).flatMap(file => {
      const text = this.read(file);
      return text === undefined ? [] : [parseStaging(file, text)];
    });
  }

  staging() {
    return this.pageFiles('staging').map(file => parseStaging(file, this.read(file)!));
  }

  manifest(): Manifest {
    return validate(manifestData, JSON.parse(this.read('raw/manifest.json') ?? '{"version":1,"files":[]}'));
  }

  raw(relative: string): RawFile {
    if (!relative.startsWith('raw/') || relative.toLowerCase() === 'raw/manifest.json') {
      fail('E_PATH_INVALID', 'A raw source path is required.');
    }
    const filename = this.resolve(relative);
    if (!exists(filename)?.isFile()) fail('E_NOT_FOUND', `Raw source not found: ${relative} under ${this.root}. For local exports, ask wiki-build to run wiki_import_raw with the export receipt first.`, { path: relative });
    const bytes = readFileSync(filename);
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return fail('E_RAW_TEXT', 'Raw sources must contain UTF-8 text.', { path: relative });
    }
    if (text.includes('\0')) fail('E_RAW_TEXT', 'Raw sources must contain text.', { path: relative });
    return { path: relative, text, sha256: digest(bytes) };
  }

  rawPaths() {
    return this.list('raw').filter(file => file.toLowerCase() !== 'raw/manifest.json');
  }

  rawDigests() {
    return Object.fromEntries(this.rawPaths().map(file => [file, digest(readFileSync(this.resolve(file)))]));
  }

  logArchives() {
    return readdirSync(this.root, { withFileTypes: true })
      .filter(file => file.isFile() && /^log-\d{4}\.md$/.test(file.name))
      .map(file => file.name).sort(byPath);
  }

  recalls(): Recalls {
    const text = this.read(recallPath);
    if (!text) return {};
    const payload = /^# Wiki recall counters\n```json\n([\s\S]+)\n```\n$/.exec(text);
    if (!payload) fail('E_SCHEMA_VIOLATION', 'Invalid recall metadata.');
    return validate(z.record(slug, z.strictObject({
      last_recalled_at: z.iso.datetime(), recall_count: z.number().int().positive(),
    })), JSON.parse(payload[1]));
  }

  writeRecalls(recalls: Recalls) {
    this.write(recallPath, '# Wiki recall counters\n```json\n' + json(recalls) + '```\n');
  }
}

export function canonical(value: string, aliases: Record<string, string>) {
  let result = value.trim().toLowerCase();
  const seen = new Set<string>();
  while (Object.hasOwn(aliases, result)) {
    if (seen.has(result)) fail('E_SCHEMA_VIOLATION', 'aliases.json contains an alias cycle.');
    seen.add(result);
    result = aliases[result];
  }
  return result;
}

export const activeWikiLink = /\[\[([a-z0-9-]+)(?:\|([^\]\r\n]+))?\]\](?![ \t]*\(archived\))/gi;

export function wikiLinks(text: string, aliases: Record<string, string>) {
  return [...text.matchAll(activeWikiLink)]
    .map(match => canonical(match[1], aliases));
}

export function markdownLabel(value: string) {
  return value.replace(/[\\\[\]<>]/g, '\\$&');
}

export function indexFiles(pages: Page[]): Map<string, string> {
  const result = new Map<string, string>();
  const sorted = [...pages].sort((a, b) => byPath(a.data.slug, b.data.slug));
  const row = (page: Page, base: string) =>
    `- [${markdownLabel(page.data.title)}](${path.posix.relative(base, page.path)})`;
  if (sorted.length < INDEX_LIMIT) {
    result.set('index.md', markdown(indexHeading, sorted.map(page => row(page, '.'))));
    return result;
  }

  const groups = new Map<string, Page[]>();
  for (const page of sorted) {
    const key = `${page.path.split('/')[1]}/${page.data.type}`;
    const group = groups.get(key) ?? [];
    group.push(page);
    groups.set(key, group);
  }
  type Chapter = { label: string; path: string };
  const chapterRow = (entry: Chapter, base: string) =>
    `- [${entry.label}](${path.posix.relative(base, entry.path)})`;
  let chapters: Chapter[] = [];
  for (const [group, members] of [...groups].sort(([a], [b]) => byPath(a, b))) {
    for (let start = 0; start < members.length; start += INDEX_LIMIT - 1) {
      const part = Math.floor(start / (INDEX_LIMIT - 1)) + 1;
      const label = `${group} (${part})`;
      const file = `_meta/topics/${group}/${part}.md`;
      result.set(file, markdown(`# ${label}`, members.slice(start, start + INDEX_LIMIT - 1)
        .map(page => row(page, path.posix.dirname(file)))));
      chapters.push({ label, path: file });
    }
  }
  for (let level = 1; chapters.length >= INDEX_LIMIT; level++) {
    const parents: Chapter[] = [];
    for (let start = 0; start < chapters.length; start += INDEX_LIMIT - 1) {
      const part = parents.length + 1;
      const file = `_meta/topics/catalog-${level}-${part}.md`;
      const label = `Topics ${chapters[start].label} – ${chapters[Math.min(start + INDEX_LIMIT - 2, chapters.length - 1)].label}`;
      result.set(file, markdown(`# ${label}`, chapters.slice(start, start + INDEX_LIMIT - 1)
        .map(entry => chapterRow(entry, path.posix.dirname(file)))));
      parents.push({ label, path: file });
    }
    chapters = parents;
  }
  result.set(topicMap, markdown(`# Wiki topic map (${sorted.length} pages)`, chapters.map(entry => chapterRow(entry, '_meta'))));
  result.set('index.md', markdown(indexHeading, [`- [Browse all ${sorted.length} pages by topic](${topicMap})`]));
  return result;
}

export function planIndex(store: Store, changes: Changes, pages: Page[]) {
  const files = indexFiles(pages);
  for (const file of [topicMap, ...store.list('_meta/topics')]) {
    if (file.endsWith('.md') && !files.has(file) && store.read(file) !== undefined) changes.set(file, null);
  }
  for (const [file, content] of files) {
    if (store.read(file) !== content) changes.set(file, content);
  }
}

export function logRows(text = '') {
  return lines(text).filter(line => /^- \d{4}-\d{2}-\d{2}T/.test(line));
}

export function planLog(store: Store, changes: Changes, now: Date, action: string) {
  const rows = [...logRows(store.read('log.md')), `- ${now.toISOString()} ${action}`];
  const older = new Map<string, string[]>();
  for (const row of rows.splice(0, Math.max(0, rows.length - 500))) {
    const file = `log-${row.slice(2, 6)}.md`;
    const archive = older.get(file) ?? logRows(store.read(file));
    archive.push(row);
    older.set(file, archive);
  }
  for (const [file, archive] of older) changes.set(file, markdown(logHeading, archive));
  changes.set('log.md', markdown(logHeading, rows));
}
