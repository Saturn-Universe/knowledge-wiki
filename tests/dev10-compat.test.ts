import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import plugin from '../plugin/src/index.js';
import { projectRoot, workspace } from './helpers.js';

type SettledMockRecord = {
  readonly toolName: string;
  readonly arguments: { readonly kind: 'json'; readonly value: unknown } | { readonly kind: 'invalid' };
  readonly result?: { readonly outcome?: { readonly status?: string } };
};

function mountPlugin(
  workspaceRoot: string,
  config: Record<string, unknown> = {},
  options: { settledRecords?: SettledMockRecord[] } = {},
) {
  const tools = new Map<string, {
    definition: { name: string; effects: string };
    handler: { invoke: (input: unknown, ctx: { signal: AbortSignal; runId?: string; agentSessionId?: string }) => Promise<unknown> };
  }>();
  const guards = new Map<string, (input: { runId: string; agentSessionId: string; turnId: string; signal: AbortSignal }) => unknown>();
  const contextRegistrations: { provider: unknown; options: unknown }[] = [];
  const statuses: Record<string, unknown>[] = [];
  const cleanups: (() => void | Promise<void>)[] = [];
  const settled = options.settledRecords;
  plugin.setup(
    {
      pluginId: 'knowledge-wiki',
      workspaceRoot,
      registerTool(definition, handler) {
        tools.set(definition.name, { definition, handler });
      },
      registerContextProvider(provider, regOptions) {
        contextRegistrations.push({ provider, options: regOptions });
      },
      registerCompletionGuard(id, guard) {
        guards.set(id, guard);
      },
      ...(settled
        ? {
          async queryToolExecutions() {
            return { records: [...settled] };
          },
        }
        : {}),
      reportStatus(status) {
        if (status) statuses.push({ ...status });
      },
      onDispose(fn) {
        cleanups.push(fn);
      },
    },
    config,
  );
  return {
    tools,
    guards,
    contextRegistrations,
    statuses,
    async call(name: string, input: unknown = {}, runId = 'run-1', agentSessionId = 'agent-1') {
      const entry = tools.get(name);
      if (!entry) throw new Error(`Tool not registered: ${name}`);
      return entry.handler.invoke(input, { signal: new AbortController().signal, runId, agentSessionId });
    },
    async dispose() {
      for (const fn of cleanups) await fn();
    },
  };
}

