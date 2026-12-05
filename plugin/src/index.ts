import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { contextProvider } from './context-provider.js';
import { canonical } from './store.js';
import { errorOutcome, toolDefinition, toolSpecs, Wiki } from './tools.js';
import type { ToolName } from './tools.js';
import { WikiError } from './types.js';

const readOnlyToolNames = new Set<ToolName>([
  'wiki_orient', 'wiki_search', 'wiki_read', 'wiki_trace', 'wiki_lint',
]);
const dreamMutationToolNames = new Set<string>([
  'wiki_upsert_page', 'wiki_repair_links', 'wiki_merge_pages', 'wiki_resolve_conflict', 'wiki_archive',
]);

type CompletionGuardDecision =
  | { readonly kind: 'allow' }
  | { readonly kind: 'wait'; readonly reason: string }
  | { readonly kind: 'continue'; readonly reason: string; readonly input: string };

type SettledToolRecord = {
  readonly toolName: string;
  readonly arguments: { readonly kind: 'json'; readonly value: unknown } | { readonly kind: 'invalid' };
  readonly result?: { readonly outcome?: { readonly status?: string } };
};

type SettledToolPage = {
  readonly records: readonly SettledToolRecord[];
  readonly nextAfter?: string;
};

type ContextRegistrationOptions = {
  readonly scope?: { readonly kind: 'global' } | { readonly kind: 'role'; readonly roles: readonly ('main' | 'worker' | 'planner' | 'search')[] };
};

type Registrar = {
  pluginId: string;
  workspaceRoot: string;
  registerTool(
    definition: ReturnType<typeof toolDefinition>,
    handler: {
      invoke(input: unknown, context: { signal: AbortSignal; runId?: string; agentSessionId?: string }): Promise<unknown>;
    },
  ): unknown;
  registerContextProvider(provider: ReturnType<typeof contextProvider>, options?: ContextRegistrationOptions): unknown;
  registerCompletionGuard?(
    id: string,
    guard: (input: { readonly runId: string; readonly agentSessionId: string; readonly turnId: string; readonly signal: AbortSignal }) => CompletionGuardDecision | Promise<CompletionGuardDecision>,
  ): unknown;
  queryToolExecutions?(query?: {
    readonly agentSessionId?: string;
    readonly after?: string;
    readonly limit?: number;
    readonly runId?: string;
  }): Promise<SettledToolPage>;
  reportStatus?(status: Readonly<Record<string, unknown>> | undefined): void;
  onDispose?(cleanup: () => void | Promise<void>): void;
};

async function collectSettledTools(
  queryToolExecutions: NonNullable<Registrar['queryToolExecutions']>,
  query: { readonly agentSessionId?: string; readonly runId?: string },
): Promise<SettledToolRecord[]> {
  const records: SettledToolRecord[] = [];
  let after: string | undefined;
  for (let pageIndex = 0; pageIndex < 20; pageIndex++) {
    const page = await queryToolExecutions({ ...query, limit: 50, ...(after !== undefined ? { after } : {}) });
    records.push(...page.records);
    if (!page.nextAfter || page.nextAfter === after) break;
    after = page.nextAfter;
  }
  return records;
}

function extractRawPathFromTraceArgs(args: SettledToolRecord['arguments']): string | undefined {
  if (args.kind !== 'json' || !args.value || typeof args.value !== 'object') return undefined;
  const ref = (args.value as Record<string, unknown>).source_ref;
  if (typeof ref !== 'string' || !ref.startsWith('raw/')) return undefined;
  return ref.split('#')[0];
}

