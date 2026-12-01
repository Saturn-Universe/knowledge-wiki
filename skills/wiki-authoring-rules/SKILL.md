---
name: wiki-authoring-rules
description: Compile dated, source-backed Wiki facts and preserve evidence when facts change or conflict.
---

# Wiki authoring rules

- Admit facts that change a technical decision, document configuration behavior, or identify a repeatable diagnosis. Use one claim of up to 300 characters per fact.
- Read SCHEMA.md before choosing page types and tags. Resolve aliases to a canonical slug and keep one page per entity or topic.
- Use wiki_trace to capture the shortest exact quotation that supports the claim. Cite `raw/path#Lstart-Lend` and supply the evidence date in `as_of`.
- Return SKIP for lock files, empty notes, routine logs, duplicates, or unsupported speculation. Leave credentials in the source system and exclude them from the Wiki.
- Use `valid_from` and an exclusive `valid_to`. Use `null` while the fact is current. For a replacement, pass `supersede_entry_id` and use the date the replacement took effect. The previous entry remains readable.
- For contradictory evidence, add the second claim with `conflict_with` set to the first fact's ID. Keep both citations. The page stays in `conflict` status while any contradiction remains open.
- Keep pages at 200 lines or fewer. Split growing pages by subtopic or decision and link the new pages through the `links` field.

## Extractor submission

- Call `wiki_stage_entry` once per assigned canonical slug. A new page has `base_rev: 0`. For an update, use `wiki_read` and supply its current revision as `base_rev`.
- Submit the new facts with their quotations, `as_of` dates, and line references. Include `supersede_entry_id` or `conflict_with` when the facts relate to earlier entries, and supply page tags and links when they change.
- Report staged slugs and blockers to the Coordinator. If a proposal already exists for a slug, report it so the Coordinator can schedule review and reassign any remaining work.

## Verifier claim-to-source review

- List proposals with `wiki_list_staging`. For an update, compare the proposed changes with the published page from `wiki_read` and confirm the base revision.
- Call `wiki_trace` for every proposed `source_ref`. Locate the quotation in its original context, then check whether it supports the full claim. Check conditions, exceptions, time ranges and applicable versions. Check for over-inference and unmarked contradictions.
- For a supported proposal, call `wiki_promote_staging` with the reviewed `expected_base_rev` and a short `verification_note`. The tool rechecks original bytes and the published revision before writing. For an unsupported or stale proposal, call `wiki_reject_staging` with the specific reason.
- Preserve contradictory facts when their citations both support them. Use `wiki_resolve_conflict` when evidence establishes a winner and a resolution date. The superseded fact keeps its citation and receives an exclusive `valid_to`.
