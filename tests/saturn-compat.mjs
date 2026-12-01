import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from 'smol-toml';

const [root, check] = process.argv.slice(2);
const source = fileURLToPath(new URL('..', import.meta.url));
const host = 'apps/runtime-host/dist';
const load = relative => import(pathToFileURL(path.join(root, relative)).href);
const temporary = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'wiki-saturn-')));
const workspace = path.join(temporary, 'workspace');
const home = path.join(temporary, 'home');
const mode = path.join(home, 'modes', 'knowledge-wiki');
const env = { SATURN_HOME: home, HOME: home, USERPROFILE: home };
const logger = { info() {}, error() {} };
const observationContext = { signal: new AbortController().signal };
const reads = ['wiki_lint', 'wiki_orient', 'wiki_read', 'wiki_search', 'wiki_trace'];
const writes = ['wiki_archive', 'wiki_init', 'wiki_prepare_batches', 'wiki_rebuild_index', 'wiki_upsert_page'];
const version = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version;

try {
  assert.equal(version, '0.1.2-dev.9', 'Set SATURN_ROOT to a built 0.1.2-dev.9 checkout.');
  mkdirSync(workspace);
  mkdirSync(path.join(mode, 'plugin'), { recursive: true });
  for (const input of ['package.json', 'mode.toml', 'templates', 'skills', 'plugin/index.mjs']) {
    cpSync(path.join(source, input), path.join(mode, input), { recursive: true });
  }
  const { modeDefinitionsSchema, freezeContextExtensions } = await load(`${host}/context-extensions.js`);
  const { loadHostConfiguration } = await load(`${host}/host-configuration.js`);
  const { resolveActiveMode, resolveModeToolLayers } = await load(`${host}/modes.js`);
  const parsed = modeDefinitionsSchema.parse(parse(readFileSync(path.join(mode, 'mode.toml'), 'utf8')).modes);
  const configuration = await loadHostConfiguration(workspace, undefined, env);
  const build = resolveActiveMode(configuration.catalog, 'wiki-build@1');
  const query = resolveActiveMode(configuration.catalog, 'wiki-query@1');
  const { loadModePlugins } = await load(`${host}/cordis/plugin-loader.js`);
  const { adaptSaturnPlugin } = await load(`${host}/cordis/plugin-sdk-adapter.js`);

  async function register(selected, saturnTools) {
    const [plugin] = await loadModePlugins(selected.activeMode, configuration, logger);
    const descriptor = plugin.descriptor;
    const { createContextProviderRegistry } = await load('packages/context/dist/index.js');
    const providers = createContextProviderRegistry();
    const statuses = new Map();
    await adaptSaturnPlugin(descriptor, plugin.config).apply({
      effect() {},
      saturnTools,
      saturnPluginHost: { workspaceRoot: workspace, logger, reportPluginStatus: (id, status) => statuses.set(id, status) },
      saturnContext: { registerProvider: provider => providers.register(provider) },
    });
    return { descriptor, providers, statuses };
  }

  if (check === 'schema') {
    assert.deepEqual(Object.keys(parsed), ['wiki-build@1', 'wiki-query@1']);
    assert.equal(configuration.modePackageDirectories.get('wiki-build@1'), mode);
    assert.equal(configuration.modePackageDirectories.get('wiki-query@1'), mode);
    assert.deepEqual(build.activeMode.reasoning, { mainEffort: 'low', workerEffort: 'medium' });
    assert.deepEqual(build.activeMode.team, {
      asyncCoordinator: true, defaultConcurrency: 3, maxConcurrency: 4, maxActiveDepth1: 4,
      maxDepth: 1, workerSoftCheckpointMs: 180000,
    });
  } else if (check === 'filter') {
    const { createToolsCorePlugin } = await load(`${host}/cordis/tools/tools-core-plugin.js`);
    for (const selected of [build, query]) {
      const layers = resolveModeToolLayers(selected.activeMode);
      let service;
      createToolsCorePlugin({
        ...layers, pluginTools: selected.pluginToolGrants.pluginTools,
      }, true, value => createHash('sha256').update(JSON.stringify(value)).digest('hex')).apply({
        provide(name, value) { if (name === 'saturnTools') service = value; },
      });
      if (layers.builtinAgentTools) await service.setAgentDefinitions(undefined, undefined);
      await register(selected, service);
      const version = service.defaultVersion({ tools: true });
      const definitions = await service.registry.snapshot({ toolSetVersion: version });
      const wikiDefinition = definitions.definitions.find(item => item.name === 'wiki_lint');
      // Register canary tools on the real registry to check the Mode filter even if a Host enables more layers.
      for (const name of ['write_file', 'edit_file', 'apply_patch', 'shell', 'run_process', 'spawn_team', 'skill']) {
        service.registerTool({ ...wikiDefinition, name, source: { kind: 'builtin', sourceId: 'compat-test' } },
          { async invoke() { return { effect: 'none', outcome: { status: 'success', content: [] } }; } }, [version]);
      }
      const run = { modeRef: selected.activeMode.ref, toolSetVersion: version,
        ...await freezeContextExtensions(workspace, selected.activeMode, undefined) };
      const names = role => service.freeze(run, { role }).toolSnapshot.definitions.map(item => item.name).sort();
      if (selected === query) {
        assert.equal(layers.workspaceTools, false);
        assert.equal(layers.processManager, false);
        assert.equal(layers.builtinAgentTools, false);
        assert.deepEqual(selected.pluginToolGrants.pluginTools['knowledge-wiki'].allowedTools.toSorted(), reads);
        assert.deepEqual(names('main'), reads);
        assert.deepEqual(names('worker'), reads);
      } else {
        assert.deepEqual(names('main'), ['spawn_team', 'wiki_lint', 'wiki_orient', 'wiki_prepare_batches']);
        assert.deepEqual(names('worker'), ['skill', ...reads, 'wiki_init', 'wiki_rebuild_index', 'wiki_upsert_page'].toSorted());
      }
    }
  } else if (check === 'registrar') {
    const { Registry } = await load('packages/tools/dist/index.js');
    const registry = new Registry();
    const { descriptor, providers, statuses } = await register(build, {
      registry, pluginToolVersions: async () => ['1'], registerTool: registry.register.bind(registry),
    });
    assert.equal(descriptor.kind, 'saturn-registrar');
    assert.equal(descriptor.apiVersion, 1);
    const all = await registry.snapshot({ toolSetVersion: '1' });
    assert.deepEqual(all.definitions.map(item => item.name).sort(), [...reads, ...writes].toSorted());
    const provider = providers.resolve('knowledge-wiki-index', '1');
    assert.equal((await provider.collect({})).background.length, 0);
    const init = await registry.resolve('wiki_init', '1');
    const initialized = await init.handler.invoke({}, observationContext);
    assert.equal(initialized.outcome.status, 'success');
    assert.ok(['fts5-bm25', 'memory-bm25'].includes(statuses.get('knowledge-wiki').search_engine));
    assert.match((await provider.collect({})).background[0].text, /Wiki index/);
    const invalid = await registry.resolve('wiki_upsert_page', '1');
    const missing = await invalid.handler.invoke({
      slug: 'nginx', title: 'Nginx proxy', type: 'entity', entries: [{
        id: 'F-01', claim: 'Nginx uses upstream keepalive.', valid_from: '2025-03-01',
        valid_to: null, as_of: '2025-03-01', evidence_quote: 'Nginx uses upstream keepalive.',
      }],
    }, observationContext);
    assert.equal(missing.outcome.error.code, 'E_PROVENANCE_FAILED');
    const statement = 'Nginx uses upstream keepalive.';
    writeFileSync(path.join(workspace, '.saturn-wiki', 'raw', 'nginx.md'), statement);
    const written = await invalid.handler.invoke({
      slug: 'nginx', title: 'Nginx proxy', type: 'entity', entries: [{
        id: 'F-01', claim: statement, valid_from: '2025-03-01', valid_to: null,
        source_ref: 'raw/nginx.md#L1', as_of: '2025-03-01', evidence_quote: statement,
      }],
    }, observationContext);
    assert.equal(written.outcome.status, 'success');
    assert.equal(written.outcome.data.rev, 1);
  } else if (check === 'skill') {
    const { createSkillRegistryService, createNativeSkillTool } = await load(`${host}/skills-runtime.js`);
    const { parseSkillFrontmatter } = await load('packages/protocol/dist/skills.js');
    const packageRoot = configuration.modePackageDirectories.get(build.activeMode.ref);
    const registry = await createSkillRegistryService(workspace, build.activeMode, configuration.catalog, { env, packageRoot });
    const result = await createNativeSkillTool(registry).handler.invoke({
      action: 'load', skill: 'wiki-authoring-rules',
    }, observationContext);
    assert.equal(result.outcome.status, 'success', JSON.stringify(result.outcome));
    assert.equal(result.outcome.data.scope, 'mode');
    const file = parseSkillFrontmatter(result.outcome.data.content);
    assert.equal(file.name, 'wiki-authoring-rules');
    assert.ok(file.description);
    assert.match(result.outcome.data.content, /supersede_entry_id/);
  } else {
    throw new Error(`Unexpected check: ${check}`);
  }
} finally {
  rmSync(temporary, { recursive: true, force: true, maxRetries: 3 });
}
