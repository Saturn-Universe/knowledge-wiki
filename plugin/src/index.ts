import { setupCommands, selectedWikiRoot } from './library.js';
import path from 'node:path';
import { artifactInput } from './handoff.js';
import { fail, validate } from './types.js';
import { fileURLToPath } from 'node:url';
import { contextProvider } from './context-provider.js';
import { servingWiki, wikiExecutor } from './worker.js';
import { errorOutcome, toolDefinition, toolSpecs, Wiki } from './tools.js';
import type { ToolName } from './tools.js';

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
  defineArtifactExchange?(options: { accept: string[] }): {
    read(id: string): Promise<{ ref: { sha256: string; mediaType: string; contract: string }; bytes: Uint8Array }>;
  };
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
  setupCommands,
  setup(api: Registrar, config: unknown = {}) {
    let lastEngine: string | undefined;
    const base = new Wiki(api.workspaceRoot, config);
    let wiki = base;
    // An in-flight Run must not redirect a write to a new store after a switch.
    const runRoots = new Map<string, string>();
    function select(runId?: string) {
      const root = selectedWikiRoot(api.workspaceRoot, base.config.wikiRoot);
      if (runId) {
        const previous = runRoots.get(runId);
        if (previous && previous !== root) throw new Error('Wiki changed during the Run.');
        if (!previous) {
          if (runRoots.size >= 512) runRoots.delete(runRoots.keys().next().value!);
          runRoots.set(runId, root);
        }
      }
      if (wiki.store.root !== root) {
        wiki = new Wiki(api.workspaceRoot, { ...base.config, wikiRoot: root });
        counts = undefined;
        lastEngine = undefined;
      }
      return wiki;
    }
    let counts: { published_pages: number; pending_staging: number } | undefined;
    const publishStatus = () => {
      if (!api.reportStatus) return;
      try {
        select();
        const initialized = wiki.store.initialized();
        api.reportStatus({
          ...(lastEngine ? { search_engine: lastEngine } : {}),
          wiki_root: wiki.store.root, initialized,
          ...(initialized ? counts : { published_pages: 0, pending_staging: 0 }),
        });
      } catch { /* Status reporting is best effort. */ }
    };
    const exchange = api.defineArtifactExchange?.({ accept: ['saturn.markdown@1'] });
    const executor = wikiExecutor(api.workspaceRoot, wiki.config);
    const dreamMutatedRuns = new Set<string>();
    const dreamCheckpointedRuns = new Set<string>();
    const toolNames = (Object.keys(toolSpecs) as ToolName[]).filter(
      name => !wiki.config.readOnly || readOnlyToolNames.has(name),
    );
    for (const name of toolNames) {
      if (name === 'wiki_import_artifact' && !exchange) continue;
      const definition = toolDefinition(name, api.pluginId);
      api.registerTool(definition, {
        async invoke(input, context) {
          try {
            const target = select(context.runId);
            let traced: string[] | undefined;
            if (name === 'wiki_promote_staging' && wiki.config.requireVerifyTrace &&
                api.queryToolExecutions && context.agentSessionId) {
              const settled = await collectSettledTools(api.queryToolExecutions, {
                agentSessionId: context.agentSessionId,
                ...(context.runId ? { runId: context.runId } : {}),
              });
              traced = settled.filter(record => record.toolName === 'wiki_trace' &&
                record.result?.outcome?.status === 'success')
                .map(record => extractRawPathFromTraceArgs(record.arguments))
                .filter((p): p is string => p !== undefined);
            }
            const reportCounts = Boolean(api.reportStatus) && (!counts || definition.effects !== 'read');
            let document;
            if (name === 'wiki_import_artifact') {
              const { id } = validate(artifactInput, input);
              const received = await exchange!.read(id).catch((error: unknown) => {
                const code = (error as { code?: string })?.code;
                if (code === 'ARTIFACT_EXPIRED') fail('E_NOT_FOUND', 'Handoff expired. Request a fresh export.');
                if (code === 'ARTIFACT_DENIED') fail('E_READ_ONLY', 'Ask the producer to authorize knowledge-wiki.');
                if (code === 'ARTIFACT_INCOMPATIBLE') fail('E_RAW_TEXT', 'Expected saturn.markdown@1.');
                if (code === 'ARTIFACT_CORRUPT') fail('E_SOURCE_CHANGED', 'Handoff changed. Request a fresh export.');
                return fail('E_NOT_FOUND', 'Check the handoff ID and Saturn home.');
              });
              if (received.ref.mediaType !== 'text/markdown' || received.ref.contract !== 'saturn.markdown@1')
                fail('E_RAW_TEXT', 'Expected a Markdown handoff.');
              document = { sha256: received.ref.sha256, bytes: received.bytes };
            }
            const reply = await executor.run({ name, input, document, traced, reportCounts, wikiRoot: target.store.root }, context.signal);
            if ('failure' in reply) {
              if (reply.failure.effect !== 'unknown') context.signal.throwIfAborted();
              return reply.failure;
            }
            const { data, engine } = reply;
            if (context.runId) {
              if (dreamMutationToolNames.has(name)) {
                dreamMutatedRuns.add(context.runId);
                dreamCheckpointedRuns.delete(context.runId);
              }
              if (name === 'wiki_dream_checkpoint') dreamCheckpointedRuns.add(context.runId);
            }
            if (target === wiki && (reply.counts || (engine && engine !== lastEngine))) {
              counts = reply.counts ?? counts;
              lastEngine = engine ?? lastEngine;
              publishStatus();
            }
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
    api.registerContextProvider(contextProvider(wiki.store, select), contextOptions);
    publishStatus();
    if (wiki.config.completionGuard !== 'none') {
      api.registerCompletionGuard?.('knowledge-wiki-completion-guard', async ({ runId }) => {
        const wiki = select(runId);
        if (!wiki.store.initialized()) return { kind: 'allow' };
        if (wiki.config.completionGuard === 'build') {
          const pendingStaging = wiki.store.pageFiles('staging');
          if (pendingStaging.length > 0) {
            const slugs = pendingStaging.slice(0, 10).map(file => path.basename(file, '.md')).join(', ');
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
      return executor.dispose();
    });
  },
};

// Operator entry point for initialization and maintenance outside the agent Modes.
if (!servingWiki && process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [name, input = '{}', config = '{}'] = process.argv.slice(2);
  try {
    if (!name || !Object.hasOwn(toolSpecs, name)) {
      throw new Error('Usage: node plugin/index.mjs <wiki_tool> [input-json] [config-json]');
    }
    const parsed = JSON.parse(config);
    const wiki = new Wiki(process.cwd(), { ...parsed, wikiRoot: parsed.wikiRoot ?? selectedWikiRoot(process.cwd()) });
    const result = await wiki.run(name as ToolName, JSON.parse(input));
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } catch (error) {
    const invalid = error instanceof SyntaxError || !name || !Object.hasOwn(toolSpecs, name);
    process.stderr.write(JSON.stringify(invalid ? { message: (error as Error).message } : errorOutcome(error).outcome) + '\n');
    process.exitCode = 1;
  }
}
