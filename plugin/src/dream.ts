import path from 'node:path';
import { z } from 'zod';
import { planGitIgnore } from './git.js';
import { lint } from './lint.js';
import { byPath, digest, dreamStatePath, json, logRows, planLog } from './store.js';
import type { Store } from './store.js';
import { sha, validate } from './types.js';
import type { Changes, Issue, WikiConfig } from './types.js';

export const checkpointInput = z.strictObject({
  summary: z.string().trim().min(1),
  actions_taken: z.record(z.string().min(1), z.number()).optional(),
});
const dreamState = checkpointInput.extend({
  last_dream_at: z.iso.datetime(),
  last_log_seq: z.number().int().nonnegative(),
  last_log_digest: sha,
  raw_digests: z.record(z.string(), sha),
});
type DreamState = z.infer<typeof dreamState>;

function activitySnapshot(store: Store) {
  const log = [...store.logArchives(), 'log.md'].flatMap(file => logRows(store.read(file)));
  const rows = log.filter(row => !/^- \S+ (?:dream(?: |$)|init$)/.test(row));
  const stored = store.read(dreamStatePath);
  const state = stored === undefined ? undefined : validate(dreamState, JSON.parse(stored));
  return { log, rows, state, raw: store.rawDigests() };
}

function logActivity(rows: string[], state: DreamState) {
  if (digest(json(rows.slice(0, state.last_log_seq))) === state.last_log_digest) {
    return rows.length - state.last_log_seq;
  }
  // A Git revert or branch change can replace the log prefix recorded at the checkpoint.
  return rows.filter(row => row.slice(2, 26) > state.last_dream_at).length;
}

function activityCount({ rows, raw, state }: ReturnType<typeof activitySnapshot>) {
  const before = state?.raw_digests ?? {};
  const files = new Set([...Object.keys(before), ...Object.keys(raw)]);
  const changedFiles = [...files].filter(file => before[file] !== raw[file]).length;
  return changedFiles + (state ? logActivity(rows, state) : rows.length);
}

export function dreamStatus(store: Store, config: WikiConfig, now: Date) {
  const snapshot = activitySnapshot(store);
  const { state } = snapshot;
  const hours = state ? (now.getTime() - Date.parse(state.last_dream_at)) / 3_600_000 : null;
  const activity = activityCount(snapshot);
  const report = lint(store, now, config.freshnessWarnDays);
  const affected = (code: Issue['code']) => [...new Set(report.issues.filter(issue => issue.code === code)
    .map(issue => path.posix.basename(issue.path, '.md')))].sort(byPath);
  return {
    due: hours === null ? activity > 0 : hours >= config.dreamMinHours && activity >= config.dreamMinActivity,
    last_dream_at: state?.last_dream_at ?? null,
    hours_since_last: hours,
    activity_since_last: activity,
    lint_counts: report.counts,
    stale_candidates: affected('stale-unrecalled'),
    broken_link_pages: affected('broken-link'),
    orphan_pages: affected('orphan'),
    unresolved_conflicts: affected('unresolved-conflict'),
    stale_staging_count: report.issues.filter(issue => issue.code === 'stale-staging').length,
  };
}

export function dreamCheckpoint(store: Store, input: z.infer<typeof checkpointInput>, now: Date,
  redact: (value: string) => void) {
  const { summary } = input;
  const actions_taken = Object.fromEntries(Object.entries(input.actions_taken ?? {}).sort(([a], [b]) => byPath(a, b)));
  const action = `dream summary=${JSON.stringify(summary)} actions_taken=${JSON.stringify(actions_taken)}`;
  redact(summary);
  redact(action);
  const snapshot = activitySnapshot(store);
  const { state, rows, raw, log } = snapshot;
  const changes: Changes = new Map();
  planGitIgnore(store, changes);
  if (state?.summary === summary && json(state.actions_taken ?? {}) === json(actions_taken) &&
      activityCount(snapshot) === 0 && log.includes(`- ${state.last_dream_at} ${action}`)) {
    return store.commit(changes, () => ({ checkpointed: false, last_dream_at: state.last_dream_at }));
  }
  const last_dream_at = now.toISOString();
  changes.set(dreamStatePath, json({
    last_dream_at, last_log_seq: rows.length, last_log_digest: digest(json(rows)), raw_digests: raw,
    summary, actions_taken,
  } satisfies DreamState));
  planLog(store, changes, now, action);
  return store.commit(changes, () => ({ checkpointed: true, last_dream_at }));
}
