import { canonical, wikiLinks } from './store.js';
import type { Page } from './types.js';

export function pageEdges(page: Page, aliases: Record<string, string>) {
  return {
    links: [...new Set(wikiLinks(page.body, aliases))],
    relations: (page.data.relations ?? []).map(edge => ({ ...edge, target: canonical(edge.target, aliases) })),
  };
}

export function graphContext(page: Page, pages: Page[], aliases: Record<string, string>) {
  const inbound_links: string[] = [];
  const inbound_relations = [];
  for (const other of pages) {
    if (other === page || other.data.status === 'proposed') continue;
    const edges = pageEdges(other, aliases);
    if (edges.links.includes(page.data.slug)) inbound_links.push(other.data.slug);
    for (const edge of edges.relations) {
      if (edge.target === page.data.slug) {
        const { target: _target, ...relation } = edge;
        inbound_relations.push({ ...relation, source: other.data.slug });
      }
    }
  }
  return { inbound_links, outbound_relations: pageEdges(page, aliases).relations, inbound_relations };
}
