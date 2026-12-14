import { z } from 'zod';
import path from 'node:path';
import { checkWhitelists, normalizeRelations, proven } from './gates.js';
import { pageEdges } from './graph.js';
import { uncommittedChanges } from './git.js';
import { byPath, canonical, INDEX_LIMIT, PAGE_LIMIT, parsePage, parseStaging } from './store.js';
import type { Store } from './store.js';
import { ageDays, fail, lines, slug, WikiError } from './types.js';
import type { Issue, Page, RawFile } from './types.js';

function inspectIndex(store: Store, pages: Page[], report: (issue: Issue) => void) {
  const expected = new Set(pages.map(page => page.path));
  const seen = new Set<string>();
  const visited = new Set<string>();
  const visit = (filename: string) => {
    if (visited.has(filename)) return;
    visited.add(filename);
    const text = store.read(filename);
    if (text === undefined || lines(text).length > INDEX_LIMIT) {
      report({ code: 'index-mismatch', severity: 'error', path: filename, detail: 'Missing index file or index exceeds 150 lines.' });
      if (text === undefined) return;
    }
    for (const row of lines(text)) {
      if (!row.startsWith('- ')) continue;
      const match = /\]\(([^()]+)\)$/.exec(row);
      const target = match && path.posix.normalize(path.posix.join(path.posix.dirname(filename), match[1]));
      if (target && (target === '_meta/topic-map.md' || /^_meta\/topics\/[a-z0-9-]+(?:\/[a-z0-9-]+)*\.md$/.test(target))) {
        visit(target);
      } else if (target && expected.has(target) && !seen.has(target)) {
        seen.add(target);
      } else {
        report({ code: 'index-mismatch', severity: 'error', path: filename, detail: `Unexpected or duplicate index entry: ${target ?? row}` });
      }
    }
  };
  visit('index.md');
  for (const filename of expected) {
    if (!seen.has(filename)) {
      report({ code: 'index-mismatch', severity: 'error', path: filename, detail: 'Page is missing from the index.' });
    }
  }
}

