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
- For contradictory evidence, add the second claim with `conflict_with` set to the first fact's ID. Keep both citations. The page displays CONFLICT until the discrepancy is resolved.
- Read the current revision before an update and pass it as `expected_rev`. On a revision conflict, review that page again before retrying.
- Keep pages at 200 lines or fewer. Split growing pages by subtopic or decision and link the new pages through the `links` field.
