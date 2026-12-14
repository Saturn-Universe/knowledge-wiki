import { randomUUID } from 'node:crypto';
import { renameSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pageEdges } from './graph.js';
import { inspectRaw, rawTitle } from './intake.js';
import { byPath, canonical } from './store.js';
import type { Store } from './store.js';
import type { Page, PageStatus, RawFile, Recall, Recalls } from './types.js';

type Kind = 'wiki' | 'raw';
type RecordRow = {
  path: string; kind: Kind; slug: string | null; title: string; body: string;
  type: string | null; tags: string; status: PageStatus | null;
  last_recalled_at: string | null; recall_count: number;
};
type Ranked = RecordRow & { score: number };
export type SearchOptions = {
  query: string; type?: string; tags?: string[]; status?: PageStatus; limit?: number; include_raw?: boolean; scope?: 'wiki' | 'raw' | 'all';
};

function tokens(text: string): string[] {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .match(/\p{Script=Han}|(?:(?!\p{Script=Han})[\p{L}\p{N}])+/gu) ?? [];
}

function queryTerms(query: string, aliases: Record<string, string>) {
  const words = tokens(query);
  const terms = new Set(words);
  const phrase = ' ' + words.join(' ') + ' ';
  const expansions = Object.keys(aliases).map(alias => [alias, canonical(alias, aliases)] as const);
  const targets = new Set(expansions.filter(pair => pair
    .some(value => phrase.includes(' ' + tokens(value).join(' ') + ' '))).map(([, target]) => target));
  for (const [alias, target] of expansions) {
    if (targets.has(target)) for (const word of [...tokens(alias), ...tokens(target)]) terms.add(word);
  }
  return [...terms];
}

const searchableTitle = (row: RecordRow) => row.slug ? `${row.title} ${row.slug}` : row.title;

function occurrences(values: string[]) {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return counts;
}

function memoryBm25(rows: RecordRow[], terms: string[]): Ranked[] {
  const corpus = rows.map(row => {
    const title = tokens(searchableTitle(row));
    const body = tokens(row.body);
    return { row, title: occurrences(title), body: occurrences(body), length: title.length + body.length };
  });
  const average = corpus.reduce((sum, doc) => sum + doc.length, 0) / corpus.length || 1;
  const inverse = new Map(terms.map(term => {
    const matching = corpus.filter(doc => doc.title.has(term) || doc.body.has(term)).length;
    return [term, Math.log1p((corpus.length - matching + 0.5) / (matching + 0.5))];
  }));
  const k = 1.2;
  const b = 0.75;
  return corpus.map(doc => {
    const score = terms.reduce((sum, term) => {
      const frequency = 4 * (doc.title.get(term) ?? 0) + (doc.body.get(term) ?? 0);
      return sum + inverse.get(term)! * frequency * (k + 1) /
        (frequency + k * (1 - b + b * doc.length / average));
    }, 0);
    return { ...doc.row, score };
  }).filter(row => row.score > 0);
}

function excerpt(text: string, terms: string[]) {
  const normalized = text.replace(/\s+/gu, ' ').trim();
  const lower = normalized.toLowerCase();
  const positions = terms.map(term => lower.indexOf(term)).filter(position => position >= 0);
  const start = positions.length ? Math.max(0, Math.min(...positions) - 65) : 0;
  const end = start + 250;
  return (start ? '…' : '') + normalized.slice(start, end) + (end < normalized.length ? '…' : '');
}

export class SearchIndex {
  private readonly db: DatabaseSync;
  readonly engine: 'fts5-bm25' | 'memory-bm25';

