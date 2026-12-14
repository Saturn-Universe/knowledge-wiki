import { INDEX_LIMIT, topicMap } from './store.js';
import type { Store } from './store.js';
import { lines } from './types.js';

export function contextProvider(initial: Store, select?: (runId?: string) => { store: Store }) {
  const id = 'knowledge-wiki-index';
  const version = '1';
  const priority = 50;
  const guide = 'Use wiki_search, wiki_read and wiki_trace for details and sources.';
  return {
    id, version, phase: 'extensions' as const, priority, required: false, timeoutMs: 1_000,
    async collect(input?: { runId?: string }) {
      const store = select?.(input?.runId).store ?? initial;
      const background: { id: string; source: string; priority: number; text: string; required: boolean }[] = [];
      const result = { providerId: id, version, prompt: [], background, tools: [], relevantTurnIds: [] };
      if (!store.initialized() || store.pending()) return result;
      const header = store.read(topicMap) ?? store.read('index.md');
      const rows = header ? lines(header) : [];
      if (rows.length === INDEX_LIMIT) rows[0] = `${rows[0]} — ${guide}`;
      else rows.unshift(guide);
      const text = rows.length <= INDEX_LIMIT && header
        ? rows.join('\n')
        : `# Wiki index needs rebuilding\nThe stored catalog is missing or exceeds 150 lines. ${guide}`;
      background.push({ id, source: id, priority, text, required: false });
      return result;
    },
  };
}
