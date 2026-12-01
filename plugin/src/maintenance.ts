import { z } from 'zod';
import { checkedContent, checkWhitelists, hasOpenConflicts, renderPage } from './gates.js';
import { byPath, canonical, json, planIndex, planLog, wikiLinks } from './store.js';
import type { Store } from './store.js';
import { fail, pageData, slug, validate } from './types.js';
import type { Changes, Page, PageData } from './types.js';

const revision = z.number().int().positive();
export const reason = z.string().trim().min(1);
export const repairInput = z.strictObject({
  slug, expected_rev: revision,
  replace_links: z.array(z.strictObject({ from: slug, to: slug })).optional(),
  add_links: z.array(slug).optional(),
  remove_links: z.array(slug).optional(),
  register_aliases: z.record(slug, slug).optional(),
});
export const mergeInput = z.strictObject({
  source_slug: slug, target_slug: slug, expected_source_rev: revision, expected_target_rev: revision,
  reason: reason.optional(),
});

type Options = { store: Store; now: Date; redact: (value: string) => void };

export function auditReason(value: string | undefined, redact: Options['redact']) {
  if (value === undefined) return '';
  redact(value);
  const detail = ` reason=${JSON.stringify(value)}`;
  redact(detail);
  return detail;
}

function requirePage(pages: Page[], key: string, aliases: Record<string, string>) {
  return pages.find(page => page.data.slug === key && page.data.status !== 'proposed' && canonical(key, aliases) === key) ??
    fail('E_NOT_FOUND', 'A canonical published Wiki page is required.', { slug: key });
}

function requireRevision(page: Page, expected: number) {
  if (page.data.rev !== expected) fail('E_REV_CONFLICT', 'The page revision changed.', {
    slug: page.data.slug, actual_rev: page.data.rev,
  });
}

const wikiToken = /\[\[([a-z0-9-]+)(?:\|([^\]\r\n]+))?\]\]([ \t]*\(archived\))?/gi;
type LinkEdit = (key: string) => string | null | undefined;

function rewriteLinks(text: string, change: LinkEdit) {
  return text.replace(wikiToken, (link, key: string, label?: string) => {
    const target = change(key.toLowerCase());
    if (target === undefined) return link;
    if (target === null) return label ?? key;
    return label ? `[[${target}|${label}]]` : `[[${target}]]`;
  });
}

function rewriteBody(text: string, change: LinkEdit) {
  return text.split('\n').filter(line => {
    const tokens = [...line.matchAll(wikiToken)];
    if (tokens.length !== 1) return true;
    const [token] = tokens;
    return change(token[1].toLowerCase()) !== null ||
      !/^[ \t]*[-*+][ \t]+$/.test(line.slice(0, token.index)) ||
      Boolean(line.slice(token.index + token[0].length).trim());
  }).map(line => rewriteLinks(line, change)).join('\n');
}

function addLinks(body: string, targets: string[], aliases: Record<string, string>) {
  const linked = new Set(wikiLinks(body, aliases));
  const added = [...new Set(targets)].filter(key => !linked.has(key));
  return added.length ? `${body.trimEnd()}\n\n${added.map(key => `- [[${key}]]`).join('\n')}\n` : body;
}

function revise(page: Page, now: Date, data: Partial<PageData>, body: string): Page {
  return { ...page, data: validate(pageData, { ...page.data, ...data, rev: page.data.rev + 1, updated: now.toISOString() }), body };
}

