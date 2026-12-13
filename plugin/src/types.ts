import { z } from 'zod';

export const directories = ['entities', 'concepts', 'decisions', 'conflicts'] as const;
export const defaultDirectories: Readonly<Record<string, (typeof directories)[number]>> = {
  entity: 'entities', concept: 'concepts', decision: 'decisions', conflict: 'conflicts',
};
export const slug = z.string().max(80).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
export const sha = z.string().regex(/^[a-f0-9]{64}$/);
export const date = z.iso.date();
const timestamp = z.union([date, z.iso.datetime({ offset: true })]);
export const tier = z.enum(['primary', 'secondary', 'unverified']);
export const status = z.enum(['proposed', 'verified', 'conflict', 'stale']);
export const confidence = z.enum(['high', 'medium', 'low']);
const oneLine = z.string().trim().min(1).regex(/^[^\r\n\u0000-\u001f]+$/);
export const factId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/);
export const source = z.strictObject({ path: z.string().min(1), sha256: sha });
export const fact = z.strictObject({
  id: factId,
  claim: oneLine.max(300),
  valid_from: date,
  valid_to: date.nullable(),
  source_ref: z.string().min(1).max(1024),
  as_of: date,
  evidence_quote: z.string().min(1).max(1200),
  conflict_with: factId.optional(),
  source_sha256: sha.optional(),
});
export const entryInput = fact.omit({ source_sha256: true }).extend({ supersede_entry_id: factId.optional() });
export const relation = z.strictObject({
  type: slug,
  target: slug,
  note: oneLine.max(160).optional(),
});
export const pageData = z.strictObject({
  slug,
  title: oneLine.max(180),
  type: slug,
  rev: z.number().int().positive(),
  created: timestamp,
  updated: timestamp,
  tags: z.array(slug),
  trust_tier: tier,
  confidence,
  status,
  sources: z.array(source).min(1),
  entries: z.array(fact).min(1),
  relations: z.array(relation).optional(),
});
export const stagingData = pageData.omit({ rev: true }).extend({
  status: z.literal('proposed'),
  base_rev: z.number().int().nonnegative(),
  entries: z.array(entryInput.extend({ source_sha256: sha })).min(1),
  links: z.array(slug),
  has_conflict: z.boolean(),
});
export const schemaData = z.object({
  entityTypes: z.array(slug).min(1),
  tagTaxonomy: z.array(slug),
  typeDirectories: z.partialRecord(slug, z.enum(directories)).default({}),
  freshnessWarnDays: z.number().int().positive().default(30),
  minEntries: z.number().int().positive().default(1),
  relationTypes: z.array(slug).default([]),
});
export const configData = z.strictObject({
  workspaceImportDir: z.string().min(1).default('.saturn-wiki/raw/ctf'),
  wikiRoot: z.string().min(1).optional(),
  freshnessWarnDays: z.number().int().positive().optional(),
  dreamMinHours: z.number().nonnegative().default(24),
  dreamMinActivity: z.number().int().nonnegative().default(5),
  redactPatterns: z.array(z.string()).default([]),
  redactAllowlist: z.array(z.string()).default([]),
  completionGuard: z.enum(['none', 'build', 'dream']).default('none'),
  readOnly: z.boolean().default(false),
  contextScope: z.enum(['global', 'main']).default('global'),
  requireVerifyTrace: z.boolean().default(false),
});
export const manifestData = z.strictObject({
  version: z.literal(1),
  files: z.array(source.extend({
    trust_tier: tier,
    ingested_at: timestamp,
    skip: z.string().optional(),
  })),
});
export type WikiConfig = z.infer<typeof configData>;
export type Schema = z.infer<typeof schemaData>;
export type PageData = z.infer<typeof pageData>;
export type Relation = z.infer<typeof relation>;
export type EntryInput = z.infer<typeof entryInput>;
export type PageStatus = z.infer<typeof status>;
export type Source = z.infer<typeof source>;
export type Manifest = z.infer<typeof manifestData>;
export type ManifestFile = Manifest['files'][number];
export type Page = { data: PageData; body: string; path: string };
export type StagingData = z.infer<typeof stagingData>;
export type StagedPage = { data: StagingData; path: string };
export type RawFile = { path: string; text: string; sha256: string };
export type Recall = { last_recalled_at: string; recall_count: number };
export type Recalls = Record<string, Recall>;
export type Changes = Map<string, string | null>;
export type Issue = { code: string; severity: 'error' | 'warning' | 'info'; path: string; detail: string };

export class WikiError extends Error {
  constructor(readonly code: string, message: string, readonly details?: Record<string, unknown>) {
    super(message);
  }
}

export function fail(code: string, message: string, details?: Record<string, unknown>): never {
  throw new WikiError(code, message, details);
}

export function validate<T>(schema: z.ZodType<T>, value: unknown, code = 'E_SCHEMA_VIOLATION'): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  return fail(code, 'Invalid data.', {
    issues: result.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })),
  });
}

export const lines = (text: string) => text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n');
export const ageDays = (value: string, now: Date) =>
  (now.getTime() - Date.parse(value)) / 86_400_000;
