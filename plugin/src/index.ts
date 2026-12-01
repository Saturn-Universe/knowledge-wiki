import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { contextProvider } from './context-provider.js';
import { errorOutcome, toolDefinition, toolSpecs, Wiki } from './tools.js';
import type { ToolName } from './tools.js';

type Registrar = {
  pluginId: string;
  workspaceRoot: string;
  registerTool(
    definition: ReturnType<typeof toolDefinition>,
    handler: {
      invoke(input: unknown, context: { signal: AbortSignal }): Promise<unknown>;
    },
  ): unknown;
  registerContextProvider(provider: ReturnType<typeof contextProvider>): unknown;
  reportStatus?(status: { search_engine: string }): void;
};

export default {
  id: 'knowledge-wiki',
  version: '0.1.0',
  kind: 'saturn-registrar',
  apiVersion: 1,
  sdkVersion: '0.1.0',
  setup(api: Registrar, config: unknown = {}) {
    const wiki = new Wiki(api.workspaceRoot, config, {
      onEngine: search_engine => api.reportStatus?.({ search_engine }),
    });
    for (const name of Object.keys(toolSpecs) as ToolName[]) {
      const definition = toolDefinition(name, api.pluginId);
      api.registerTool(definition, {
        async invoke(input, context) {
          try {
            const data = await wiki.run(name, input, context.signal);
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
    api.registerContextProvider(contextProvider(wiki.store));
  },
};

// Operator entry point for initialization and maintenance outside the two agent Modes.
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