export function planRepair(input: z.infer<typeof repairInput>, { store, now, redact }: Options) {
  const aliases = store.aliases();
  const pages = store.pages();
  const old = requirePage(pages, canonical(input.slug, aliases), aliases);
  requireRevision(old, input.expected_rev);
  const additions = input.add_links ?? [];
  const replacements = new Map<string, string | null>();
  for (const link of input.remove_links ?? []) replacements.set(link, null);
  for (const { from, to } of input.replace_links ?? []) {
    if (replacements.has(from) && replacements.get(from) !== to) {
      fail('E_SCHEMA_VIOLATION', 'A link cannot have conflicting edits.', { slug: from });
    }
    replacements.set(from, to);
  }
  for (const target of [...additions, ...(input.replace_links ?? []).map(link => link.to)]) {
    requirePage(pages, target, aliases);
  }

  const registrations = Object.entries(input.register_aliases ?? {});
  const nextAliases = { ...aliases, ...input.register_aliases };
  if (registrations.length) {
    const reserved = new Set([...pages, ...store.pages('_archive'), ...store.staging()].map(page => page.data.slug));
    for (const [key] of registrations) {
      const target = canonical(key, nextAliases);
      if (reserved.has(key) || (Object.hasOwn(aliases, key) && canonical(key, aliases) !== target)) {
        fail('E_SCHEMA_VIOLATION', 'An alias conflicts with an existing Wiki slug or mapping.', { slug: key });
      }
      requirePage(pages, target, nextAliases);
    }
    for (const { data } of pages) {
      if (data.relations?.some(edge => canonical(edge.target, aliases) !== data.slug &&
          canonical(edge.target, nextAliases) === data.slug)) {
        fail('E_SCHEMA_VIOLATION', 'An alias cannot turn a relation into a self-reference.', { slug: data.slug });
      }
    }
  }

  const change = (key: string) => replacements.get(key);
  const body = addLinks(rewriteBody(old.body, change), additions, nextAliases);
  const entries = old.data.entries.map(entry => ({ ...entry, claim: rewriteLinks(entry.claim, change) }));
  const aliasChange = json(aliases) !== json(nextAliases);
  const changes: Changes = new Map();
  if (body === old.body && json(entries) === json(old.data.entries) && !aliasChange) {
    return { changes, pages, result: { slug: old.data.slug, rev: old.data.rev, path: old.path, repaired: false } };
  }
  const page = revise(old, now, { entries }, body);
  changes.set(page.path, checkedContent(page, redact));
  if (aliasChange) {
    const data = json(nextAliases);
    redact(data);
    changes.set('aliases.json', data);
  }
  const published = pages.map(item => item === old ? page : item);
  planIndex(store, changes, published);
  const action = `repair_links ${page.data.slug} rev=${page.data.rev}`;
  redact(action);
  planLog(store, changes, now, action);
  return { changes, pages: published, result: { slug: page.data.slug, rev: page.data.rev, path: page.path, repaired: true } };
}

type Fact = PageData['entries'][number];

function mergeFacts(target: Fact[], source: Fact[]) {
  const identity = ({ id: _id, conflict_with: _conflict, ...data }: Fact) => json(data);
  const index = (facts: Fact[]) => {
    const keys = new Map(facts.map(entry => [entry.id, identity(entry)]));
    if (keys.size !== facts.length || facts.some(entry => entry.conflict_with &&
        (entry.id === entry.conflict_with || !keys.has(entry.conflict_with)))) {
      fail('E_SCHEMA_VIOLATION', 'The merged pages must have unique fact IDs and valid conflict references.');
    }
    return (entry: Fact) => {
      const claim = keys.get(entry.id);
      const conflict = entry.conflict_with && keys.get(entry.conflict_with);
      return claim === conflict ? undefined : json([claim, conflict]);
    };
  };
  const targetKey = index(target);
  const sourceKey = index(source);
  const seen = new Map(target.map(entry => [targetKey(entry), entry.id]));
  const used = new Set(target.map(entry => entry.id));
  const reserved = new Set(source.map(entry => entry.id));
  const mapped = new Map<string, string>();
  const added: Fact[] = [];
  let next = 1;
  for (const entry of source) {
    const key = sourceKey(entry);
    const duplicate = key === undefined ? undefined : seen.get(key);
    if (duplicate !== undefined) {
      mapped.set(entry.id, duplicate);
      continue;
    }
    let id = entry.id;
    if (used.has(id)) {
      do { id = `F-${String(next++).padStart(2, '0')}`; } while (used.has(id) || reserved.has(id));
    }
    used.add(id);
    mapped.set(entry.id, id);
    if (key !== undefined) seen.set(key, id);
    added.push(entry);
  }
  return [...target, ...added.map(({ id, conflict_with, ...entry }) => ({
    ...entry, id: mapped.get(id)!, ...(conflict_with ? { conflict_with: mapped.get(conflict_with)! } : {}),
  }))];
}

