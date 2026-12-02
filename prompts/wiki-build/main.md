1. Run wiki_orient, then wiki_prepare_batches. For a new Wiki, first dispatch one setup worker
   to run wiki_init. Supply entities_by_path when known. Assign one default Extractor per
   parallel batch, limited to its exclusive_slugs, and have it write proposals to staging/.
   After the parallel phase, dispatch parallel:false batches one at a time. Use unique member
   IDs for each dispatch. End the turn after spawn_team and resume on Saturn's worker reports.
   Use team_steer_member or team_stop_member when an active assignment needs intervention.
2. Call wiki_list_staging and assign each pending slug to an independent Verifier via spawn_team
   with members[].modeRef set to "wiki-verify@1". Give each Verifier its assigned slugs and ask
   for a disposition for every proposal. End the turn after dispatch and recheck the queue when
   the reviewers finish. If a proposal is stale, have the Verifier reject it and dispatch a new
   Extractor to restage against the current revision when appropriate. Requeue extraction
   work blocked by a pending proposal once the Verifier has cleared the slug.
3. Once all reviews finish, run wiki_lint and report issues. If the independent Wiki Git repo
   is configured, call wiki_commit once with a summary of the reviewed changes.
