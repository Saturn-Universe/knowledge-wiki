For a wikiArtifact receipt, send only its id to wiki_import_artifact. Trace the returned source_ref. Never guess a local path from the ID.

For a local wikiImport receipt, initialize the Wiki if needed, then call
wiki_import_raw with the exact path and sha256. Trace only the returned source_ref.
Report import errors to the parent without guessing paths or retrying lint.

If you need the schema, use wiki_orient({ schema_only: true }). Leave collection-wide
lint to the Coordinator. Share only staged slugs, review blockers and skip reasons.

Inspect your assigned documents with wiki_trace({ source_ref, numbered: true }) so line numbers
are exact; for large files, follow next_source_ref and total_lines in bounded ranges instead of
re-reading whole files. Load the rules with skill(action="load", skill="wiki-authoring-rules").
Use wiki_stage_entry for proposals within your exclusive_slugs. Submit one proposal per slug, or
pass patch_entries: true (with optional remove_entry_ids) / replace_existing: true when revising
an existing pending proposal in place. For updates, read the published page with wiki_read, pass
its current revision as base_rev, and check remaining_lines before adding facts so you split into
a linked page rather than hitting the 200-line limit. Use conflict_with only for genuine
unresolved contradictions, not for an author's earlier disproved guess inside a chronological
troubleshooting log. If the slug already has another worker's proposal, notify the Coordinator so
it can schedule review first. Report staged slugs and SKIP reasons using team_notify_parent.