export function planMerge(input: z.infer<typeof mergeInput>, { store, now, redact }: Options) {
  const { source_slug, target_slug } = input;
  if (source_slug === target_slug) fail('E_SCHEMA_VIOLATION', 'Choose different source and target pages.');
  const pages = store.pages();
  const aliases = store.aliases();
  const source = requirePage(pages, source_slug, aliases);
  const target = requirePage(pages, target_slug, aliases);
  requireRevision(source, input.expected_source_rev);
  requireRevision(target, input.expected_target_rev);
  const reason = auditReason(input.reason, redact);
  const destination = `_archive/${source_slug}.md`;
  if (store.read(destination) !== undefined) fail('E_ARCHIVED', 'Archive destination already exists.');

  const nextAliases = { ...aliases, [source_slug]: target_slug };
  for (const key of Object.keys(aliases)) {
    if (canonical(key, aliases) === source_slug) nextAliases[key] = target_slug;
  }
  const schema = store.schema();
  const archived = new Set(store.pages('_archive').map(page => page.data.slug));
  const redirect = (key: string) => canonical(key, aliases) === source_slug ? target_slug : undefined;
  const rekey = (entry: Fact) => ({ ...entry, claim: rewriteLinks(entry.claim, redirect) });
  const entries = mergeFacts(target.data.entries.map(rekey), source.data.entries.map(rekey));
  const sources = [...new Map([...target.data.sources, ...source.data.sources]
    .map(item => [`${item.path}#${item.sha256}`, item])).values()]
    .sort((a, b) => byPath(a.path, b.path) || byPath(a.sha256, b.sha256));
  const allRelations = target.data.relations ?? source.data.relations;
  const relations = allRelations === undefined ? undefined : [...new Map(
    [...(target.data.relations ?? []), ...(source.data.relations ?? [])]
      .map(edge => ({ ...edge, target: canonical(edge.target, nextAliases) }))
      .filter(edge => edge.target !== target_slug).map(edge => [json(edge), edge]),
  ).values()];
  const data: Partial<PageData> = { entries, sources, relations,
    status: hasOpenConflicts(entries) ? 'conflict' : target.data.status };
  const merged = revise(target, now, data, rewriteBody(target.body, redirect));
  checkWhitelists(merged.data, schema);
  const sourceLinks = wikiLinks(source.body, nextAliases).filter(key => key !== target_slug);
  merged.body = addLinks(renderPage(merged.data, merged.body, nextAliases, archived), sourceLinks, nextAliases);

  const changes: Changes = new Map([[destination, store.read(source.path)!], [source.path, null]]);
  changes.set(target.path, checkedContent(merged, redact));
  const aliasText = json(nextAliases);
  redact(aliasText);
  changes.set('aliases.json', aliasText);
  const rewritten: string[] = [];
  const published = pages.filter(item => item !== source).map(page => {
    if (page === target) return merged;
    const body = rewriteBody(page.body, redirect);
    const relations = page.data.relations?.map(edge => ({ ...edge, target: redirect(edge.target) ?? edge.target }));
    const entries = page.data.entries.map(rekey);
    if (body === page.body && json(relations ?? []) === json(page.data.relations ?? []) &&
        json(entries) === json(page.data.entries)) return page;
    const updated = revise(page, now, { entries, relations }, body);
    checkWhitelists(updated.data, schema);
    changes.set(page.path, checkedContent(updated, redact));
    rewritten.push(page.data.slug);
    return updated;
  });
  planIndex(store, changes, published);
  const action = `merge ${source_slug} -> ${target_slug} rev=${merged.data.rev}${reason}`;
  redact(action);
  planLog(store, changes, now, action);
  return { changes, pages: published, result: { source_slug, target_slug, rev: merged.data.rev,
    archived_path: destination, rewritten_pages: rewritten } };
}