export function lint(
  store: Store, now: Date, warnDays?: number, pageSlug?: string, signal?: Pick<AbortSignal, 'throwIfAborted'>,
) {
  const schema = store.schema();
  const aliases = store.aliases();
  const recalls = store.recalls();
  const issues: Issue[] = [];
  const report = (issue: Issue) => issues.push(issue);
  const pages: Page[] = [];
  const bySlug = new Map<string, Page>();
  const files = pageSlug
    ? [store.publishedFile(canonical(pageSlug, aliases)) ?? fail('E_NOT_FOUND', 'Published Wiki page not found.')]
    : store.pageFiles();
  for (const filename of files) {
    signal?.throwIfAborted();
    const text = store.read(filename)!;
    if (lines(text).length > PAGE_LIMIT) {
      report({ code: 'page-bloat', severity: 'error', path: filename, detail: 'Page exceeds 200 lines.' });
    }
    let page: Page;
    try { page = parsePage(filename, text); }
    catch (error) {
      if (!(error instanceof WikiError)) throw error;
      const errors = error.details?.issues as { path: string }[] | undefined;
      if (errors?.some(issue => /^entries(?:\.\d+\.(source_ref|as_of|evidence_quote))?$/.test(issue.path))) {
        report({ code: 'missing-provenance', severity: 'error', path: filename, detail: 'A fact is missing valid provenance metadata.' });
      }
      report({ code: 'invalid-frontmatter', severity: 'error', path: filename, detail: error.message });
      continue;
    }
    try {
      checkWhitelists(page.data, schema);
      normalizeRelations(page.data, aliases);
      if (bySlug.has(page.data.slug) || canonical(page.data.slug, aliases) !== page.data.slug ||
          page.data.status === 'proposed' || new Set(page.data.entries.map(entry => entry.id)).size !== page.data.entries.length) {
        throw new WikiError('E_SCHEMA_VIOLATION', 'Page slug, published status, or fact IDs are invalid.');
      }
    } catch (error) {
      if (!(error instanceof WikiError)) throw error;
      report({ code: 'invalid-frontmatter', severity: 'error', path: filename, detail: error.message });
    }
    bySlug.set(page.data.slug, page);
    pages.push(page);
  }
  for (const filename of pageSlug ? [] : store.pageFiles('staging')) {
    signal?.throwIfAborted();
    try {
      const { data } = parseStaging(filename, store.read(filename)!);
      const base = 'base_rev' in data ? data.base_rev : 0;
      const current = bySlug.get(canonical(data.slug, aliases))?.data.rev ?? 0;
      const changed = base !== current || canonical(data.slug, aliases) !== data.slug;
      if (changed || ageDays(data.updated, now) > (warnDays ?? schema.freshnessWarnDays)) {
        report({ code: 'stale-staging', severity: 'warning', path: filename,
          detail: canonical(data.slug, aliases) !== data.slug ? 'The proposed slug has become an alias.'
            : changed ? `Proposal base revision ${base} differs from published revision ${current}.`
            : 'The proposal has been awaiting review beyond the freshness window.' });
      }
    } catch (error) {
      if (!(error instanceof WikiError)) throw error;
      report({ code: 'invalid-frontmatter', severity: 'error', path: filename, detail: error.message });
    }
  }
  const uncommitted = pageSlug ? [] : uncommittedChanges(store);
  if (uncommitted.length) report({ code: 'uncommitted-changes', severity: 'info', path: '.',
    detail: `${uncommitted.length} controlled Wiki file(s) have uncommitted changes.` });

  // Local lint checks outgoing references on disk. Inbound, catalog and global drift
  // checks require the complete graph and are reserved for full lint.
  function resolveTarget(key: string) {
    if (!pageSlug || bySlug.has(key)) return bySlug.get(key);
    try { return store.publishedPage(key); }
    catch (error) { if (!(error instanceof WikiError)) throw error; }
  }
  const incoming = new Set<string>();
  for (const page of pages) {
    signal?.throwIfAborted();
    const edges = pageEdges(page, aliases);
    for (const target of edges.links) {
      if (!resolveTarget(target)) {
        report({ code: 'broken-link', severity: 'error', path: page.path, detail: `Missing wiki target: ${target}` });
      } else if (target !== page.data.slug) incoming.add(target);
    }
    for (const target of new Set(edges.relations.map(edge => edge.target))) {
      const related = resolveTarget(target);
      if (!related || related.data.status === 'proposed') {
        report({ code: 'broken-relation', severity: 'error', path: page.path, detail: `Missing published relation target: ${target}` });
      } else if (target !== page.data.slug) incoming.add(target);
    }
  }
  if (!pageSlug) inspectIndex(store, pages, report);

  const raw = new Map<string, RawFile | undefined>();
  const load = (filename: string) => {
    signal?.throwIfAborted();
    if (!raw.has(filename)) {
      try { raw.set(filename, store.raw(filename)); }
      catch (error) {
        if (!(error instanceof WikiError)) throw error;
        raw.set(filename, undefined);
      }
    }
    return raw.get(filename);
  };
  const sourceKey = (item: { path: string; sha256: string }) => `${item.path}#${item.sha256}`;
  const cites = (entry: Page['data']['entries'][number], item: { path: string; sha256: string }) =>
    entry.source_ref.split('#')[0] === item.path && (!entry.source_sha256 || entry.source_sha256 === item.sha256);
  const sourceUsage = new Map<string, 'active' | 'historical'>();
  const today = now.toISOString().slice(0, 10);
  for (const { data } of pages) {
    for (const item of data.sources) {
      const facts = data.entries.filter(entry => cites(entry, item));
      const key = sourceKey(item);
      if (!facts.length || facts.some(entry => !entry.valid_to || entry.valid_to > today)) sourceUsage.set(key, 'active');
      else if (!sourceUsage.has(key)) sourceUsage.set(key, 'historical');
    }
  }
  const manifest = pageSlug ? { files: [] } : store.manifest();
  const unknownDrift = new Set(manifest.files.filter(item => !sourceUsage.has(sourceKey(item)) &&
    load(item.path)?.sha256 !== item.sha256).map(sourceKey));
  if (unknownDrift.size) {
    for (const filename of store.pageFiles('_archive')) {
      try {
        for (const item of parsePage(filename, store.read(filename)!).data.sources) {
          const key = sourceKey(item);
          if (unknownDrift.delete(key)) sourceUsage.set(key, 'historical');
        }
      } catch (error) { if (!(error instanceof WikiError)) throw error; }
      if (!unknownDrift.size) break;
    }
  }
  const drifted = new Map<string, 'error' | 'warning'>();
  const checkSource = (item: { path: string; sha256: string }) => {
    const drift = load(item.path)?.sha256 !== item.sha256;
    if (drift && drifted.get(item.path) !== 'error') {
      drifted.set(item.path, sourceUsage.get(sourceKey(item)) === 'historical' ? 'warning' : 'error');
    }
    return drift;
  };
  for (const item of manifest.files) checkSource(item);

  for (const page of pages) {
    signal?.throwIfAborted();
    const { data, path: filename } = page;
    const issue = (code: string, severity: Issue['severity'], detail: string) => report({ code, severity, path: filename, detail });
    if (!pageSlug && !incoming.has(data.slug)) issue('orphan', 'info', 'No other published page links to this page.');
    if (data.status === 'conflict') issue('unresolved-conflict', 'warning', 'Conflicting facts still require review.');
    const sources = new Set(data.sources.map(item => item.path));
    if (data.confidence === 'low' && sources.size === 1) issue('low-confidence-single-source', 'warning', 'Low confidence with one independent source path.');
    const sourceDrift = data.sources.map(checkSource);
    for (const entry of data.entries) {
      const sourcePath = entry.source_ref.split('#')[0];
      const cited = data.sources.filter(item => cites(entry, item));
      if (!cited.length || !entry.evidence_quote.trim()) {
        issue('missing-provenance', 'error', `Fact ${entry.id} has incomplete provenance.`);
      } else if (cited.some(item => item.sha256 === load(sourcePath)?.sha256)) {
        try { proven(store, entry, file => load(file)!); }
        catch (error) {
          if (!(error instanceof WikiError)) throw error;
          issue('missing-provenance', 'error', `Fact ${entry.id} has no matching quotation in its cited range.`);
        }
      }
    }
    if (ageDays(data.updated, now) > (warnDays ?? schema.freshnessWarnDays) &&
        !Object.hasOwn(recalls, data.slug) && sourceDrift.every(Boolean)) {
      issue('stale-unrecalled', 'warning', 'The page is old, has no recalls and all recorded sources are invalid.');
    }
  }
  for (const [filename, severity] of drifted) {
    report({ code: 'raw-sha-drift', severity, path: filename, detail: severity === 'warning'
      ? 'Raw bytes differ from a historical digest or the historical file is missing.'
      : 'Raw bytes differ from a recorded digest or the file is missing.' });
  }
  const severityOrder = { error: 0, warning: 1, info: 2 };
  issues.sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity] ||
    byPath(a.path, b.path) || byPath(a.code, b.code) || byPath(a.detail, b.detail));
  const counts = { error: 0, warning: 0, info: 0 };
  for (const issue of issues) counts[issue.severity]++;
  return { checked_pages: pages.length, counts, issues };
}

