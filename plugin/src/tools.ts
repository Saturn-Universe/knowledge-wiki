import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { createRedactor, markArchivedLinks, newPage, parseUpsert, trace, upsertToolInput } from './gates.js';
import { prepareBatches } from './intake.js';
import { lint } from './lint.js';
import { replaceIndex, SearchIndex } from './search.js';
import {
  canonical, frontmatter, json, logRows, parseSchema, planIndex, planLog, serialize, Store, topicMap,
} from './store.js';
import { ageDays, configData, fail, slug, status, tier, validate, WikiError } from './types.js';
import type { Changes, Manifest, Page, PageData, Recall, WikiConfig } from './types.js';

const initInput = z.strictObject({
  schemaTemplatePath: z.string().min(1).optional(),
  entityTypes: z.array(slug).min(1).optional(),
  tagTaxonomy: z.array(slug).optional(),
});
const emptyInput = z.strictObject({});
const prepareInput = z.strictObject({
  force: z.boolean().optional(),
  entities_by_path: z.record(z.string(), z.array(slug)).optional(),
  trust_by_path: z.record(z.string(), tier).optional(),
});
const searchInput = z.strictObject({
  query: z.string().trim().min(1).max(500),
  type: slug.optional(), tags: z.array(slug).optional(), status: status.optional(),
  limit: z.number().int().min(1).max(50).optional(), include_raw: z.boolean().optional(),
});
const readInput = z.strictObject({ slug });
const traceInput = z.strictObject({ source_ref: z.string().min(1).max(1024) });
const archiveInput = readInput.extend({ expected_rev: z.number().int().positive().optional() });

export const toolSpecs = {
  wiki_init: { schema: initInput, effects: 'idempotent_write', description: 'Initialize a Knowledge Wiki and its source intake directories.' },
  wiki_orient: { schema: emptyInput, effects: 'read', description: 'Read the Wiki schema, index or topic map, and the last 20 log entries.' },
  wiki_prepare_batches: { schema: prepareInput, effects: 'idempotent_write', description: 'Update the raw intake manifest and plan batches with exclusive entity ownership. Dispatch parallel:false batches individually after the parallel phase.' },
  wiki_upsert_page: { schema: upsertToolInput, effects: 'non_idempotent_write', description: 'Create or append sourced facts. Supply expected_rev to update. Use supersede_entry_id or conflict_with to retain prior facts.' },
  wiki_search: { schema: searchInput, effects: 'read', description: 'Find published pages by BM25 and aliases. Use include_raw to search original sources if no published page matches.' },
  wiki_read: { schema: readInput, effects: 'read', description: 'Read a published page by canonical slug or alias and report its freshness.' },
  wiki_trace: { schema: traceInput, effects: 'read', description: 'Read a raw source or cite its original lines using raw/path#Lstart-Lend.' },
  wiki_lint: { schema: emptyInput, effects: 'read', description: 'Check the health, links, index, and provenance of the Wiki.' },
  wiki_archive: { schema: archiveInput, effects: 'non_idempotent_write', description: 'Archive a published page and mark its inbound links as archived.' },
  wiki_rebuild_index: { schema: emptyInput, effects: 'idempotent_write', description: 'Rebuild the Markdown catalog and local full-text index from source files.' },
} as const;
export type ToolName = keyof typeof toolSpecs;

export class Wiki {
  readonly store: Store;
  private readonly config: WikiConfig;
  private readonly redact: ReturnType<typeof createRedactor>;

  constructor(
    private readonly workspaceRoot: string, config: unknown = {},
    private readonly options: {
      now?: () => Date; forceFallback?: boolean; onEngine?: (engine: SearchIndex['engine']) => void;
      defaultTemplate?: string;
    } = {},
  ) {
    this.config = validate(configData, config);
    this.store = new Store(path.resolve(workspaceRoot, this.config.wikiRoot ?? '.saturn-wiki'));
    this.redact = createRedactor(this.config);
  }

