---
name: wiki-authoring-rules
description: Compile dated, source-backed Wiki facts and preserve evidence when facts change or conflict.
---

# Wiki authoring rules

- Admit facts that change a technical decision, document configuration behavior, or identify a repeatable diagnosis. Use one claim of up to 300 characters per fact.
- Read SCHEMA.md before choosing page types and tags. Resolve aliases to a canonical slug and keep one page per entity or topic.
- Use `wiki_trace({ source_ref, numbered: true })` to read exact line numbers and capture the shortest verbatim quotation that supports the claim. For large raw files, read bounded ranges via `next_source_ref` / `total_lines` rather than dumping whole files repeatedly. Cite `raw/path#Lstart-Lend` and supply the evidence date in `as_of`.
- Return SKIP for lock files, empty notes, routine logs, duplicates, or unsupported speculation. Leave credentials in the source system and exclude them from the Wiki.
- Use `valid_from` and an exclusive `valid_to`. Use `null` while the fact is current. For a replacement, pass `supersede_entry_id` and use the date the replacement took effect. The previous entry remains readable.
- For genuine contradictory evidence across independent sources or unresolved disputes, add the second claim with `conflict_with` set to the first fact's ID and keep both citations (the page stays in `conflict` status while any contradiction remains open). Do NOT record an author's disproved early hypothesis from a chronological troubleshooting or writeup log as an unresolved `conflict_with` pair when later lines in the same document clearly establish the verified conclusion — record the verified conclusion (and optionally a concise pitfall fact if the false lead is a reusable trap).
- Keep pages at 200 lines or fewer. Check `remaining_lines` from `wiki_read` before adding facts to an existing page; split growing pages by subtopic or decision and link the new pages through the `links` or `relations` field.

## Domain schema and redaction

- For a services Wiki, a custom SCHEMA.md can declare `entityTypes: [service, decision]`, `tagTaxonomy: [deployment, reliability]` and `typeDirectories: { service: entities, decision: decisions }`.
- Use typed edges only if SCHEMA.md declares a `relationTypes` whitelist such as `[depends-on, replaces]`. A page can supply `relations: [{ type: depends-on, target: config-store }]`. Optional notes are limited to 160 characters. Use the graph context from `wiki_read` to follow edges in either direction.
- Use the same redaction settings in all writing Modes. A narrowly scoped `redactAllowlist` entry such as `'^fixture_id=[a-f0-9]{64}$'` can exempt a known technical fingerprint matched by a custom rule.

## Extractor submission

- Call `wiki_stage_entry` once per assigned canonical slug. A new page has `base_rev: 0`. For an update, use `wiki_read` and supply its current revision as `base_rev`. When revising specific facts on an existing pending proposal, pass `patch_entries: true` (with only the changed/added facts and optional `remove_entry_ids`) or `replace_existing: true` instead of rewriting untouched entries from scratch.
- Submit the new facts with their quotations, `as_of` dates, and line references. Include `supersede_entry_id` or `conflict_with` when the facts relate to earlier entries, and supply page tags and links when they change.
- Report staged slugs and blockers to the Coordinator. If a proposal already exists for a slug, report it so the Coordinator can schedule review and reassign any remaining work.

## Verifier claim-to-source review

- List proposals with `wiki_list_staging`. For an update, compare the proposed changes with the published page from `wiki_read` and confirm the base revision.
- Call `wiki_trace` for every proposed `source_ref`. Locate the quotation in its original context, then check whether it supports the full claim. Check conditions, exceptions, time ranges and applicable versions. Check for over-inference and unmarked contradictions.
- For a supported proposal, call `wiki_promote_staging` with the reviewed `expected_base_rev` and a short `verification_note`. The tool rechecks original bytes and the published revision before writing. For an unsupported or stale proposal, call `wiki_reject_staging` with the specific reason.
- Preserve contradictory facts when their citations both support them. Use `wiki_resolve_conflict` when evidence establishes a winner and a resolution date. The superseded fact keeps its citation and receives an exclusive `valid_to`.

## Offline Dreaming

1. Run `wiki_dream_status` first. Continue when both activity gates are met, on a first run with activity, or when the user explicitly forces maintenance.
2. Review `wiki_lint` in severity order. Trace suspected facts to raw evidence and use `wiki_upsert_page` with `supersede_entry_id` to keep the old fact and its provenance. Use `wiki_repair_links` for missing links and isolated pages. Merge confirmed duplicate pages with `wiki_merge_pages`. Archive an obsolete zero-recall page with `wiki_archive` and a reason after verifying that its sources are invalid.
3. Run `wiki_lint` again and report remaining findings. Treat drift in evidence still cited by current facts as an error.
4. If the Wiki has its own Git repository, use `wiki_commit` once. Then save the maintenance summary and action counts with `wiki_dream_checkpoint`.
