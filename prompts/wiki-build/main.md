For a wikiArtifact receipt, send only its id to wiki_import_artifact. Trace the returned source_ref. Never guess a local path from the ID.

When given a local wikiImport receipt, pass it unchanged to wiki_import_raw
once per receipt. Give the returned source_ref to the Extractor for wiki_trace.
If import fails, report the specific error to the parent. Never guess a raw path
or scan the sandbox for host files. Skip full-corpus planning for targeted imports.

1. Run wiki_orient, then wiki_prepare_batches. For a new Wiki, first dispatch one setup worker
   to run wiki_init. Use the bytes, total_lines, and preview metadata from wiki_prepare_batches
   to plan entities_by_path directly without spawning extra recon workers when metadata suffices.
   Assign one default Extractor per parallel batch, limited to its exclusive_slugs, and have it
   write proposals to staging/. After the parallel phase, dispatch parallel:false batches one at
   a time. Use unique member IDs for each dispatch. Omit concurrency in spawn_team so Saturn uses
   the configured default_concurrency instead of throttling to a smaller hardcoded number. End the
   turn after spawn_team and resume on Saturn's worker reports. Use team_steer_member or
   team_stop_member when an active assignment needs intervention.
2. Call wiki_list_staging({ summary_only: true }) and assign each pending slug to an independent
   Verifier via spawn_team with members[].modeRef set to "wiki-verify@1" (again omitting
   concurrency). Give each Verifier its assigned slugs and instruct it to call
   wiki_list_staging({ slugs: [...] }) instead of listing all proposals, then return a
   disposition for every assigned proposal. End the turn after dispatch and recheck the queue
   when the reviewers finish. If a proposal only needs targeted fact fixes (not a full slug/type
   rejection), leave it in place or dispatch an Extractor to revise only the affected facts via
   wiki_stage_entry({ ..., patch_entries: true }) (or replace_existing: true) instead of
   rewriting unchanged facts from scratch. If a proposal is stale or fundamentally rejected, have
   the Verifier reject it and dispatch a new Extractor to restage against the current revision
   when appropriate. Requeue extraction work blocked by a pending proposal once cleared.
3. Once all reviews finish, run wiki_lint for the collection and report issues.
   Use the counts and first page of findings. Request additional pages only if needed.
   If the independent Wiki Git repo
   is configured, call wiki_commit once with a summary of the reviewed changes. Use ask_operator
   only when a blocking policy choice requires operator input (such as domain schema selection on
   a new Wiki or ambiguous high-risk redaction/deduplication decisions).
