import { z } from 'zod';
import {
  byPath, canonical, markdownLabel, PAGE_LIMIT, pagePath, serialize, wikiLinks,
} from './store.js';
import type { Store } from './store.js';
import {
  confidence, entryInput, fail, lines, pageData, relation, slug, source, status, tier, validate, WikiError,
} from './types.js';
import type { EntryInput, Page, PageData, RawFile, Schema, WikiConfig } from './types.js';

const strictSourcePattern = /^(raw\/[^#]+?)(?:#L([1-9]\d*)(?:-L([1-9]\d*))?)?$/;
const traceSourcePattern = /^(raw\/[^#]+?)(?:#L([1-9]\d*)(?:-L?([1-9]\d*))?)?$/;
const DEFAULT_UNBOUNDED_TRACE_LINES = 300;
const DEFAULT_UNBOUNDED_TRACE_CHARS = 32_000;
const normalize = (value: string) => value.replace(/\s+/gu, ' ').trim();
const defaults = [
  String.raw`\b(?:AKIA|ASIA)[A-Z0-9]{16}\b`,
  String.raw`\bAIza[A-Za-z0-9_-]{35}\b`,
  String.raw`\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b`,
  String.raw`\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{12,})\b`,
  String.raw`-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----`,
  String.raw`\b[Bb][Ee][Aa][Rr][Ee][Rr][ \t]+[A-Za-z0-9._~+/=-]{8,}`,
  String.raw`\b(?:aws_secret_access_key|AZURE_CLIENT_SECRET|GOOGLE_API_KEY)[ \t]*[:=][ \t]*["']?[A-Za-z0-9_+/-]{20,}={0,2}`,
];

export function createRedactor(config: WikiConfig) {
  let patterns: RegExp[], allowed: RegExp[];
  try {
    patterns = [...defaults, ...config.redactPatterns].map(value => new RegExp(value, 'gu'));
    allowed = config.redactAllowlist.map(value => new RegExp(value, 'u'));
  } catch {
    return fail('E_SCHEMA_VIOLATION', 'Invalid redaction regular expression.');
  }
  return (value: string) => {
    for (const pattern of patterns) {
      for (const match of value.matchAll(pattern)) {
        if (match[0] && !allowed.some(rule => rule.test(match[0]))) {
          fail('E_SECRET_DETECTED', 'Remove the credential or configure a narrowly scoped redaction exception.');
        }
      }
    }
  };
}

export type TraceOptions = {
  strict?: boolean;
  numbered?: boolean;
  max_lines?: number;
};

export function trace(
  store: Store,
  reference: string,
  load = (file: string) => store.raw(file),
  options: TraceOptions = {},
) {
  const strict = options.strict ?? false;
  const pattern = strict ? strictSourcePattern : traceSourcePattern;
  const parts = pattern.exec(reference);
  if (!parts) fail('E_PATH_INVALID', 'Expected raw/path, raw/path#Lstart or raw/path#Lstart-Lend.');
  const raw = load(parts[1]);
  const sourceLines = lines(raw.text);
  const total_lines = sourceLines.length;
  const hasRange = Boolean(parts[2]);
  const start = parts[2] ? Number(parts[2]) : 1;
  const requestedEnd = parts[3] ? Number(parts[3]) : parts[2] ? start : total_lines;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(requestedEnd) || start > requestedEnd) {
    fail('E_PATH_INVALID', 'The requested source line range is out of bounds.', { total_lines });
  }
  if (strict) {
    if (requestedEnd > total_lines) {
      fail('E_PATH_INVALID', 'The requested source line range is out of bounds.', { total_lines });
    }
    return {
      path: raw.path, sha256: raw.sha256, start_line: start, end_line: requestedEnd, total_lines,
      clamped: false, truncated: false,
      text: hasRange ? sourceLines.slice(start - 1, requestedEnd).join('\n') : raw.text,
    };
  }
  if (start > total_lines) {
    fail('E_PATH_INVALID', `Requested start line ${start} exceeds file length (${total_lines} lines).`, { total_lines });
  }
  const clamped = requestedEnd > total_lines;
  let end = Math.min(requestedEnd, total_lines);
  let truncated = false;
  const lineCap = options.max_lines ?? (hasRange ? undefined : DEFAULT_UNBOUNDED_TRACE_LINES);
  if (lineCap !== undefined && end - start + 1 > lineCap) {
    end = start + lineCap - 1;
    truncated = true;
  }
  let slice = sourceLines.slice(start - 1, end);
  // Protect worker context windows from huge single-line / multi-KB dumps on unbounded reads.
  if (!hasRange && options.max_lines === undefined) {
    let charCount = 0;
    const bounded: string[] = [];
    for (const line of slice) {
      const nextCount = charCount + line.length + 1;
      if (bounded.length > 0 && nextCount > DEFAULT_UNBOUNDED_TRACE_CHARS) {
        truncated = true;
        break;
      }
      bounded.push(line);
      charCount = nextCount;
    }
    if (bounded.length < slice.length) {
      slice = bounded;
      end = start + slice.length - 1;
    }
  }
  const fullUnchanged = !hasRange && !truncated && !options.numbered;
  const text = fullUnchanged
    ? raw.text
    : options.numbered
      ? slice.map((line, index) => `L${start + index}: ${line}`).join('\n')
      : slice.join('\n');
  const pageSize = Math.max(1, end - start + 1);
  return {
    path: raw.path,
    sha256: raw.sha256,
    start_line: start,
    end_line: end,
    total_lines,
    clamped,
    truncated,
    ...(truncated && end < total_lines
      ? { next_source_ref: `${raw.path}#L${end + 1}-L${Math.min(total_lines, end + pageSize)}` }
      : {}),
    text,
  };
}

export function proven(store: Store, entry: EntryInput, load?: (file: string) => RawFile) {
  try {
    const segment = trace(store, entry.source_ref, load, { strict: true });
    const quote = normalize(entry.evidence_quote);
    if (quote && normalize(segment.text).includes(quote)) return { path: segment.path, sha256: segment.sha256 };
  } catch (error) {
    if (!(error instanceof WikiError)) throw error;
  }
  return fail('E_PROVENANCE_FAILED', 'Evidence must match the cited raw source and line range.', { id: entry.id });
}

const title = pageData.shape.title;
export const upsertInput = z.strictObject({
  slug,
  expected_rev: z.number().int().nonnegative().optional(),
  title: title.optional(),
  type: slug.optional(),
  tags: z.array(slug).optional(),
  trust_tier: tier.optional(),
  confidence: confidence.optional(),
  status: status.optional(),
  sources: z.array(source).optional(),
  entries: z.array(entryInput).min(1),
  links: z.array(slug).optional(),
  relations: z.array(relation).optional(),
});
export type UpsertInput = z.infer<typeof upsertInput>;

// Let the handler assign a provenance-specific code even when a field is absent.
export const sourcedEntryToolInput = entryInput.partial({ source_ref: true, as_of: true, evidence_quote: true });
export const upsertToolInput = upsertInput.extend({ entries: z.array(sourcedEntryToolInput) });
export const stageToolInput = upsertToolInput.omit({ expected_rev: true, status: true }).extend({
  base_rev: z.number().int().nonnegative().optional(),
  entries: z.array(sourcedEntryToolInput),
  replace_existing: z.boolean().optional(),
  patch_entries: z.boolean().optional(),
  remove_entry_ids: z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/)).optional(),
});

export function parseSourcedEntry(entry: z.infer<typeof sourcedEntryToolInput>) {
  if (!entry.source_ref?.trim() || !entry.as_of || !entry.evidence_quote?.trim()) {
    fail('E_PROVENANCE_FAILED', 'source_ref, as_of and evidence_quote are required for each fact.', { id: entry.id });
  }
  return validate(entryInput, entry);
}

export function parseUpsert(input: unknown) {
  const parsed = validate(upsertToolInput, input);
  if (!parsed.entries.length && (parsed.relations === undefined || !parsed.expected_rev)) {
    fail('E_SCHEMA_VIOLATION', 'Supply at least one fact, or update the relations of an existing page.');
  }
  return { ...parsed, entries: parsed.entries.map(parseSourcedEntry) };
}

export function checkWhitelists(data: Pick<PageData, 'type' | 'tags' | 'relations'>, schema: Schema) {
  if (!schema.entityTypes.includes(data.type) || data.tags.some(tag => !schema.tagTaxonomy.includes(tag)) ||
      new Set(data.tags).size !== data.tags.length) {
    fail('E_SCHEMA_VIOLATION', 'Page type and unique tags must be on the SCHEMA.md whitelists.');
  }
  if (data.relations !== undefined && (!schema.relationTypes.length ||
      data.relations.some(edge => !schema.relationTypes.includes(edge.type)))) {
    fail('E_SCHEMA_VIOLATION', 'Declare each relation type in SCHEMA.md before writing relations.');
  }
}

export function normalizeRelations(data: Pick<PageData, 'slug' | 'relations'>, aliases: Record<string, string>) {
  return data.relations?.map(edge => {
    const target = validate(slug, canonical(edge.target, aliases));
    if (target === data.slug) fail('E_SCHEMA_VIOLATION', 'A relation cannot point to its own page.');
    return { ...edge, target };
  });
}

const generated = /^<!-- wiki:facts -->\r?\n[\s\S]*?^<!-- wiki:end-facts -->(?:\r?\n|$)/m;
export const customBody = (body: string) => body.replace(generated, '').trim();

export function hasOpenConflicts(entries: PageData['entries']) {
  const open = new Set(entries.filter(entry => !entry.valid_to).map(entry => entry.id));
  return entries.some(entry => entry.conflict_with && open.has(entry.id) && open.has(entry.conflict_with));
}

export function markArchivedLinks(text: string, aliases: Record<string, string>, archived: Set<string>) {
  return text.replace(
    /\[\[([a-z0-9-]+)(?:\|[^\]\r\n]+)?\]\](?![ \t]*\(archived\))/gi,
    (link, target: string) => archived.has(canonical(target, aliases)) ? `${link} (archived)` : link,
  );
}

