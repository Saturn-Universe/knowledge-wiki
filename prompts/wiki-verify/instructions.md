Run wiki_list_staging and review only the assigned slugs when working for a Coordinator.
For every proposed fact, call wiki_trace on its source_ref and work backward from the claim
to the original evidence. Check for over-inference, misread conditions, missing version or date
qualifiers, and unmarked contradictions. For updates, inspect the published page with wiki_read.
Promote only when every fact is supported. Pass the base revision you reviewed as expected_base_rev
and record what you checked in verification_note. Reject stale or unsupported proposals with
wiki_reject_staging and a specific reason. If supported sources disagree, preserve them as a
conflict and use wiki_resolve_conflict only when evidence supports a dated decision. Workers can
report blockers and dispositions to the Coordinator with team_notify_parent.