  private withIndex<T>(work: (index: SearchIndex) => T) {
    const index = new SearchIndex(this.store, this.options.forceFallback);
    try {
      this.options.onEngine?.(index.engine);
      return work(index);
    } finally { index.close(); }
  }

  private openAliases(index: SearchIndex) {
    const aliases = this.store.aliases();
    if (!index.ready(aliases)) index.rebuild(this.store, this.store.pages(), aliases, this.store.recalls());
    return aliases;
  }

  private rebuildDerived(pages: Page[] = this.store.pages()) {
    const result = replaceIndex(this.store, pages, this.store.aliases(), this.store.recalls(), this.options.forceFallback);
    this.options.onEngine?.(result.engine);
    return result;
  }

  async run(name: ToolName, input: unknown, signal?: AbortSignal) {
    const store = this.store;
    return store.locked(name === 'wiki_init', () => {
      signal?.throwIfAborted();
      const spec = toolSpecs[name];
      const now = this.options.now?.() ?? new Date();
      if (spec.effects !== 'read') {
        store.recover(() => this.rebuildDerived());
      } else if (store.pending()) {
        fail('E_RECOVERY_REQUIRED', 'An interrupted write needs recovery. Run wiki_rebuild_index.');
      }
      if (name !== 'wiki_init' && !store.initialized()) fail('E_NOT_INITIALIZED', 'Run wiki_init first.');

      switch (name) {
        case 'wiki_init': return this.init(validate(initInput, input), now);
        case 'wiki_orient': {
          validate(emptyInput, input);
          const map = store.read(topicMap);
          return {
            schema: store.read('SCHEMA.md'),
            index_path: map === undefined ? 'index.md' : topicMap,
            index: map ?? store.read('index.md'),
            recent_log: logRows(store.read('log.md')).slice(-20),
          };
        }
        case 'wiki_prepare_batches': return this.prepare(validate(prepareInput, input), now);
        case 'wiki_upsert_page': return this.upsert(parseUpsert(input), now);
        case 'wiki_search': return this.search(validate(searchInput, input), now);
        case 'wiki_read': {
          const page = this.getPage(validate(readInput, input).slug);
          const threshold = this.config.freshnessWarnDays ?? store.schema().freshnessWarnDays;
          const days = Math.floor(ageDays(page.data.updated, now));
          const freshness_warning = ageDays(page.data.updated, now) > threshold
            ? `Page updated ${days} days ago. Verify against current raw sources.` : null;
          return { freshness_warning, path: page.path, frontmatter: page.data, markdown: page.body };
        }
        case 'wiki_trace': return trace(store, validate(traceInput, input).source_ref);
        case 'wiki_lint': {
          validate(emptyInput, input);
          return lint(store, now, this.config.freshnessWarnDays);
        }
        case 'wiki_archive': return this.archive(validate(archiveInput, input), now);
        case 'wiki_rebuild_index': {
          validate(emptyInput, input);
          const pages = store.pages();
          const changes: Changes = new Map();
          planIndex(store, changes, pages);
          return store.commit(changes, () => this.rebuildDerived(pages));
        }
      }
    });
  }