export function renderPage(data: PageData, body: string, aliases: Record<string, string>, archived: Set<string>) {
  const facts = data.entries.map(entry => {
    const until = entry.valid_to ? ` – ${entry.valid_to} (exclusive)` : '';
    const conflict = entry.conflict_with ? ` · CONFLICT with ${entry.conflict_with}` : '';
    return `- **${entry.id}** · ${entry.claim} (${entry.valid_from}${until}${conflict})`;
  });
  const custom = customBody(body);
  return markArchivedLinks(`<!-- wiki:facts -->\n# ${markdownLabel(data.title)}\n\n${facts.join('\n')}\n<!-- wiki:end-facts -->\n` +
    (custom ? `\n${custom}\n` : ''), aliases, archived);
}

export function checkedContent(page: Page, redact: (value: string) => void) {
  for (const { note } of page.data.relations ?? []) if (note !== undefined) redact(note);
  const content = serialize(page.data, page.body);
  redact(content);
  const count = lines(content).length;
  if (count > PAGE_LIMIT) {
    fail('E_PAGE_BLOAT', 'Split the facts into related pages before adding more.', {
      lines: count, limit: PAGE_LIMIT, over_by: count - PAGE_LIMIT,
    });
  }
  return content;
}

export function newPage(options: {
  store: Store; input: UpsertInput; old?: Page; schema: Schema; aliases: Record<string, string>;
  archived: Set<string>; now: Date; redact: (value: string) => void;
  expectedDigests?: ReadonlyMap<string, string>;
}): Page {
  const { store, input, old, schema, aliases, archived, now, redact, expectedDigests } = options;
  const canonicalSlug = validate(slug, canonical(input.slug, aliases));
  if (archived.has(canonicalSlug)) fail('E_ARCHIVED', 'This slug belongs to an archived page.');
  if ((old && old.data.rev !== input.expected_rev) || (!old && (input.expected_rev ?? 0) !== 0)) {
    fail('E_REV_CONFLICT', 'The page revision changed. Read the current revision before retrying.', {
      actual_rev: old?.data.rev ?? 0,
    });
  }

  const entries: PageData['entries'] = old?.data.entries.map(entry => ({ ...entry })) ?? [];
  const originals = new Map(entries.map(entry => [entry.id, entry]));
  const ids = new Set(originals.keys());
  const sources = new Map((old?.data.sources ?? []).map(item => [`${item.path}#${item.sha256}`, item]));
  const raw = new Map<string, RawFile>();
  const load = (file: string) => {
    let value = raw.get(file);
    if (!value) { value = store.raw(file); raw.set(file, value); }
    return value;
  };
  for (const item of input.sources ?? []) {
    let actual: RawFile | undefined;
    try { actual = load(item.path); }
    catch (error) { if (!(error instanceof WikiError)) throw error; }
    if (actual?.sha256 !== item.sha256) {
      fail('E_PROVENANCE_FAILED', 'Declared SHA-256 does not match the raw source.', { path: item.path });
    }
    sources.set(`${item.path}#${item.sha256}`, item);
  }
  for (const { supersede_entry_id: supersede, ...entry } of input.entries) {
    if (ids.has(entry.id)) fail('E_SCHEMA_VIOLATION', 'Fact IDs must be unique.', { id: entry.id });
    ids.add(entry.id);
    if (entry.valid_to && entry.valid_to <= entry.valid_from) {
      fail('E_SCHEMA_VIOLATION', 'valid_to must be later than valid_from.', { id: entry.id });
    }
    if (supersede) {
      const predecessor = originals.get(supersede);
      if (!predecessor || predecessor.valid_to || predecessor.valid_from >= entry.valid_from || entry.conflict_with) {
        fail('E_SCHEMA_VIOLATION', 'Supersede an open, older fact using the replacement start date.', { id: entry.id });
      }
      predecessor.valid_to = entry.valid_from;
    }
    const actual = proven(store, entry, load);
    if (expectedDigests && actual.sha256 !== expectedDigests.get(entry.id)) {
      fail('E_PROVENANCE_FAILED', 'Raw bytes changed since the fact was staged.', { id: entry.id, path: actual.path });
    }
    sources.set(`${actual.path}#${actual.sha256}`, actual);
    entries.push({ ...entry, source_sha256: actual.sha256 });
  }
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  for (const entry of entries) {
    if (entry.conflict_with && (entry.conflict_with === entry.id || !byId.has(entry.conflict_with))) {
      fail('E_SCHEMA_VIOLATION', 'conflict_with must refer to a different fact on this page.', { id: entry.id });
    }
  }
  const openConflicts = hasOpenConflicts(entries);
  const requestedStatus = input.status ?? old?.data.status ?? 'verified';
  if (requestedStatus === 'proposed' && openConflicts) {
    fail('E_SCHEMA_VIOLATION', 'Publish conflicting facts with status conflict.');
  }
  if (old && old.data.status !== 'proposed' && requestedStatus === 'proposed') {
    fail('E_SCHEMA_VIOLATION', 'A published page cannot move back to staging.');
  }
  const data = validate(pageData, {
    slug: canonicalSlug,
    title: input.title ?? old?.data.title,
    type: input.type ?? old?.data.type,
    rev: (old?.data.rev ?? 0) + 1,
    created: old?.data.created ?? now.toISOString(),
    updated: now.toISOString(),
    tags: input.tags ?? old?.data.tags ?? [],
    trust_tier: input.trust_tier ?? old?.data.trust_tier ?? 'unverified',
    confidence: input.confidence ?? old?.data.confidence ?? 'medium',
    status: openConflicts ? 'conflict' : requestedStatus,
    sources: [...sources.values()].sort((a, b) => byPath(a.path, b.path) || byPath(a.sha256, b.sha256)),
    entries,
    relations: input.relations ?? old?.data.relations,
  });
  checkWhitelists(data, schema);
  if (data.relations !== undefined) data.relations = normalizeRelations(data, aliases);
  if ((!old || old.data.status === 'proposed') && data.status !== 'proposed' && data.entries.length < schema.minEntries) {
    fail('E_SCHEMA_VIOLATION', 'The page does not meet the SCHEMA.md minimum fact count.');
  }
  let body = old?.body ?? '';
  const alreadyLinked = new Set(wikiLinks(body, aliases));
  for (const link of new Set((input.links ?? []).map(value => canonical(value, aliases)))) {
    if (!alreadyLinked.has(link)) body += `\n- [[${link}]]\n`;
  }
  body = renderPage(data, body, aliases, archived);
  const page = { data, body, path: pagePath(data, schema) };
  checkedContent(page, redact);
  return page;
}