  constructor(store: Store, forceFallback = false, filename = '.wiki-index.sqlite', mode: 'read' | 'write' | 'memory' = 'write') {
    const dbPath = mode === 'memory' ? ':memory:' : store.resolve(filename);
    this.db = new DatabaseSync(dbPath, { readOnly: mode === 'read' });
    try {
      this.db.exec('PRAGMA busy_timeout = 5000;');
      if (mode === 'read') {
        if (forceFallback) {
          this.engine = 'memory-bm25';
        } else {
          const hasFts = this.db.prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'wiki_fts' LIMIT 1",
          ).get();
          this.engine = hasFts ? 'fts5-bm25' : 'memory-bm25';
        }
        return;
      }
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS documents (
          path TEXT PRIMARY KEY, kind TEXT NOT NULL, slug TEXT, title TEXT NOT NULL, body TEXT NOT NULL,
          type TEXT, tags TEXT NOT NULL, status TEXT, last_recalled_at TEXT, recall_count INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS documents_kind_slug ON documents(kind, slug);
        CREATE TABLE IF NOT EXISTS links (
          from_slug TEXT NOT NULL, to_slug TEXT NOT NULL, PRIMARY KEY(from_slug, to_slug)
        );
        CREATE INDEX IF NOT EXISTS incoming_links ON links(to_slug);
        CREATE TABLE IF NOT EXISTS relations (
          from_slug TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL,
          to_slug TEXT NOT NULL, note TEXT, PRIMARY KEY(from_slug, ordinal)
        );
        CREATE INDEX IF NOT EXISTS incoming_relations ON relations(to_slug);
        CREATE TABLE IF NOT EXISTS index_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      `);
      if (forceFallback) {
        this.engine = 'memory-bm25';
      } else {
        try {
          for (const kind of ['wiki', 'raw']) {
            this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS ${kind}_fts USING fts5(path UNINDEXED, title, body)`);
          }
          this.engine = 'fts5-bm25';
        } catch (error) {
          if (!(error instanceof Error) || !/no such module:\s*fts5/i.test(error.message)) throw error;
          this.engine = 'memory-bm25';
        }
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() { this.db.close(); }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  ready(aliases: Record<string, string>) {
    try {
      const previous = this.db.prepare('SELECT value FROM index_state WHERE key = ?').get('format')?.value;
      return previous === JSON.stringify([3, this.engine, aliases]);
    } catch {
      return false;
    }
  }

  lookupWikiPath(slug: string): string | undefined {
    const row = this.db.prepare(
      "SELECT path FROM documents WHERE kind = 'wiki' AND slug = ? LIMIT 1",
    ).get(slug) as { path?: string } | undefined;
    return row?.path;
  }

  inboundGraph(slug: string): {
    inbound_links: string[];
    inbound_relations: Array<{ type: string; note?: string; source: string }>;
  } {
    const linkRows = this.db.prepare(`
      SELECT l.from_slug
      FROM links l
      JOIN documents d ON d.kind = 'wiki' AND d.slug = l.from_slug
      WHERE l.to_slug = ? AND l.from_slug != ? AND (d.status IS NULL OR d.status != 'proposed')
      ORDER BY d.path
    `).all(slug, slug) as Array<{ from_slug: string }>;
    const relRows = this.db.prepare(`
      SELECT r.from_slug, r.type, r.note
      FROM relations r
      JOIN documents d ON d.kind = 'wiki' AND d.slug = r.from_slug
      WHERE r.to_slug = ? AND r.from_slug != ? AND (d.status IS NULL OR d.status != 'proposed')
      ORDER BY d.path, r.ordinal
    `).all(slug, slug) as Array<{ from_slug: string; type: string; note: string | null }>;
    return {
      inbound_links: linkRows.map(row => row.from_slug),
      inbound_relations: relRows.map(row => ({
        type: row.type,
        ...(row.note !== null ? { note: row.note } : {}),
        source: row.from_slug,
      })),
    };
  }

  private remove(path: string, kind: Kind) {
    if (this.engine === 'fts5-bm25') this.db.prepare(`DELETE FROM ${kind}_fts WHERE path = ?`).run(path);
    this.db.prepare('DELETE FROM documents WHERE path = ?').run(path);
  }

  // Rebuild starts with empty tables. Deleting by UNINDEXED path before each
  // insert would scan a growing FTS table once for every source file.
  private put(row: RecordRow) {
    this.db.prepare('INSERT INTO documents VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      row.path, row.kind, row.slug, row.title, row.body, row.type, row.tags, row.status,
      row.last_recalled_at, row.recall_count,
    );
    if (this.engine === 'fts5-bm25') {
      this.db.prepare(`INSERT INTO ${row.kind}_fts (path, title, body) VALUES (?, ?, ?)`).run(
        row.path, tokens(searchableTitle(row)).join(' '), tokens(row.body).join(' '),
      );
    }
  }

  private putPage(page: Page, aliases: Record<string, string>, recall?: Recall) {
    const { data, path, body } = page;
    this.put({
      path, kind: 'wiki', slug: data.slug, title: data.title, body,
      type: data.type, tags: JSON.stringify(data.tags), status: data.status,
      last_recalled_at: recall?.last_recalled_at ?? null, recall_count: recall?.recall_count ?? 0,
    });
    const { links, relations } = pageEdges(page, aliases);
    const insertLink = this.db.prepare('INSERT INTO links VALUES (?, ?)');
    for (const link of links) insertLink.run(data.slug, link);
    const insertRelation = this.db.prepare('INSERT INTO relations VALUES (?, ?, ?, ?, ?)');
    relations.forEach((edge, ordinal) => insertRelation.run(data.slug, ordinal, edge.type, edge.target, edge.note ?? null));
  }

  private removeEdges(slug: string) {
    this.db.prepare('DELETE FROM links WHERE from_slug = ?').run(slug);
    this.db.prepare('DELETE FROM relations WHERE from_slug = ?').run(slug);
  }

  private putRaw(file: RawFile) {
    this.put({
      path: file.path, kind: 'raw', slug: null, title: rawTitle(file.path), body: file.text,
      type: null, tags: '[]', status: null, last_recalled_at: null, recall_count: 0,
    });
  }

  rebuild(store: Store, pages: Page[], aliases: Record<string, string>, recalls: Recalls) {
    return this.transaction(() => {
      this.db.exec('DELETE FROM links; DELETE FROM relations; DELETE FROM documents');
      if (this.engine === 'fts5-bm25') this.db.exec('DELETE FROM wiki_fts; DELETE FROM raw_fts');
      for (const page of pages) this.putPage(page, aliases, Object.hasOwn(recalls, page.data.slug) ? recalls[page.data.slug] : undefined);
      let rawCount = 0;
      for (const filename of store.rawPaths()) {
        const { file, skip } = inspectRaw(store, filename);
        if (file && !skip) { this.putRaw(file); rawCount++; }
      }
      this.db.prepare('INSERT OR REPLACE INTO index_state VALUES (?, ?)').run('format', JSON.stringify([3, this.engine, aliases]));
      return { wiki_pages: pages.length, raw_files: rawCount, engine: this.engine };
    });
  }

  updatePages(removed: Page[], pages: Page[], aliases: Record<string, string>, recalls: Recalls) {
    this.transaction(() => {
      const affected = [...removed, ...pages];
      for (const path of new Set(affected.map(page => page.path))) this.remove(path, 'wiki');
      for (const slug of new Set(affected.map(page => page.data.slug))) this.removeEdges(slug);
      for (const page of pages) this.putPage(page, aliases, Object.hasOwn(recalls, page.data.slug) ? recalls[page.data.slug] : undefined);
    });
  }

  updateRaw(removed: string[], changed: RawFile[]) {
    this.transaction(() => {
      for (const filename of new Set([...removed, ...changed.map(file => file.path)])) this.remove(filename, 'raw');
      for (const file of changed) this.putRaw(file);
    });
  }

  syncRaw(store: Store) {
    const pending = new Map(this.db.prepare("SELECT path, body FROM documents WHERE kind = 'raw'").all()
      .map(row => [String(row.path), String(row.body)]));
    const changed: RawFile[] = [];
    for (const filename of store.rawPaths()) {
      const { file, skip } = inspectRaw(store, filename);
      if (!file || skip) continue;
      if (pending.get(filename) !== file.text) changed.push(file);
      pending.delete(filename);
    }
    if (pending.size || changed.length) this.updateRaw([...pending.keys()], changed);
  }

  search(options: SearchOptions, aliases: Record<string, string>, recalls: Recalls) {
    const terms = queryTerms(options.query, aliases);
    if (!terms.length) return [];
    const ranked = (kind: Kind): Ranked[] => {
      if (this.engine === 'memory-bm25') {
        const rows = this.db.prepare('SELECT * FROM documents WHERE kind = ?').all(kind) as RecordRow[];
        return memoryBm25(rows, terms);
      }
      const table = `${kind}_fts`;
      const expression = terms.map(term => `"${term}"`).join(' OR ');
      return this.db.prepare(`
        SELECT documents.*, -bm25(${table}, 0, 4, 1) AS score
        FROM ${table} JOIN documents ON documents.path = ${table}.path
        WHERE ${table} MATCH ?
      `).all(expression) as Ranked[];
    };
    const filtered = options.scope === 'raw' ? [] : ranked('wiki').filter(row => {
      const tags = JSON.parse(row.tags) as string[];
      return (!options.type || options.type === row.type) &&
        (!options.status || options.status === row.status) && (options.tags ?? []).every(tag => tags.includes(tag));
    });
    const results = options.scope === 'all' ? filtered.concat(ranked('raw'))
      : options.scope === 'raw' || (!options.scope && !filtered.length && options.include_raw) ? ranked('raw') : filtered;
    return results.sort((a, b) => b.score - a.score || byPath(a.path, b.path)).slice(0, options.limit ?? 10).map(row => {
      const recall = row.slug && Object.hasOwn(recalls, row.slug) ? recalls[row.slug] : undefined;
      return {
        kind: row.kind, slug: row.slug, path: row.path, title: row.title, score: row.score,
        type: row.type, status: row.status, tags: JSON.parse(row.tags) as string[], excerpt: excerpt(row.body, terms),
        last_recalled_at: recall?.last_recalled_at ?? null, recall_count: recall?.recall_count ?? 0,
      };
    });
  }

  updateRecalls(recalls: ReadonlyMap<string, Recall>) {
    this.transaction(() => {
      const update = this.db.prepare('UPDATE documents SET last_recalled_at = ?, recall_count = ? WHERE slug = ?');
      for (const [slug, data] of recalls) update.run(data.last_recalled_at, data.recall_count, slug);
    });
  }
}

export function replaceIndex(
  store: Store, pages: Page[], aliases: Record<string, string>, recalls: Recalls, forceFallback?: boolean,
) {
  const filename = `.wiki-${randomUUID()}.tmp`;
  const temporary = store.resolve(filename);
  const destination = store.resolve('.wiki-index.sqlite');
  try {
    const index = new SearchIndex(store, forceFallback, filename);
    let result: ReturnType<SearchIndex['rebuild']>;
    try { result = index.rebuild(store, pages, aliases, recalls); }
    finally { index.close(); }
    renameSync(temporary, destination);
    return result;
  } finally { rmSync(temporary, { force: true }); }
}
