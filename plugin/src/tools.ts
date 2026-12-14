import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { checkpointInput, dreamCheckpoint, dreamStatus } from './dream.js';
import {
  createRedactor, customBody, hasOpenConflicts, markArchivedLinks, newPage, parseSourcedEntry, parseUpsert,
  sourcedEntryToolInput, stageToolInput, trace, upsertToolInput,
} from './gates.js';
import type { UpsertInput } from './gates.js';
import { commitWiki, initializeGit, planGitIgnore } from './git.js';
import { graphContext, pageEdges } from './graph.js';
import { prepareBatches } from './intake.js';
import { artifactInput, handoff, importMarkdown, importDocument } from './handoff.js';
import { lint, lintInput, lintPage } from './lint.js';
import { auditReason, mergeInput, planMerge, planRepair, reason, repairInput } from './maintenance.js';
import { replaceIndex, SearchIndex } from './search.js';
import {
  canonical, frontmatter, json, logRows, markdownLabel, PAGE_LIMIT, parsePage, parseSchema, parseStaging, planIndex,
  planLog, serialize, Store, topicMap, wikiLinks,
} from './store.js';
import { ageDays, configData, date, directories, factId, fail, lines, slug, stagingData, status, tier, validate, WikiError } from './types.js';
import type { Changes, Manifest, Page, PageData, Recall, WikiConfig } from './types.js';

const initInput = z.strictObject({
  schemaTemplatePath: z.string().min(1).optional(),
  entityTypes: z.array(slug).min(1).optional(),
  tagTaxonomy: z.array(slug).optional(),
  initGit: z.boolean().optional(),
});
const orientInput = z.strictObject({ schema_only: z.boolean().optional() });
const emptyInput = z.strictObject({});
const listStagingInput = z.strictObject({
  slugs: z.array(slug).optional(),
  summary_only: z.boolean().optional(),
});
const prepareInput = z.strictObject({
  force: z.boolean().optional(),
  entities_by_path: z.record(z.string(), z.array(slug)).optional(),
  trust_by_path: z.record(z.string(), tier).optional(),
});
const searchInput = z.strictObject({
  scope: z.enum(['wiki', 'raw', 'all']).optional(),
  query: z.string().trim().min(1).max(500),
  type: slug.optional(), tags: z.array(slug).optional(), status: status.optional(),
  limit: z.number().int().min(1).max(50).optional(), include_raw: z.boolean().optional(),
});
const readInput = z.strictObject({ slug });
const traceInput = z.strictObject({
  source_ref: z.string().min(1).max(1024),
  numbered: z.boolean().optional(),
  max_lines: z.number().int().min(1).max(2000).optional(),
});
const archiveInput = readInput.extend({ expected_rev: z.number().int().positive().optional(), reason: reason.optional() });
const note = reason;
const promoteInput = readInput.extend({
  expected_base_rev: z.number().int().nonnegative(), verification_note: note.optional(),
});
const rejectInput = readInput.extend({ reason: note });
const resolveInput = readInput.extend({
  expected_rev: z.number().int().positive(), winning_entry_id: factId, superseded_entry_id: factId,
  resolved_on: date, resolution_note: note.optional(), resolution_entry: sourcedEntryToolInput.optional(),
});
const commitInput = z.strictObject({ message: note.refine(value => !value.includes('\0')).optional(), init_repo: z.boolean().optional() });