export const lintInput = z.strictObject({
  page_slug: slug.optional(),
  summary_only: z.boolean().optional(),
  limit: z.number().int().min(1).max(100).optional(),
  offset: z.number().int().nonnegative().optional(),
  path_prefix: z.string().min(1).optional(),
  code: z.string().min(1).optional(),
  severity: z.enum(['error', 'warning', 'info']).optional(),
});

// Keep the complete report for internal maintenance and checkpoint decisions.
export function lintPage(report: ReturnType<typeof lint>, input: z.infer<typeof lintInput>) {
  const matches = report.issues.filter(item =>
    (!input.path_prefix || item.path.startsWith(input.path_prefix)) &&
    (!input.code || item.code === input.code) &&
    (!input.severity || item.severity === input.severity));
  const offset = input.offset ?? 0;
  const issues: Issue[] = [];
  let bytes = 0;
  if (!input.summary_only) {
    for (const item of matches.slice(offset, offset + (input.limit ?? 25))) {
      const clip = (s: string) => s.length > 2048 ? s.slice(0, 2047) + '…' : s;
      const row = { ...item, path: clip(item.path), detail: clip(item.detail) };
      bytes += Buffer.byteLength(JSON.stringify(row));
      if (bytes > 65536) break;
      issues.push(row);
    }
  }
  const end = offset + issues.length;
  return { ...(input.page_slug ? { scope: 'page', page_slug: input.page_slug } : {}), checked_pages: report.checked_pages, counts: report.counts, matched: matches.length,
    issues, next_offset: !input.summary_only && end < matches.length ? end : null };
}