  private init(input: z.infer<typeof initInput>, now: Date) {
    const store = this.store;
    if (store.initialized()) {
      return this.withIndex(index => {
        this.openAliases(index);
        return { wiki_root: store.root, initialized: false, engine: index.engine };
      });
    }
    const template = input.schemaTemplatePath
      ? path.resolve(this.workspaceRoot, input.schemaTemplatePath)
      : this.options.defaultTemplate ?? fileURLToPath(new URL('../templates/default-schema.md', import.meta.url));
    const base = readFileSync(template, 'utf8');
    const parsed = frontmatter(base);
    const schema = parseSchema(base);
    const entityTypes = input.entityTypes ?? schema.entityTypes;
    const customized = serialize({
      ...(parsed.data as object), entityTypes, tagTaxonomy: input.tagTaxonomy ?? schema.tagTaxonomy,
      typeDirectories: Object.fromEntries(Object.entries(schema.typeDirectories).filter(([type]) => entityTypes.includes(type))),
    }, parsed.body);
    parseSchema(customized);
    store.ensureLayout();
    const manifest: Manifest = { version: 1, files: [] };
    const ignore = ['.wiki-index.sqlite*', '.wiki-lock/', '.wiki-transaction.json', '.wiki-*.tmp*', '_meta/recalls.md'];
    const existingIgnore = store.read('.gitignore') ?? '';
    const extra = ignore.filter(rule => !existingIgnore.split(/\r?\n/).includes(rule));
    const changes: Changes = new Map([
      ['.gitignore', existingIgnore.replace(/\s*$/, '') + (existingIgnore.trim() ? '\n' : '') + extra.join('\n') + '\n'],
      ['SCHEMA.md', customized], ['aliases.json', store.read('aliases.json') ?? json({})],
      ['raw/manifest.json', store.read('raw/manifest.json') ?? json(manifest)],
    ]);
    planIndex(store, changes, store.pages());
    planLog(store, changes, now, 'init');
    const { engine } = store.commit(changes, () => this.rebuildDerived());
    return { wiki_root: store.root, initialized: true, engine };
  }

  private prepare(input: z.infer<typeof prepareInput>, now: Date) {
    const store = this.store;
    const previous = store.manifest();
    const { manifest, changed, missing, skipped, ...result } = prepareBatches(store, previous, store.aliases(), input, now);
    const changes: Changes = new Map();
    if (json(previous) !== json(manifest)) changes.set('raw/manifest.json', json(manifest));
    return this.withIndex(index => {
      this.openAliases(index);
      store.commit(changes, () => index.updateRaw([...missing, ...skipped.map(item => item.path)], changed));
      return { ...result, skipped, missing, engine: index.engine };
    });
  }

  private upsert(input: ReturnType<typeof parseUpsert>, now: Date) {
    const store = this.store;
    const aliases = store.aliases();
    const key = canonical(input.slug, aliases);
    const published = store.pages();
    const staged = store.pages('staging');
    const matches = [...published, ...staged].filter(page => page.data.slug === key);
    if (matches.length > 1 || [...published, ...staged].some(page => page.data.slug !== key && canonical(page.data.slug, aliases) === key)) {
      fail('E_SCHEMA_VIOLATION', 'Existing pages collide with the canonical slug. Resolve aliases before writing.', { slug: key });
    }
    const old = matches[0];
    const archived = new Set(store.pages('_archive').map(page => page.data.slug));
    const page = newPage({ store, input, old, schema: store.schema(), aliases, archived, now, redact: this.redact });
    const official = page.data.status !== 'proposed';
    if (old?.path !== page.path && store.read(page.path) !== undefined) {
      fail('E_SCHEMA_VIOLATION', 'The destination page already exists.');
    }
    const changes: Changes = new Map([[page.path, serialize(page.data, page.body)]]);
    if (old && old.path !== page.path) changes.set(old.path, null);
    if (official) planIndex(store, changes, [...published.filter(item => item !== old), page]);
    planLog(store, changes, now, `${old ? 'update' : 'create'} ${page.data.slug} rev=${page.data.rev} status=${page.data.status}`);
    this.withIndex(index => {
      this.openAliases(index);
      store.commit(changes, () => {
        if (official) index.updatePages(old && old.data.status !== 'proposed' ? [old] : [], [page], aliases, store.recalls());
      });
    });
    return { slug: page.data.slug, rev: page.data.rev, status: page.data.status, path: page.path };
  }

  private getPage(value: string) {
    const store = this.store;
    const key = canonical(value, store.aliases());
    return store.pages().find(page => page.data.slug === key) ??
      fail('E_NOT_FOUND', 'Published Wiki page not found.', { slug: key });
  }

