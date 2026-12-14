// Run after npm run build with node tests/large-wiki-benchmark.mjs.
// Uses a fresh temporary collection and the same registrar entry the Host loads.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import plugin from '../plugin/index.mjs';

const root = mkdtempSync(path.join(tmpdir(), 'saturn-wiki-benchmark-'));
const tools = new Map();
const cleanups = [];
const api = {
  pluginId: 'knowledge-wiki',
  workspaceRoot: root,
  registerTool(definition, handler) { tools.set(definition.name, handler); },
  registerContextProvider() {},
  reportStatus() {},
  onDispose(cleanup) { cleanups.push(cleanup); },
};

async function call(name, input = {}) {
  const { outcome } = await tools.get(name).invoke(input, { signal: new AbortController().signal });
  if (outcome.status !== 'success') throw new Error(JSON.stringify(outcome.error));
  return outcome.data;
}

async function measure(name, input) {
  let ticks = 0;
  let maxGap = 0;
  const start = performance.now();
  let last = start;
  const check = () => {
    const now = performance.now();
    maxGap = Math.max(maxGap, now - last);
    last = now;
  };
  const timer = setInterval(() => { ticks++; check(); }, 20);
  try {
    const result = await call(name, input);
    check();
    console.log(name, {
      totalMs: Math.round(last - start), maxGapMs: Math.round(maxGap), ticks,
      bytes: Buffer.byteLength(JSON.stringify(result)), checkedPages: result.checked_pages,
    });
  } finally { clearInterval(timer); }
}

try {
  plugin.setup(api);
  await call('wiki_init');
  const base = path.join(root, '.saturn-wiki');
  mkdirSync(path.join(base, 'raw/primary'));
  const quote = 'The sample service uses a local configuration file.';
  const page = slug => ({
    slug, title: 'A simple fixture', type: 'entity', tags: ['configuration'],
    entries: [{
      id: 'F-01', claim: quote, valid_from: '2025-03-01', valid_to: null,
      source_ref: 'raw/primary/input.md#L2', as_of: '2025-03-01', evidence_quote: quote,
    }],
  });
  writeFileSync(path.join(base, 'raw/primary/input.md'), '# Sample\n' + quote + '\n');
  await call('wiki_stage_entry', page('new-doc'));
  await call('wiki_upsert_page', page('doc-zero'));
  const sample = readFileSync(path.join(base, 'wiki/entities/doc-zero.md'), 'utf8');
  for (let i = 1; i < 18940; i++) {
    writeFileSync(path.join(base, `wiki/entities/doc-${i}.md`), sample.replaceAll('doc-zero', `doc-${i}`));
  }
  for (let i = 1; i < 10232; i++) {
    writeFileSync(path.join(base, `raw/primary/n-${i}.md`), quote.repeat(36));
  }

  await measure('wiki_rebuild_index');
  await measure('wiki_list_staging', { slugs: ['new-doc'], summary_only: true });
  await measure('wiki_lint', { path_prefix: 'wiki/entities/doc-1.md', summary_only: true });
  await measure('wiki_stage_entry', page('another-doc'));
  await measure('wiki_lint', { page_slug: 'doc-1', summary_only: true });
  for (const scope of ['raw', 'wiki']) await measure('wiki_search', { query: 'sample', scope, limit: 1 });
  await measure('wiki_promote_staging', { slug: 'new-doc', expected_base_rev: 0 });
} finally {
  try { for (const cleanup of cleanups) await cleanup(); }
  finally { rmSync(root, { recursive: true, force: true }); }
}