export const toolSpecs = {
  wiki_init: { schema: initInput, effects: 'idempotent_write', description: 'Initialize a Knowledge Wiki and its source intake directories.' },
  wiki_orient: { schema: orientInput, effects: 'read', description: 'Read the Wiki schema, index or topic map, and the last 20 log entries. Use schema_only for extraction.' },
  wiki_import_artifact: { schema: artifactInput, effects: 'idempotent_write', description: 'Import a reviewed Markdown handoff from another workspace by ID. Pass the returned source_ref to wiki_trace.' },
  wiki_import_raw: { schema: handoff, effects: 'idempotent_write', description: 'Pass the local wikiImport receipt (path and sha256) unchanged. Verify and import one Markdown export without overwriting a different file. Use returned source_ref for wiki_trace.' },
  wiki_prepare_batches: { schema: prepareInput, effects: 'idempotent_write', description: 'Update the raw intake manifest and plan batches with exclusive entity ownership, including bytes, total_lines, and a preview for each document. Dispatch parallel:false batches individually after the parallel phase.' },
  wiki_upsert_page: { schema: upsertToolInput, effects: 'non_idempotent_write', description: 'Create or append sourced facts. Use supersede_entry_id or conflict_with to retain prior facts. Supply expected_rev to update; use entries: [] when changing only typed relations.' },
  wiki_search: { schema: searchInput, effects: 'read', description: 'Search by scope (wiki, raw, all). Explicit scope overrides include_raw. Use include_raw to search original sources if no published page matches.' },
  wiki_read: { schema: readInput, effects: 'read', description: 'Read a published page by canonical slug or alias and report its freshness, line_count, and remaining_lines before the 200-line ceiling.' },
  wiki_trace: { schema: traceInput, effects: 'read', description: 'Read a raw source or line range using raw/path#Lstart-Lend. Pass numbered: true for L<n>: line prefixes, and use max_lines / next_source_ref to page through large files. Out-of-bounds end lines clamp to EOF.' },
  wiki_lint: { schema: lintInput, effects: 'read', description: 'Check Wiki health. For local evidence and outbound checks only, pass page_slug. Omit for full graph and index checks. Filter by path_prefix, severity or code. Use next_offset as offset, or summary_only.' },
  wiki_archive: { schema: archiveInput, effects: 'non_idempotent_write', description: 'Archive a published page and mark its inbound links as archived.' },
  wiki_rebuild_index: { schema: emptyInput, effects: 'idempotent_write', description: 'Rebuild the Markdown catalog and local full-text index from source files.' },
  wiki_stage_entry: { schema: stageToolInput, effects: 'non_idempotent_write', description: 'Stage sourced facts for independent review. Supply base_rev for an existing published page. Pass patch_entries: true (with optional remove_entry_ids) or replace_existing: true to revise an existing pending proposal in place.' },
  wiki_list_staging: { schema: listStagingInput, effects: 'read', description: 'List staged proposals, reviewable facts, sources, conflicts and current published revisions. Pass summary_only: true for lightweight queue listing or slugs: [...] to fetch full facts for assigned slugs only.' },
  wiki_promote_staging: { schema: promoteInput, effects: 'non_idempotent_write', description: 'Publish a reviewed proposal after rechecking source bytes and the published revision.' },
  wiki_reject_staging: { schema: rejectInput, effects: 'non_idempotent_write', description: 'Reject and remove a proposal with an audit reason.' },
  wiki_resolve_conflict: { schema: resolveInput, effects: 'non_idempotent_write', description: 'Close the losing fact from a dated conflict while preserving history and optionally adding a sourced resolution fact.' },
  wiki_commit: { schema: commitInput, effects: 'idempotent_write', description: 'Commit published knowledge to the independent Wiki repository. Use init_repo to create it.' },
  wiki_dream_status: { schema: emptyInput, effects: 'read', description: 'Check both offline maintenance gates and summarize current Wiki health.' },
  wiki_repair_links: { schema: repairInput, effects: 'non_idempotent_write', description: 'Repair a published page’s links and optionally register aliases using its current revision.' },
  wiki_merge_pages: { schema: mergeInput, effects: 'non_idempotent_write', description: 'Merge two published pages after checking both revisions; redirect links and aliases and archive the source page.' },
  wiki_dream_checkpoint: { schema: checkpointInput, effects: 'idempotent_write', description: 'Audit completed offline maintenance and reset the time and activity baselines.' },
} as const;
export type ToolName = keyof typeof toolSpecs;

const pureReadTools = new Set<ToolName>([
  'wiki_orient', 'wiki_list_staging', 'wiki_read', 'wiki_trace', 'wiki_lint', 'wiki_dream_status',
]);

export class Wiki {
  readonly store: Store;
  readonly config: WikiConfig;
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