  private search(input: z.infer<typeof searchInput>, now: Date) {
    return this.withIndex(index => {
      const aliases = this.openAliases(index);
      const recalls = this.store.recalls();
      let results = index.search({ ...input, include_raw: false }, aliases, recalls);
      if (!results.length && input.include_raw) {
        index.syncRaw(this.store);
        results = index.search(input, aliases, recalls);
      }
      const fresh = new Map<string, Recall>();
      for (const hit of results) {
        if (hit.slug === null) continue;
        hit.last_recalled_at = now.toISOString();
        hit.recall_count++;
        const update = { last_recalled_at: hit.last_recalled_at, recall_count: hit.recall_count };
        Object.defineProperty(recalls, hit.slug, { value: update, enumerable: true, configurable: true, writable: true });
        fresh.set(hit.slug, update);
      }
      if (fresh.size) {
        this.store.writeRecalls(recalls);
        index.updateRecalls(fresh);
      }
      return { engine: index.engine, results };
    });
  }

  private archive(input: z.infer<typeof archiveInput>, now: Date) {
    const store = this.store;
    const aliases = store.aliases();
    const key = canonical(input.slug, aliases);
    const pages = store.pages();
    const page = pages.find(item => item.data.slug === key) ?? fail('E_NOT_FOUND', 'Published Wiki page not found.', { slug: key });
    if (input.expected_rev !== undefined && input.expected_rev !== page.data.rev) {
      fail('E_REV_CONFLICT', 'The page revision changed.', { actual_rev: page.data.rev });
    }
    const destination = `_archive/${key}.md`;
    if (store.read(destination) !== undefined) fail('E_ARCHIVED', 'Archive destination already exists.');
    const changes: Changes = new Map([[destination, store.read(page.path)!], [page.path, null]]);
    const archived = new Set([key]);
    const modified: Page[] = [];
    const remaining = pages.filter(item => item !== page).map(item => {
      const tagged = markArchivedLinks(item.body, aliases, archived);
      if (tagged === item.body) return item;
      const data: PageData = { ...item.data, rev: item.data.rev + 1, updated: now.toISOString() };
      changes.set(item.path, serialize(data, tagged));
      const updated = { ...item, data, body: tagged };
      modified.push(updated);
      return updated;
    });
    planIndex(store, changes, remaining);
    planLog(store, changes, now, `archive ${key} rev=${page.data.rev}`);
    this.withIndex(index => {
      this.openAliases(index);
      store.commit(changes, () => index.updatePages([page], modified, aliases, store.recalls()));
    });
    return { slug: key, path: destination, marked_pages: modified.length };
  }
}

export function errorOutcome(error: unknown, unknownEffect = false) {
  const known = error instanceof WikiError;
  const fsCode = (error as NodeJS.ErrnoException | null)?.code;
  const code = known ? error.code : fsCode === 'ENOENT' ? 'E_NOT_FOUND' : 'E_WIKI_IO';
  return {
    effect: unknownEffect ? 'unknown' as const : 'none' as const,
    outcome: {
      status: 'error' as const,
      error: {
        code, message: known ? error.message : 'The Wiki operation could not complete.',
        retryable: code === 'E_BUSY',
      },
      ...(known && error.details ? { data: error.details } : {}),
    },
  };
}

export function toolDefinition(name: ToolName, pluginId: string) {
  const { schema, description, effects } = toolSpecs[name];
  const { $schema: _schema, ...inputSchema } = z.toJSONSchema(schema, { io: 'input' });
  return {
    name, version: '1', source: { kind: 'plugin' as const, sourceId: pluginId }, description, effects,
    inputSchema, supportsIdempotencyKey: effects !== 'non_idempotent_write' && name !== 'wiki_search',
    supportsReconcile: false,
    concurrency: effects === 'non_idempotent_write' ? 'serial_per_run' as const : 'parallel' as const,
    timeoutMs: 120_000,
  };
}
