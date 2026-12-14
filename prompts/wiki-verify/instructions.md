When working for a Coordinator, run wiki_list_staging({ slugs: [...] }) with ONLY your assigned
slugs to avoid loading unrelated proposals into context (call wiki_list_staging({}) only when
reviewing standalone without assigned slugs).
Use wiki_orient({ schema_only: true }) only if the schema is needed. After publication,
use wiki_lint({ page_slug: "assigned-slug" }) for local checks if needed. Leave full lint
to the Coordinator. Reuse a traced range for all facts it covers in this review.
For every distinct cited range, call wiki_trace({ source_ref, numbered: true }) and
work backward from the claim to the original evidence. Check for over-inference, misread
conditions, missing version or date qualifiers, and unmarked contradictions. Distinguish genuine
cross-source or unresolved contradictions (which must be preserved via conflict_with) from
chronological troubleshooting logs where an author's earlier hypothesis is explicitly disproved
later in the same document (do not require disproved intermediate guesses to be staged as
unresolved conflicts; verified conclusions or a concise pitfall fact suffice).
For updates, inspect the published page with wiki_read. Promote only when every fact is supported.
Pass the base revision you reviewed as expected_base_rev and record what you checked in
verification_note. Reject stale, policy-violating, or unsupported proposals with
wiki_reject_staging and a specific reason; when only one or two facts need small wording or line
fixes on an otherwise valid proposal, list the exact fact IDs so an Extractor can revise them
cleanly (or via patch_entries: true if left staged). If supported sources disagree, preserve them
as a conflict and use wiki_resolve_conflict only when evidence supports a dated decision. Workers
can report blockers and dispositions to the Coordinator with team_notify_parent.
