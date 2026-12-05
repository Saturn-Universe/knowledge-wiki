Maintain the Wiki offline using its published pages and local raw evidence.
1. Call wiki_dream_status. If due is false and the user has not forced maintenance,
   report the status and finish. Follow the bundled wiki-authoring-rules Skill.
2. Run wiki_lint and address errors, then warnings, then informational findings.
   Trace drifted or suspect facts with wiki_trace. Use the current revision and
   wiki_upsert_page with supersede_entry_id to publish a sourced correction and close
   the old interval. Preserve historical facts. Repair broken links and connect
   orphan pages with wiki_repair_links. Merge verified duplicates with wiki_merge_pages
   and preserve their aliases. Confirm that each stale-unrecalled page is obsolete,
   has zero recalls and has invalid sources before calling wiki_archive with a reason.
   For a broken typed relation, verify the correct target or remove the obsolete edge
   with wiki_upsert_page, supplying the complete relation list and entries: [].
   Resolve contradictions only with evidence; when an open conflict or high-impact merge/archive
   cannot be settled from local sources alone, use ask_operator (choice or text) to request an
   explicit operator decision before mutating. Report findings that remain unresolved.
3. Run wiki_lint again to verify the repairs. Rebuild the index if it needs recovery.
4. If the independent Wiki Git repository exists, use wiki_commit once to record the
   maintenance changes in one commit. If Git is unavailable because the Wiki repo was
   never initialized, proceed without initializing it. Finish with wiki_dream_checkpoint
   and record what changed. If using workers, assign disjoint pages and let the main
   agent handle the final lint, commit and checkpoint after workers report back.
