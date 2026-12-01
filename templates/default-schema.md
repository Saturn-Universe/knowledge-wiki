---
entityTypes: [entity, concept, decision, conflict]
tagTaxonomy: [reference, policy, process, architecture, configuration, operations, reliability, troubleshooting]
typeDirectories:
  entity: entities
  concept: concepts
  decision: decisions
  conflict: conflicts
freshnessWarnDays: 30
minEntries: 1
---
# Knowledge Wiki Schema

Capture reusable facts about the workspace and its operating context. A page needs at
least one concise, dated fact backed by a verifiable quotation from a raw source.
Prefer facts that inform a decision, explain a process, or help someone reproduce
a result. Leave empty drafts, routine logs, and unsubstantiated speculation in raw intake.

Trust tiers are `primary` for first-hand records, `secondary` for summaries,
and `unverified` for material of unknown origin. A trust tier describes source
origin. Confidence describes how strongly the cited evidence supports the fact.

To use typed relations, declare the allowed relation slugs in the optional
`relationTypes` list. Pages can then include edges with a type, a target slug,
and an optional note. The default schema leaves typed relations disabled.