describe('Saturn dev.10 adaptations', () => {
  it('registers only read-only tools when config.readOnly is true', () => {
    const dir = workspace();
    const mounted = mountPlugin(dir, { readOnly: true });
    expect([...mounted.tools.keys()].sort()).toEqual([
      'wiki_lint',
      'wiki_orient',
      'wiki_read',
      'wiki_search',
      'wiki_trace',
    ]);
    expect(mounted.guards.size).toBe(0);
  });

  it('guards wiki-build completion until staging proposals are cleared', async () => {
    const dir = workspace();
    const mounted = mountPlugin(dir, { completionGuard: 'build' });
    const guard = mounted.guards.get('knowledge-wiki-completion-guard');
    expect(guard).toBeDefined();

    const ctx = { runId: 'run-build', agentSessionId: 'main', turnId: 'turn-1', signal: new AbortController().signal };
    expect(await guard!(ctx)).toEqual({ kind: 'allow' });

    const schemaTemplatePath = path.join(projectRoot, 'templates', 'default-schema.md');
    await mounted.call('wiki_init', { schemaTemplatePath }, 'run-build');
    const claim = 'Nginx enables upstream keepalive connections.';
    writeFileSync(path.join(dir, '.saturn-wiki', 'raw', 'nginx.md'), claim);
    await mounted.call(
      'wiki_stage_entry',
      {
        slug: 'nginx',
        title: 'Nginx',
        type: 'entity',
        entries: [{
          id: 'F-01',
          claim,
          valid_from: '2025-03-01',
          valid_to: null,
          source_ref: 'raw/nginx.md#L1',
          as_of: '2025-03-01',
          evidence_quote: claim,
        }],
      },
      'run-build',
    );

    const hold = (await guard!(ctx)) as { kind: string; reason?: string };
    expect(hold.kind).toBe('continue');
    expect(hold.reason).toMatch(/nginx/);

    await mounted.call('wiki_promote_staging', { slug: 'nginx', expected_base_rev: 0 }, 'run-build');
    expect(await guard!(ctx)).toEqual({ kind: 'allow' });
    await mounted.dispose();
  });

  it('guards wiki-dream completion until maintenance mutations are checkpointed', async () => {
    const dir = workspace();
    const mounted = mountPlugin(dir, { completionGuard: 'dream' });
    const guard = mounted.guards.get('knowledge-wiki-completion-guard');
    expect(guard).toBeDefined();

    const schemaTemplatePath = path.join(projectRoot, 'templates', 'default-schema.md');
    await mounted.call('wiki_init', { schemaTemplatePath }, 'run-dream');
    const claim = 'Nginx enables upstream keepalive connections.';
    writeFileSync(path.join(dir, '.saturn-wiki', 'raw', 'nginx.md'), claim);

    const ctx = { runId: 'run-dream', agentSessionId: 'main', turnId: 'turn-1', signal: new AbortController().signal };
    expect(await guard!(ctx)).toEqual({ kind: 'allow' });

    await mounted.call(
      'wiki_upsert_page',
      {
        slug: 'nginx',
        title: 'Nginx',
        type: 'entity',
        entries: [{
          id: 'F-01',
          claim,
          valid_from: '2025-03-01',
          valid_to: null,
          source_ref: 'raw/nginx.md#L1',
          as_of: '2025-03-01',
          evidence_quote: claim,
        }],
      },
      'run-dream',
    );

    const hold = (await guard!(ctx)) as { kind: string; reason?: string };
    expect(hold.kind).toBe('continue');
    expect(hold.reason).toMatch(/checkpointed/i);

    await mounted.call('wiki_dream_checkpoint', { summary: 'Verified nginx.' }, 'run-dream');
    expect(await guard!(ctx)).toEqual({ kind: 'allow' });
    await mounted.dispose();
  });

  it('persists dream completion guard via queryToolExecutions across restarts and enforces verify trace gating', async () => {
    const dir = workspace();
    const settled: SettledMockRecord[] = [];
    const schemaTemplatePath = path.join(projectRoot, 'templates', 'default-schema.md');

    // Role-scoped context provider + verify trace gate + status reporting.
    const verifyMount = mountPlugin(dir, { contextScope: 'main', requireVerifyTrace: true }, { settledRecords: settled });
    expect(verifyMount.contextRegistrations[0].options).toEqual({ scope: { kind: 'role', roles: ['main'] } });
    await verifyMount.call('wiki_init', { schemaTemplatePath }, 'run-v1', 'verifier-1');
    const claim = 'Nginx enables upstream keepalive connections.';
    writeFileSync(path.join(dir, '.saturn-wiki', 'raw', 'nginx.md'), claim);
    await verifyMount.call('wiki_stage_entry', {
      slug: 'nginx',
      title: 'Nginx',
      type: 'entity',
      entries: [{
        id: 'F-01', claim, valid_from: '2025-03-01', valid_to: null,
        source_ref: 'raw/nginx.md#L1', as_of: '2025-03-01', evidence_quote: claim,
      }],
    }, 'run-v1', 'extractor-1');

    // Without a settled wiki_trace record, promotion is rejected with E_VERIFY_TRACE_REQUIRED.
    const blocked = await verifyMount.call('wiki_promote_staging', { slug: 'nginx', expected_base_rev: 0 }, 'run-v1', 'verifier-1') as {
      outcome: { status: string; error?: { code: string }; data?: { missing_sources?: string[] } };
    };
    expect(blocked.outcome.status).toBe('error');
    expect(blocked.outcome.error?.code).toBe('E_VERIFY_TRACE_REQUIRED');
    expect(blocked.outcome.data?.missing_sources).toEqual(['raw/nginx.md']);

    // Record a settled successful wiki_trace and retry promotion.
    settled.push({
      toolName: 'wiki_trace',
      arguments: { kind: 'json', value: { source_ref: 'raw/nginx.md#L1', numbered: true } },
      result: { outcome: { status: 'success' } },
    });
    const promoted = await verifyMount.call('wiki_promote_staging', { slug: 'nginx', expected_base_rev: 0 }, 'run-v1', 'verifier-1') as {
      outcome: { status: string };
    };
    expect(promoted.outcome.status).toBe('success');
    expect(verifyMount.statuses.at(-1)).toMatchObject({
      initialized: true, published_pages: 1, pending_staging: 0,
    });
    await verifyMount.dispose();

    // Fresh dream mount (simulating Host restart with empty in-memory sets) reads settled records.
    const dreamSettled: SettledMockRecord[] = [
      { toolName: 'wiki_dream_checkpoint', arguments: { kind: 'json', value: { summary: 'Earlier pass' } }, result: { outcome: { status: 'success' } } },
      { toolName: 'wiki_upsert_page', arguments: { kind: 'json', value: { slug: 'nginx' } }, result: { outcome: { status: 'success' } } },
    ];
    const dreamMount = mountPlugin(dir, { completionGuard: 'dream' }, { settledRecords: dreamSettled });
    const guard = dreamMount.guards.get('knowledge-wiki-completion-guard')!;
    const ctx = { runId: 'run-recovered', agentSessionId: 'main', turnId: 'turn-2', signal: new AbortController().signal };
    expect(await guard(ctx)).toMatchObject({ kind: 'continue' });

    dreamSettled.push({
      toolName: 'wiki_dream_checkpoint',
      arguments: { kind: 'json', value: { summary: 'Final checkpoint' } },
      result: { outcome: { status: 'success' } },
    });
    expect(await guard(ctx)).toEqual({ kind: 'allow' });
    await dreamMount.dispose();
  });
});