export default {
  id: 'knowledge-wiki',
  version: '0.1.0',
  kind: 'saturn-registrar',
  apiVersion: 1,
  sdkVersion: '0.1.3-dev.12',
  setup(api: Registrar, config: unknown = {}) {
    let lastEngine: string | undefined;
    let wiki!: Wiki;
    const publishStatus = (engine?: string) => {
      if (engine) lastEngine = engine;
      if (!api.reportStatus) return;
      try {
        const initialized = wiki.store.initialized();
        const published_pages = initialized ? wiki.store.pageFiles('wiki').length : 0;
        const pending_staging = initialized ? wiki.store.pageFiles('staging').length : 0;
        api.reportStatus({
          ...(lastEngine ? { search_engine: lastEngine } : {}),
          wiki_root: wiki.store.root,
          initialized,
          published_pages,
          pending_staging,
        });
      } catch {
        if (lastEngine) api.reportStatus({ search_engine: lastEngine });
      }
    };
    wiki = new Wiki(api.workspaceRoot, config, {
      onEngine: search_engine => publishStatus(search_engine),
    });
    const dreamMutatedRuns = new Set<string>();
    const dreamCheckpointedRuns = new Set<string>();
    const toolNames = (Object.keys(toolSpecs) as ToolName[]).filter(
      name => !wiki.config.readOnly || readOnlyToolNames.has(name),
    );
    for (const name of toolNames) {
      const definition = toolDefinition(name, api.pluginId);
      api.registerTool(definition, {
        async invoke(input, context) {
          try {
            if (name === 'wiki_promote_staging' && wiki.config.requireVerifyTrace &&
                api.queryToolExecutions && context.agentSessionId &&
                input && typeof input === 'object' && typeof (input as Record<string, unknown>).slug === 'string') {
              const requestedSlug = (input as Record<string, unknown>).slug as string;
              if (wiki.store.initialized()) {
                const aliases = wiki.store.aliases();
                const targetSlug = canonical(requestedSlug, aliases);
                const staged = wiki.store.staging().find(item => canonical(item.data.slug, aliases) === targetSlug);
                if (staged) {
                  const requiredSources = [...new Set(
                    staged.data.entries.map(entry => entry.source_ref.split('#')[0]).filter(p => p.startsWith('raw/')),
                  )];
                  if (requiredSources.length > 0) {
                    const settled = await collectSettledTools(api.queryToolExecutions, {
                      agentSessionId: context.agentSessionId,
                      ...(context.runId ? { runId: context.runId } : {}),
                    });
                    const traced = new Set<string>();
                    for (const record of settled) {
                      if (record.toolName !== 'wiki_trace' || record.result?.outcome?.status !== 'success') continue;
                      const rawPath = extractRawPathFromTraceArgs(record.arguments);
                      if (rawPath) traced.add(rawPath);
                    }
                    const missingSources = requiredSources.filter(sourcePath => !traced.has(sourcePath));
                    if (missingSources.length > 0) {
                      throw new WikiError(
                        'E_VERIFY_TRACE_REQUIRED',
                        `Trace every cited raw source with wiki_trace before promoting ${targetSlug}: ${missingSources.join(', ')}`,
                        { slug: targetSlug, missing_sources: missingSources },
                      );
                    }
                  }
                }
              }
            }
            const data = await wiki.run(name, input, context.signal);
            if (context.runId) {
              if (dreamMutationToolNames.has(name)) {
                dreamMutatedRuns.add(context.runId);
                dreamCheckpointedRuns.delete(context.runId);
              }
              if (name === 'wiki_dream_checkpoint') dreamCheckpointedRuns.add(context.runId);
            }
            if (definition.effects !== 'read') publishStatus();
            return {
              effect: definition.effects === 'read' ? 'none' : 'applied',
              outcome: { status: 'success', content: [{ type: 'text', text: JSON.stringify(data) }], data },
            };
          } catch (error) {
            if (context.signal.aborted) {
              return { effect: 'none', outcome: { status: 'cancelled', error: {
                code: 'E_CANCELLED', message: 'The operation was cancelled.', retryable: false,
              } } };
            }
            let pending = false;
            if (definition.effects !== 'read') {
              try { pending = wiki.store.pending(); } catch { /* Preserve the original failure. */ }
            }
            return errorOutcome(error, pending);
          }
        },
      });
    }
    const contextOptions: ContextRegistrationOptions | undefined = wiki.config.contextScope === 'main'
      ? { scope: { kind: 'role', roles: ['main'] } }
      : undefined;
    api.registerContextProvider(contextProvider(wiki.store), contextOptions);
    publishStatus();
    if (wiki.config.completionGuard !== 'none') {
      api.registerCompletionGuard?.('knowledge-wiki-completion-guard', async ({ runId }) => {
        if (!wiki.store.initialized()) return { kind: 'allow' };
        if (wiki.config.completionGuard === 'build') {
          const pendingStaging = wiki.store.staging();
          if (pendingStaging.length > 0) {
            const slugs = pendingStaging.map(item => item.data.slug).slice(0, 10).join(', ');
            return {
              kind: 'continue',
              reason: `Pending staging proposals remain unreviewed (${pendingStaging.length}): ${slugs}`,
              input: `Review and resolve all remaining staged proposals (${slugs}) via wiki_list_staging({ summary_only: true }) and wiki-verify@1 workers, then run wiki_lint before completing.`,
            };
          }
          return { kind: 'allow' };
        }
        if (wiki.config.completionGuard === 'dream') {
          let needsCheckpoint = dreamMutatedRuns.has(runId) && !dreamCheckpointedRuns.has(runId);
          if (api.queryToolExecutions) {
            try {
              const settled = await collectSettledTools(api.queryToolExecutions, { runId });
              let lastMutation = -1;
              let lastCheckpoint = -1;
              for (let index = 0; index < settled.length; index++) {
                const record = settled[index];
                if (record.result?.outcome?.status !== 'success') continue;
                if (dreamMutationToolNames.has(record.toolName)) lastMutation = index;
                else if (record.toolName === 'wiki_dream_checkpoint') lastCheckpoint = index;
              }
              if (lastMutation >= 0) needsCheckpoint = lastCheckpoint < lastMutation;
            } catch {
              // Fall back to in-memory tracking if the Host does not support Run-scoped execution queries.
            }
          }
          if (needsCheckpoint) {
            return {
              kind: 'continue',
              reason: 'Wiki maintenance changes have not been checkpointed in this Run',
              input: 'Run wiki_lint, call wiki_commit if the Wiki Git repository is initialized, and finish with wiki_dream_checkpoint before completing.',
            };
          }
          return { kind: 'allow' };
        }
        return { kind: 'allow' };
      });
    }
    api.onDispose?.(() => {
      dreamMutatedRuns.clear();
      dreamCheckpointedRuns.clear();
    });
  },
};

// Operator entry point for initialization and maintenance outside the agent Modes.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [name, input = '{}', config = '{}'] = process.argv.slice(2);
  try {
    if (!name || !Object.hasOwn(toolSpecs, name)) {
      throw new Error('Usage: node plugin/index.mjs <wiki_tool> [input-json] [config-json]');
    }
    const wiki = new Wiki(process.cwd(), JSON.parse(config));
    const result = await wiki.run(name as ToolName, JSON.parse(input));
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } catch (error) {
    const invalid = error instanceof SyntaxError || !name || !Object.hasOwn(toolSpecs, name);
    process.stderr.write(JSON.stringify(invalid ? { message: (error as Error).message } : errorOutcome(error).outcome) + '\n');
    process.exitCode = 1;
  }
}