  private withIndex<T>(work: (index: SearchIndex) => T, mode: 'read' | 'write' | 'memory' = 'write') {
    const index = new SearchIndex(this.store, this.options.forceFallback, '.wiki-index.sqlite', mode);
    try {
      this.options.onEngine?.(index.engine);
      return work(index);
    } finally { index.close(); }
  }

  private readIndexedPage(key: string, aliases: Record<string, string>) {
    if (!existsSync(this.store.resolve('.wiki-index.sqlite'))) return undefined;
    try {
      return this.withIndex(index => {
        if (!index.ready(aliases)) return undefined;
        const pathCandidate = index.lookupWikiPath(key);
        if (!pathCandidate) {
          // Verify O(1) across the 4 known wiki subdirectories in case of a direct disk edit outside index.
          for (const dir of directories) {
            if (this.store.read(`wiki/${dir}/${key}.md`) !== undefined) return undefined;
          }
          fail('E_NOT_FOUND', 'Published Wiki page not found.', { slug: key });
        }
        const rawPageText = this.store.read(pathCandidate);
        if (rawPageText === undefined) return undefined;
        const page = parsePage(pathCandidate, rawPageText);
        if (page.data.slug !== key) return undefined;
        return {
          page,
          rawPageText,
          graph: {
            ...index.inboundGraph(key),
            outbound_relations: pageEdges(page, aliases).relations,
          },
        };
      }, 'read');
    } catch (error) {
      if (error instanceof WikiError) throw error;
      return undefined;
    }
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

  async run(name: ToolName, input: unknown, signal?: Pick<AbortSignal, 'throwIfAborted'>, traced?: string[], document?: { sha256: string; bytes: Uint8Array }) {
    const store = this.store;
    if (this.config.readOnly && (name === 'wiki_import_artifact' || name === 'wiki_import_raw' || name === 'wiki_prepare_batches')) fail('E_READ_ONLY', 'Use a writable Wiki build mode.');
    const execute = () => {
      signal?.throwIfAborted();
      const spec = toolSpecs[name];
      const now = this.options.now?.() ?? new Date();
      if (spec.effects !== 'read') {
        store.recover(() => this.rebuildDerived());
        signal?.throwIfAborted();
      } else if (store.pending()) {
        fail('E_RECOVERY_REQUIRED', 'An interrupted write needs recovery. Run wiki_rebuild_index.');
      }
      if (name !== 'wiki_init' && !store.initialized()) fail('E_NOT_INITIALIZED', 'Run wiki_init first.');

      switch (name) {
        case 'wiki_init': return this.init(validate(initInput, input), now);
        case 'wiki_orient': {
          const options = validate(orientInput, input);
          if (options.schema_only) return { schema: store.read('SCHEMA.md') };
          const map = store.read(topicMap);
          return {
            wiki_root: store.root,
            read_only: this.config.readOnly,
            workspace_import_dir: this.config.readOnly ? null : this.config.workspaceImportDir,
            schema: store.read('SCHEMA.md'),
            index_path: map === undefined ? 'index.md' : topicMap,
            index: map ?? store.read('index.md'),
            recent_log: logRows(store.read('log.md')).slice(-20),
          };
        }
        case 'wiki_import_artifact': {
          validate(artifactInput, input);
          if (!document) fail('E_NOT_FOUND', 'A Host-verified handoff is required.');
          const ref = importDocument(store, Buffer.from(document.bytes), document.sha256);
          return this.prepare({}, now, ref);
        }
        case 'wiki_import_raw': {
          const receipt = validate(handoff, input);
          const ref = importMarkdown(this.workspaceRoot, this.config.workspaceImportDir, store, receipt);
          return this.prepare({}, now, ref);
        }
        case 'wiki_prepare_batches': return this.prepare(validate(prepareInput, input), now);
        case 'wiki_upsert_page': return this.upsert(parseUpsert(input), now);
        case 'wiki_stage_entry': return this.stage(validate(stageToolInput, input), now, signal);
        case 'wiki_list_staging':
          return this.listStaging(validate(listStagingInput, input));
        case 'wiki_promote_staging': return this.promote(validate(promoteInput, input), now, signal, traced);
        case 'wiki_reject_staging': return this.reject(validate(rejectInput, input), now);
        case 'wiki_resolve_conflict': return this.resolveConflict(validate(resolveInput, input), now, signal);
        case 'wiki_commit': {
          const request = validate(commitInput, input);
          if (request.message) this.redact(request.message);
          return commitWiki(store, request);
        }
        case 'wiki_search': return this.search(validate(searchInput, input), now);
        case 'wiki_read': {
          const aliases = store.aliases();
          const key = canonical(validate(readInput, input).slug, aliases);
          const indexed = this.readIndexedPage(key, aliases);
          let page: Page;
          let rawPageText: string | undefined;
          let graph: ReturnType<typeof graphContext>;
          if (indexed) {
            page = indexed.page;
            rawPageText = indexed.rawPageText;
            graph = indexed.graph;
          } else {
            const pages = store.pages();
            page = pages.find(item => item.data.slug === key) ??
              fail('E_NOT_FOUND', 'Published Wiki page not found.', { slug: key });
            rawPageText = store.read(page.path);
            graph = graphContext(page, pages, aliases);
          }
          const threshold = this.config.freshnessWarnDays ?? store.schema().freshnessWarnDays;
          const days = Math.floor(ageDays(page.data.updated, now));
          const freshness_warning = ageDays(page.data.updated, now) > threshold
            ? `Page updated ${days} days ago. Verify against current raw sources.` : null;
          const line_count = lines(rawPageText ?? serialize(page.data, page.body)).length;
          return {
            freshness_warning, path: page.path, line_count,
            remaining_lines: Math.max(0, PAGE_LIMIT - line_count),
            frontmatter: page.data, markdown: page.body,
            ...graph,
          };
        }
        case 'wiki_trace': {
          const request = validate(traceInput, input);
          return trace(store, request.source_ref, undefined, {
            numbered: request.numbered,
            max_lines: request.max_lines,
          });
        }
        case 'wiki_lint': {
          const options = validate(lintInput, input);
          return lintPage(lint(store, now, this.config.freshnessWarnDays, options.page_slug, signal), options);
        }
        case 'wiki_archive': return this.archive(validate(archiveInput, input), now);
        case 'wiki_dream_status':
          validate(emptyInput, input);
          return dreamStatus(store, this.config, now);
        case 'wiki_dream_checkpoint': return dreamCheckpoint(store, validate(checkpointInput, input), now, this.redact);
        case 'wiki_repair_links':
        case 'wiki_merge_pages': {
          const options = { store, now, redact: this.redact };
          const plan = name === 'wiki_repair_links' ? planRepair(validate(repairInput, input), options)
            : planMerge(validate(mergeInput, input), options);
          return store.commit(plan.changes, () => {
            if (plan.changes.size) this.rebuildDerived(plan.pages);
            return plan.result;
          });
        }
        case 'wiki_rebuild_index': {
          validate(emptyInput, input);
          const pages = store.pages();
          const changes: Changes = new Map();
          planIndex(store, changes, pages);
          return store.commit(changes, () => this.rebuildDerived(pages));
        }
      }
    };
    const lockFree = pureReadTools.has(name) || (name === 'wiki_search' && this.config.readOnly === true);
    return lockFree ? store.readable(execute) : store.locked(name === 'wiki_init', execute);
  }

  private init(input: z.infer<typeof initInput>, now: Date) {
    const store = this.store;
    if (store.initialized()) {
      if (input.initGit) {
        initializeGit(store);
        const changes: Changes = new Map();
        planGitIgnore(store, changes);
        store.commit(changes, () => undefined);
      }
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
    const changes: Changes = new Map([
      ['SCHEMA.md', customized], ['aliases.json', store.read('aliases.json') ?? json({})],
      ['raw/manifest.json', store.read('raw/manifest.json') ?? json(manifest)],
    ]);
    planGitIgnore(store, changes);
    if (input.initGit) initializeGit(store);
    planIndex(store, changes, store.pages());
    planLog(store, changes, now, 'init');
    const { engine } = store.commit(changes, () => this.rebuildDerived());
    return { wiki_root: store.root, initialized: true, engine };
  }

  private prepare(input: z.infer<typeof prepareInput>, now: Date, source_ref?: string) {
    const store = this.store;
    const previous = store.manifest();
    const { manifest, changed, missing, skipped, ...result } = prepareBatches(store, previous, store.aliases(), { ...input, selectedPath: source_ref }, now);
    const changes: Changes = new Map();
    if (json(previous) !== json(manifest)) changes.set('raw/manifest.json', json(manifest));
    return this.withIndex(index => {
      this.openAliases(index);
      store.commit(changes, () => index.updateRaw([...missing, ...skipped.map(item => item.path)], changed));
      return { ...result, ...(source_ref ? { source_ref } : {}), skipped, missing, engine: index.engine };
    });
  }

  private upsert(input: ReturnType<typeof parseUpsert>, now: Date) {
    const store = this.store;
    const aliases = store.aliases();
    const key = canonical(input.slug, aliases);
    const published = store.pages();
    const staged = store.staging().filter(item => 'body' in item);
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

  private async publishedTarget(value: string, signal?: Pick<AbortSignal, 'throwIfAborted'>) {
    const aliases = this.store.aliases();
    const key = canonical(value, aliases);
    const pages = await this.store.readPublishedPages(signal);
    signal?.throwIfAborted();
    if (pages.some(page => page.data.slug !== key && canonical(page.data.slug, aliases) === key)) {
      fail('E_SCHEMA_VIOLATION', 'Existing pages collide with the canonical slug. Resolve aliases before writing.', { slug: key });
    }
    return { aliases, key, pages, old: pages.find(page => page.data.slug === key) };
  }

  private async stage(input: z.infer<typeof stageToolInput>, now: Date, signal?: Pick<AbortSignal, 'throwIfAborted'>) {
    const store = this.store;
    const aliases = store.aliases();
    const key = canonical(input.slug, aliases);
    // Staging changes no graph or catalog. Validate the target and all its aliases
    // under the writer lock, leaving the full published scan to promotion.
    if (Object.keys(aliases).some(alias => canonical(alias, aliases) === key && store.publishedFile(alias))) {
      fail('E_SCHEMA_VIOLATION', 'Existing pages collide with the canonical slug. Resolve aliases before writing.', { slug: key });
    }
    const old = store.publishedPage(key);
    const {
      base_rev: expected_rev, entries, replace_existing, patch_entries, remove_entry_ids, ...proposal
    } = input;
    const destination = `staging/${key}.md`;
    const existingStaged = store.stagingFor([key], aliases)[0];
    if (patch_entries && replace_existing) {
      fail('E_SCHEMA_VIOLATION', 'Choose either patch_entries or replace_existing, not both.');
    }
    if (patch_entries && !existingStaged) {
      fail('E_NOT_FOUND', 'No pending staging proposal found to patch.', { slug: key });
    }
    if (existingStaged && !replace_existing && !patch_entries) {
      fail('E_STAGING_EXISTS', 'This slug already has a pending proposal.', { slug: key });
    }

    let mergedProposal = proposal;
    let additions = entries.map(parseSourcedEntry);
    let mergedLinks = input.links;
    let mergedSources = input.sources;
    let resolvedExpectedRev = expected_rev;

    if (patch_entries && existingStaged) {
      const prior = existingStaged.data;
      const priorLinks = 'links' in prior ? prior.links : ('body' in existingStaged ? wikiLinks(customBody(existingStaged.body), aliases) : []);
      const priorBaseRev = 'base_rev' in prior ? prior.base_rev : 0;
      resolvedExpectedRev = expected_rev ?? priorBaseRev;
      const removeSet = new Set(remove_entry_ids ?? []);
      const incomingById = new Map(additions.map(entry => [entry.id, entry]));
      const combined: ReturnType<typeof parseSourcedEntry>[] = [];
      for (const priorEntry of prior.entries) {
        if (removeSet.has(priorEntry.id)) continue;
        const replacement = incomingById.get(priorEntry.id);
        if (replacement) {
          combined.push(replacement);
          incomingById.delete(priorEntry.id);
        } else {
          const { source_sha256: _sha, ...cleanPrior } = priorEntry;
          combined.push(parseSourcedEntry(cleanPrior));
        }
      }
      for (const extra of incomingById.values()) combined.push(extra);
      if (!combined.length) {
        fail('E_SCHEMA_VIOLATION', 'A patched staging proposal must retain at least one fact.');
      }
      additions = combined;
      mergedLinks = input.links ?? priorLinks;
      mergedSources = input.sources;
      mergedProposal = {
        ...proposal,
        title: proposal.title ?? prior.title,
        type: proposal.type ?? prior.type,
        tags: proposal.tags ?? prior.tags,
        trust_tier: proposal.trust_tier ?? prior.trust_tier,
        confidence: proposal.confidence ?? prior.confidence,
        relations: proposal.relations !== undefined ? proposal.relations : prior.relations,
      };
    } else if (!additions.length) {
      fail('E_SCHEMA_VIOLATION', 'Supply at least one sourced fact when creating or replacing a staging proposal.');
    }

    const candidate = this.reviewedPage({ ...mergedProposal, expected_rev: resolvedExpectedRev, entries: additions }, old, aliases, now);
    const base_rev = old?.data.rev ?? 0;
    const facts = candidate.data.entries.slice(-additions.length).map((entry, index) => ({
      ...entry, supersede_entry_id: additions[index].supersede_entry_id,
    }));
    const cited = new Set([
      ...(mergedSources ?? []).map(item => `${item.path}#${item.sha256}`),
      ...facts.map(entry => `${entry.source_ref.split('#')[0]}#${entry.source_sha256}`),
    ]);
    const { rev: _revision, ...metadata } = candidate.data;
    const data = validate(stagingData, {
      ...metadata, base_rev, status: 'proposed', entries: facts,
      sources: metadata.sources.filter(item => cited.has(`${item.path}#${item.sha256}`)),
      links: [...new Set((mergedLinks ?? []).map(link => canonical(link, aliases)))],
      has_conflict: candidate.data.status === 'conflict',
    });
    const content = serialize(data, `# ${markdownLabel(data.title)}\n`);
    this.redact(content);
    // Remove stale alias-named staging file if the canonical path differs.
    signal?.throwIfAborted();
    if (existingStaged && existingStaged.path !== destination) {
      store.commit(new Map([[existingStaged.path, null], [destination, content]]), () => undefined);
    } else store.write(destination, content);
    return { slug: key, base_rev, status: data.status, path: destination };
  }

  private listStaging(input: z.infer<typeof listStagingInput> = {}) {
    const store = this.store;
    const aliases = store.aliases();
    const items = input.slugs ? store.stagingFor(input.slugs, aliases) : store.staging();
    return { staging: items.map(item => {
      const { data } = item;
      const base_rev = 'base_rev' in data ? data.base_rev : 0;
      const key = canonical(data.slug, aliases);
      const current_rev = store.publishedPage(key)?.data.rev ?? 0;
      const stale = base_rev !== current_rev || key !== data.slug;
      const raw_paths = [...new Set(data.sources.map(source => source.path))];
      const has_conflict = 'has_conflict' in data ? data.has_conflict : hasOpenConflicts(data.entries);
      if (input.summary_only) {
        return {
          slug: data.slug, path: item.path, title: data.title, type: data.type, tags: data.tags,
          base_rev, current_rev, stale, entry_count: data.entries.length, raw_paths, has_conflict,
        };
      }
      return {
        slug: data.slug, path: item.path, title: data.title, type: data.type, tags: data.tags,
        base_rev, current_rev, stale, entries: data.entries,
        links: 'links' in data ? data.links : ('body' in item ? wikiLinks(customBody(item.body), aliases) : []),
        ...(data.relations === undefined ? {} : { relations: data.relations }),
        raw_paths,
        has_conflict,
      };
    }) };
  }

  private async promote(input: z.infer<typeof promoteInput>, now: Date, signal?: Pick<AbortSignal, 'throwIfAborted'>, traced?: string[]) {
    const store = this.store;
    const { aliases, key, pages, old } = await this.publishedTarget(input.slug, signal);
    const filename = `staging/${key}.md`;
    const text = store.read(filename) ?? fail('E_NOT_FOUND', 'Staging proposal not found.', { slug: key });
    const staged = parseStaging(filename, text);
    const { data } = staged;
    // Verify the exact revision read under the writer lock.
    if (traced) {
      const seen = new Set(traced);
      const missing = [...new Set(data.entries.map(entry => entry.source_ref.split('#')[0])
        .filter(p => p.startsWith('raw/') && !seen.has(p)))];
      if (missing.length) throw new WikiError('E_VERIFY_TRACE_REQUIRED',
        `Trace every cited raw source with wiki_trace before promoting ${key}: ${missing.join(', ')}`,
        { slug: key, missing_sources: missing });
    }
    const base = 'base_rev' in data ? data.base_rev : 0;
    const actual = old?.data.rev ?? 0;
    if (input.expected_base_rev !== actual || base !== actual) {
      fail('E_REV_CONFLICT', 'The proposal and expected revision must match the current published revision.', {
        base_rev: base, actual_rev: actual,
      });
    }
    const digests = new Map<string, string>();
    const entries = data.entries.map(({ source_sha256, ...entry }) => {
      if (source_sha256) digests.set(entry.id, source_sha256);
      return entry;
    });
    const { title, type, tags, trust_tier, confidence, sources, relations } = data;
    const links = 'links' in data ? data.links : ('body' in staged ? wikiLinks(customBody(staged.body), aliases) : []);
    const page = this.reviewedPage({
      slug: key, expected_rev: actual, title, type, tags, trust_tier, confidence, sources, entries, links, relations,
    }, old, aliases, now, digests);
    if (input.verification_note) this.redact(input.verification_note);
    const detail = input.verification_note ? ` verification_note=${JSON.stringify(input.verification_note)}` : '';
    return this.writeReviewedPage(page, old, pages, now, `promote ${key} rev=${page.data.rev}${detail}`, filename);
  }

  private reject(input: z.infer<typeof rejectInput>, now: Date) {
    const store = this.store;
    const requested = `staging/${input.slug}.md`;
    const key = store.read(requested) === undefined ? canonical(input.slug, store.aliases()) : input.slug;
    const filename = `staging/${key}.md`;
    if (store.read(filename) === undefined) fail('E_NOT_FOUND', 'Staging proposal not found.', { slug: key });
    this.redact(input.reason);
    const changes: Changes = new Map([[filename, null]]);
    planLog(store, changes, now, `reject ${key} reason=${JSON.stringify(input.reason)}`);
    return store.commit(changes, () => ({ slug: key, rejected: true }));
  }

  private async resolveConflict(input: z.infer<typeof resolveInput>, now: Date, signal?: Pick<AbortSignal, 'throwIfAborted'>) {
    const { aliases, key, pages, old } = await this.publishedTarget(input.slug, signal);
    if (!old) fail('E_NOT_FOUND', 'Published Wiki page not found.', { slug: key });
    if (old.data.rev !== input.expected_rev) {
      fail('E_REV_CONFLICT', 'The page revision changed.', { actual_rev: old.data.rev });
    }
    const winner = old.data.entries.find(entry => entry.id === input.winning_entry_id);
    const loser = old.data.entries.find(entry => entry.id === input.superseded_entry_id);
    if (!winner || !loser || winner === loser || winner.valid_to || loser.valid_to ||
        (winner.conflict_with !== loser.id && loser.conflict_with !== winner.id) || input.resolved_on <= loser.valid_from) {
      fail('E_SCHEMA_VIOLATION', 'Choose two open conflicting facts and a resolution date after the losing fact begins.');
    }
    const resolved = { ...old, data: { ...old.data, entries: old.data.entries.map(entry =>
      entry === loser ? { ...entry, valid_to: input.resolved_on } : entry) } };
    const entries = input.resolution_entry ? [parseSourcedEntry(input.resolution_entry)] : [];
    const page = this.reviewedPage({ slug: key, expected_rev: input.expected_rev, entries }, resolved, aliases, now);
    if (input.resolution_note) this.redact(input.resolution_note);
    const detail = input.resolution_note ? ` resolution_note=${JSON.stringify(input.resolution_note)}` : '';
    return this.writeReviewedPage(page, old, pages, now,
      `resolve_conflict ${key} rev=${page.data.rev} winner=${winner.id} superseded=${loser.id} resolved_on=${input.resolved_on}${detail}`);
  }

  private reviewedPage(input: UpsertInput, old: Page | undefined, aliases: Record<string, string>, now: Date,
    expectedDigests?: ReadonlyMap<string, string>) {
    const store = this.store;
    const archived = new Set(store.pages('_archive').map(page => page.data.slug));
    return newPage({
      store, input: { ...input, status: 'verified' }, old, schema: store.schema(), aliases, archived,
      now, redact: this.redact, expectedDigests,
    });
  }

  private writeReviewedPage(page: Page, old: Page | undefined, pages: Page[], now: Date, action: string, staging?: string) {
    const store = this.store;
    if (old?.path !== page.path && store.read(page.path) !== undefined) {
      fail('E_SCHEMA_VIOLATION', 'The destination page already exists.');
    }
    this.redact(action);
    const changes: Changes = new Map([[page.path, serialize(page.data, page.body)]]);
    if (old && old.path !== page.path) changes.set(old.path, null);
    if (staging) changes.set(staging, null);
    const published = [...pages.filter(item => item !== old), page];
    planIndex(store, changes, published);
    planLog(store, changes, now, action);
    return store.commit(changes, () => {
      const aliases = store.aliases();
      const updated = this.withIndex(index => {
        if (!index.ready(aliases)) return false;
        index.updatePages(old ? [old] : [], [page], aliases, store.recalls());
        return true;
      });
      if (!updated) this.rebuildDerived(published);
      return { slug: page.data.slug, rev: page.data.rev, status: page.data.status, path: page.path };
    });
  }

  private search(input: z.infer<typeof searchInput>, now: Date) {
    const readOnly = this.config.readOnly === true;
    const executeSearch = (index: SearchIndex, writable: boolean) => {
      const aliases = this.store.aliases();
      if (!index.ready(aliases)) {
        if (!writable) return undefined;
        index.rebuild(this.store, this.store.pages(), aliases, this.store.recalls());
      }
      const recalls = this.store.recalls();
      const explicitRaw = input.scope === 'raw' || input.scope === 'all';
      if (explicitRaw && writable) index.syncRaw(this.store);
      let results = index.search({ ...input, include_raw: false }, aliases, recalls);
      if (!input.scope && !results.length && input.include_raw) {
        if (writable) index.syncRaw(this.store);
        results = index.search(input, aliases, recalls);
      }
      if (!readOnly && writable) {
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
      }
      return { engine: index.engine, results };
    };
    if (readOnly && existsSync(this.store.resolve('.wiki-index.sqlite'))) {
      try {
        const fast = this.withIndex(index => executeSearch(index, false), 'read');
        if (fast !== undefined) return fast;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ERR_SQLITE_ERROR') throw error;
      }
    }
    // A missing or incompatible index must not turn a lock-free read into a disk write.
    return this.withIndex(index => executeSearch(index, true)!, readOnly ? 'memory' : 'write');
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
    const detail = auditReason(input.reason, this.redact);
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
    planLog(store, changes, now, `archive ${key} rev=${page.data.rev}${detail}`);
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
  const { $schema: _schema, ...inputSchema } = z.toJSONSchema(schema, {
    io: 'input', target: 'draft-07',
    override: ({ jsonSchema }) => {
      // Responses strips this keyword from record schemas. The handler still validates keys with Zod.
      delete jsonSchema.propertyNames;
    },
  });
  return {
    name, version: '1', source: { kind: 'plugin' as const, sourceId: pluginId }, description, effects,
    inputSchema, supportsIdempotencyKey: effects !== 'non_idempotent_write' && name !== 'wiki_search',
    supportsReconcile: false,
    concurrency: effects === 'non_idempotent_write' ? 'serial_per_run' as const : 'parallel' as const,
    timeoutMs: 120_000,
  };
}
