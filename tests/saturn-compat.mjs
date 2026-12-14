import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse as parseToml } from 'smol-toml';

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
const reviewWrites = ['wiki_promote_staging', 'wiki_reject_staging', 'wiki_resolve_conflict'];
const dreamReads = ['wiki_dream_status', 'wiki_list_staging', ...reads];
const dreamNewWrites = ['wiki_dream_checkpoint', 'wiki_merge_pages', 'wiki_repair_links'];
const dreamWrites = [...dreamNewWrites, 'wiki_archive', 'wiki_commit', 'wiki_rebuild_index', 'wiki_resolve_conflict', 'wiki_upsert_page'];
const writes = ['wiki_import_artifact', 'wiki_import_raw', 'wiki_archive', 'wiki_commit', 'wiki_init', 'wiki_prepare_batches', 'wiki_rebuild_index',
  'wiki_stage_entry', 'wiki_upsert_page', ...reviewWrites, ...dreamNewWrites];
const version = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version;

function versionParts(value) {
  return value.split(/[.-]/).map(part => (/^\d+$/.test(part) ? Number(part) : part));
}

function atLeastVersion(actual, minimum) {
  const left = versionParts(actual);
  const right = versionParts(minimum);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const a = left[index];
    const b = right[index];
    if (a === undefined) return false;
    if (b === undefined) return true;
    if (a === b) continue;
    return typeof a === 'number' && typeof b === 'number' ? a > b : String(a).localeCompare(String(b)) > 0;
  }
  return true;
}

// Mode Bundle v1 keeps prompts in prompts/ and references them with instructions_file / text_file.
// Hosts older than 0.1.2-dev.14 only read inline prompts, so the harness expands the files first.
function readPromptFile(bundleRoot, reference) {
  assert.ok(reference.endsWith('.md'), `Prompt reference must be Markdown: ${reference}`);
  const parts = reference.split(/[\\/]/);
  assert.ok(!parts.includes('..'), `Prompt reference must stay inside the bundle: ${reference}`);
  const filename = path.resolve(bundleRoot, ...parts);
  assert.ok(filename.startsWith(`${bundleRoot}${path.sep}`), `Prompt reference must stay inside the bundle: ${reference}`);
  return readFileSync(filename, 'utf8');
}

function expandBundleManifest(filename) {
  const bundleRoot = path.dirname(filename);
  return readFileSync(filename, 'utf8')
    .split(/\r?\n/)
    .map(line => {
      const match = /^(\s*)(instructions_file|text_file)\s*=\s*"([^"]+)"\s*$/.exec(line);
      if (!match) return line;
      const [, indent, field, reference] = match;
      const text = readPromptFile(bundleRoot, reference);
      assert.ok(!text.includes("'''"), `Prompt file must not contain a TOML literal delimiter: ${reference}`);
      const key = field === 'instructions_file' ? 'instructions' : 'text';
      return `${indent}${key} = '''\n${text}'''`;
    })
    .join('\n');
}

async function checkResponsesWire(snapshots) {
  const { canonicalJson, modelConfiguration } = await load('packages/core/dist/index.js');
  const { createModelGateway, digest, ProviderRegistry } = await load('packages/model/dist/index.js');
  const model = { providerId: 'fixture', profileRef: 'fixture@1', modelId: 'wiki-fixture' };
  const baseURL = 'https://provider.example/v1';
  const registry = new ProviderRegistry();
  registry.register({
    id: model.providerId, revision: '1', protocol: 'openai-responses', baseURL,
    apiKeyRef: 'fixture-key', credentialScopeRef: 'fixture-scope', headers: {},
    codecId: 'saturn-responses', codecVersion: 2,
    models: { [model.modelId]: {
      contextWindow: 32768, maxOutputTokens: 256, tools: true, streaming: true,
      parallelToolCalls: false, structuredOutput: false, images: false, files: false,
      responses: {
        store: 'supported', truncation: 'explicit_disabled', instructionPlacement: 'instructions',
        encryptedReasoning: 'not_emitted', encryptedContentInclude: 'not_needed', assistantPhase: 'not_emitted',
        reasoningModel: false, reasoningEfforts: [], reasoningSummary: false, reasoningContexts: [],
        parallelToolCallsParameter: false, metadataParameter: false,
      },
    } },
  });
  const answer = {
    id: 'msg_fixture', type: 'message', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: 'Checked the Wiki tools.', annotations: [] }],
  };
  const response = {
    id: 'resp_fixture', model: model.modelId, created_at: 1, status: 'completed', output: [answer],
    usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 },
  };
  const stream = [
    { type: 'response.created', response },
    { type: 'response.output_item.added', output_index: 0, item: { ...answer, content: [] } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: answer.id, delta: answer.content[0].text },
    { type: 'response.output_item.done', output_index: 0, item: answer },
    { type: 'response.completed', response },
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join('');
  const received = [];
  const gateway = createModelGateway(registry, { resolve: async () => 'fixture-api-key' }, async (url, init) => {
    received.push({ url: String(url), method: init.method, tools: JSON.parse(init.body).tools });
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
  });
  const { binding } = await gateway.describe(model);
  const output = { kind: 'text' };
  const instructions = 'Check the Wiki tools.';
  const fullInput = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: instructions }] }];
  assert.equal(snapshots.length, 8);
  const covered = new Set();
  for (const [label, snapshot] of snapshots) {
    received.length = 0;
    // Match Registry.specs without replacing the schemas frozen by the role filter.
    const tools = snapshot.definitions.map(({ name, version, description, inputSchema }) => ({
      canonicalName: name, wireName: name, version, description, inputSchema,
    }));
    for (const tool of tools) if (tool.canonicalName.startsWith('wiki_')) covered.add(tool.canonicalName);
    const request = {
      id: label, callGroupId: 'wiki-compat', attempt: 1, agentSessionId: 'fixture-agent', runId: 'run', turnId: 'turn',
      model, binding, messages: [], tools, output, maxOutputTokens: 128,
      responses: {
        version: 1, binding, epochId: 'epoch', decision: { kind: 'new' }, instructions,
        fullInput, fullInputDigest: digest(fullInput), replaySources: [], transport: { kind: 'local_replay' },
        configurationDigest: digest(modelConfiguration({ binding, instructions, placement: 'instructions', tools, output })),
      },
      responsesOptions: { storage: 'local_stateless' },
      budget: { estimatedInputTokens: 20, reservedTotalTokens: 148, accuracy: 'conservative_estimate' },
      context: { surfaceSeq: 0, selectedMessageIds: [], assemblyHash: 'assembly', providerVersions: {} },
    };
    let terminal;
    for await (const event of gateway.stream(request, { ...observationContext, timeoutMs: 5000 })) terminal = event;
    assert.equal(terminal?.type, 'finished', `${label}: ${JSON.stringify(terminal?.error)} (${received.length} mock requests)`);
    assert.equal(received.length, 1, label);
    const [sent] = received;
    assert.equal(sent.method, 'POST', label);
    assert.equal(sent.url, `${baseURL}/responses`, label);
    const expected = tools.map(tool => ({
      type: 'function', name: tool.wireName, description: tool.description, parameters: tool.inputSchema, strict: false,
    }));
    assert.equal(canonicalJson(sent.tools), canonicalJson(expected), label);
  }
  assert.deepEqual([...covered].sort(), [...dreamReads, ...writes].toSorted());
}

try {
  assert.ok(atLeastVersion(version, '0.1.2-dev.9'), `Set SATURN_ROOT to a built 0.1.2-dev.9 or newer checkout (found ${version}).`);
  mkdirSync(workspace);
  mkdirSync(path.join(mode, 'plugin'), { recursive: true });
  for (const input of ['package.json', 'mode.toml', 'templates', 'skills', 'prompts', 'plugin/index.mjs']) {
    cpSync(path.join(source, input), path.join(mode, input), { recursive: true });
  }
  writeFileSync(path.join(mode, 'mode.toml'), expandBundleManifest(path.join(source, 'mode.toml')));
  const { freezeContextExtensions } = await load(`${host}/context-extensions.js`);
  const { loadHostConfiguration } = await load(`${host}/host-configuration.js`);
  const { resolveActiveMode, resolveModeToolLayers } = await load(`${host}/modes.js`);
  const { resolveModeSelector } = await load('packages/core/dist/index.js');
  // Parse the manifest directly: parseProviderToml rejects the v1 [bundle] table on older hosts.
  const parsed = parseToml(readFileSync(path.join(mode, 'mode.toml'), 'utf8'));
  const configuration = await loadHostConfiguration(workspace, undefined, env);
  const build = resolveActiveMode(configuration.catalog, 'wiki-build@1');
  const verify = resolveActiveMode(configuration.catalog, 'wiki-verify@1');
  const query = resolveActiveMode(configuration.catalog, 'wiki-query@1');
  const dream = resolveActiveMode(configuration.catalog, 'wiki-dream@1');
  const { loadModePlugins } = await load(`${host}/cordis/plugin-loader.js`);
  const { adaptSaturnPlugin } = await load(`${host}/cordis/plugin-sdk-adapter.js`);

  async function register(selected, saturnTools) {
    const [plugin] = await loadModePlugins(selected.activeMode, configuration, logger);
    const descriptor = plugin.descriptor;
    const { createContextProviderRegistry } = await load('packages/context/dist/index.js');
    const providers = createContextProviderRegistry();
    const statuses = new Map();
    const hooks = [];
    await adaptSaturnPlugin(descriptor, plugin.config).apply({
      effect() {},
      saturnTools,
      saturnPluginHost: { workspaceRoot: workspace, logger, reportPluginStatus: (id, status) => statuses.set(id, status) },
      saturnContext: { registerProvider: provider => providers.register(provider) },
      saturnHooks: { register: (identity, hook) => { hooks.push({ identity, hook }); return () => {}; } },
    });
    return { descriptor, providers, statuses, hooks };
  }

  if (check === 'schema') {
    assert.deepEqual(Object.keys(parsed.modes), ['wiki-build@1', 'wiki-verify@1', 'wiki-query@1', 'wiki-dream@1']);
    for (const ref of Object.keys(parsed.modes)) assert.equal(configuration.modePackageDirectories.get(ref), mode);
    // The bundle keeps prompts in prompts/; the manifest expansion above must reproduce each body.
    assert.match(build.activeMode.prompts.instructions, /Compile a domain-neutral Wiki/);
    assert.match(build.activeMode.prompts.roles.main[0].text, /wiki_prepare_batches/);
    assert.match(build.activeMode.prompts.roles.worker[0].text, /wiki_stage_entry/);
    assert.match(verify.activeMode.prompts.instructions, /wiki_list_staging/);
    assert.match(query.activeMode.prompts.instructions, /wiki_trace/);
    assert.match(dream.activeMode.prompts.instructions, /wiki_dream_checkpoint/);
    assert.deepEqual(build.activeMode.reasoning, { mainEffort: 'low', workerEffort: 'low' });
    assert.deepEqual(verify.activeMode.reasoning, { mainEffort: 'high', workerEffort: 'high' });
    assert.deepEqual(dream.activeMode.reasoning, { mainEffort: 'high', workerEffort: 'high' });
    for (const name of dreamNewWrites) assert.ok(query.activeMode.tools.deniedTools.includes(name));
    for (const name of ['wiki_init', 'wiki_prepare_batches', 'wiki_stage_entry', 'write_file', 'edit_file', 'apply_patch', 'shell']) {
      assert.ok(dream.activeMode.tools.deniedTools.includes(name));
    }
    assert.ok(verify.activeMode.tools.roles.main.allowedTools.includes('team_notify_parent'));
    assert.deepEqual(build.activeMode.team, {
      asyncCoordinator: true, defaultConcurrency: 3, maxConcurrency: 4, maxActiveDepth1: 4,
      maxDepth: 1, workerSoftCheckpointMs: 180000,
    });
    assert.equal(build.activeMode.retry?.toolMaxAttemptsPerCall, 3);
    assert.equal(verify.activeMode.retry?.toolMaxAttemptsPerCall, 3);
    assert.equal(dream.activeMode.retry?.toolMaxAttemptsPerCall, 3);
    assert.equal(build.activeMode.compaction?.enabled, true);
    assert.equal(verify.activeMode.compaction?.enabled, true);
    assert.equal(dream.activeMode.compaction?.enabled, true);
    assert.ok(build.activeMode.tools.roles.main.allowedTools.includes('ask_operator'));
    assert.ok(dream.activeMode.tools.roles.main.allowedTools.includes('ask_operator'));
  } else if (check === 'filter' || check === 'wire') {
    const { createToolsCorePlugin } = await load(`${host}/cordis/tools/tools-core-plugin.js`);
    const { createBuiltinAgentToolsPlugin } = await load(`${host}/cordis/tools/builtin-agent-tools-plugin.js`);
    const { createSkillRegistryService } = await load(`${host}/skills-runtime.js`);
    const resolveWorkerModeRef = selector => resolveModeSelector(selector, build.availableModes)?.ref;
    const workers = new Map();
    const snapshots = [];
    for (const selected of [build, verify, query, dream]) {
      const layers = resolveModeToolLayers(selected.activeMode);
      let service;
      createToolsCorePlugin({
        ...layers, pluginTools: selected.pluginToolGrants.pluginTools,
      }, true, value => createHash('sha256').update(JSON.stringify(value)).digest('hex')).apply({
        provide(name, value) { if (name === 'saturnTools') service = value; },
      });
      if (layers.builtinAgentTools) {
        const skills = await createSkillRegistryService(workspace, selected.activeMode, configuration.catalog, { env, packageRoot: mode });
        const control = async () => ({ status: 'accepted', message: 'Accepted in the compatibility test.' });
        const builtin = createBuiltinAgentToolsPlugin(workspace, undefined, undefined, undefined, undefined,
          skills, async () => {}, control, control, resolveWorkerModeRef);
        await builtin.apply({ saturnTools: service, get() {}, effect(callback) { callback(); } }, observationContext.signal);
      }
      await register(selected, service);
      const version = service.defaultVersion({ tools: true });
      const definitions = await service.registry.snapshot({ toolSetVersion: version });
      const wikiDefinition = definitions.definitions.find(item => item.name === 'wiki_lint');
      // Register canary tools on the real registry to check the Mode filter even if a Host enables more layers.
      const canaries = ['write_file', 'edit_file', 'apply_patch', 'shell', 'run_process'];
      if (selected === query) canaries.push('spawn_team', 'skill', 'team_notify_parent', 'team_steer_member', 'team_stop_member');
      for (const name of canaries) {
        service.registerTool({ ...wikiDefinition, name, source: { kind: 'builtin', sourceId: 'compat-test' } },
          { async invoke() { return { effect: 'none', outcome: { status: 'success', content: [] } }; } }, [version]);
      }
      const run = { modeRef: selected.activeMode.ref, toolSetVersion: version, teamMaxDepth: 1,
        teamAsyncCoordinator: selected.activeMode.team?.asyncCoordinator,
        teamDefaultConcurrency: selected.activeMode.team?.defaultConcurrency ?? 4,
        ...await freezeContextExtensions(workspace, selected.activeMode, undefined) };
      const main = service.freeze(run, { role: 'main' }, false, { admission: true, operatorRequests: false }).toolSnapshot;
      const admission = service.freeze(run, { role: 'worker' }, false, { admission: true, operatorRequests: false });
      const worker = (await service.freezeWorker({ ...run, ...admission }, { members: [] })).toolSnapshot;
      snapshots.push([`${run.modeRef} main`, main], [`${run.modeRef} worker`, worker]);
      workers.set(selected.activeMode.ref, async (name, input) => {
        const definition = worker.definitions.find(item => item.name === name);
        assert.ok(definition, `${name} must be admitted for ${selected.activeMode.ref}`);
        const { handler } = await service.registry.resolveFrozen(definition);
        const result = await handler.invoke(input, observationContext);
        assert.equal(result.outcome.status, 'success', JSON.stringify(result.outcome));
        return result.outcome.data;
      });
      const names = snapshot => snapshot.definitions.map(item => item.name).sort();
      if (selected === query) {
        assert.equal(layers.workspaceTools, false);
        assert.equal(layers.processManager, false);
        assert.equal(layers.builtinAgentTools, false);
        assert.deepEqual(selected.pluginToolGrants.pluginTools['knowledge-wiki'].allowedTools.toSorted(), reads);
        assert.deepEqual(names(main), reads);
        assert.deepEqual(names(worker), reads);
        for (const definition of [...main.definitions, ...worker.definitions]) assert.equal(definition.effects, 'read');
      } else if (selected === build) {
        assert.deepEqual(names(main), ['spawn_team', 'team_steer_member', 'team_stop_member', 'wiki_commit',
          'wiki_import_artifact', 'wiki_import_raw', 'wiki_lint', 'wiki_list_staging', 'wiki_orient', 'wiki_prepare_batches']);
        assert.deepEqual(names(worker), ['skill', 'team_notify_parent', ...reads, 'wiki_import_artifact', 'wiki_import_raw', 'wiki_init', 'wiki_stage_entry'].toSorted());
        const definition = main.definitions.find(item => item.name === 'spawn_team');
        assert.ok(['3', '6', '7'].includes(definition.version), `Cross-Mode assignment requires native spawn_team v3, v6, or v7, got ${definition.version}.`);
        const { handler } = await service.registry.resolveFrozen(definition);
        const result = await handler.invoke({ reason: 'Review the Nginx proposal',
          members: [{ id: 'nginx-reviewer', task: 'Trace and verify the staged Nginx facts.', modeRef: 'wiki-verify@1' }],
        }, observationContext);
        assert.equal(result.outcome.status, 'success', JSON.stringify(result.outcome));
        assert.equal(result.outcome.data.team.members[0].modeRef, verify.activeMode.ref);
      } else if (selected === verify) {
        const tools = ['skill', ...reads, 'wiki_list_staging', 'wiki_rebuild_index', ...reviewWrites];
        assert.deepEqual(names(main), tools.toSorted());
        assert.deepEqual(names(worker), [...tools, 'team_notify_parent'].toSorted());
      } else {
        assert.equal(layers.workspaceTools, false);
        assert.equal(layers.processManager, false);
        const tools = ['skill', ...dreamReads, ...dreamWrites];
        assert.deepEqual(names(main), [...tools, 'spawn_team', 'team_steer_member', 'team_stop_member'].toSorted());
        assert.deepEqual(names(worker), [...tools, 'team_notify_parent'].toSorted());
        assert.deepEqual(selected.pluginToolGrants.pluginTools['knowledge-wiki'].allowedTools.toSorted(),
          [...dreamReads, ...dreamWrites].toSorted());
      }
    }
    const extract = workers.get(build.activeMode.ref);
    const review = workers.get(verify.activeMode.ref);
    const read = workers.get(query.activeMode.ref);
    await extract('wiki_init', {});
    const statement = 'Nginx uses upstream keepalive.';
    writeFileSync(path.join(workspace, '.saturn-wiki', 'raw', 'nginx.md'), statement);
    await extract('wiki_stage_entry', { slug: 'nginx', title: 'Nginx proxy', type: 'entity', entries: [{
      id: 'F-01', claim: statement, valid_from: '2025-03-01', valid_to: null,
      source_ref: 'raw/nginx.md#L1', as_of: '2025-03-01', evidence_quote: statement,
    }] });
    assert.deepEqual((await read('wiki_search', { query: 'nginx' })).results, []);
    const { staging: [proposal] } = await review('wiki_list_staging', {});
    assert.equal((await review('wiki_trace', { source_ref: proposal.entries[0].source_ref })).text, statement);
    await review('wiki_promote_staging', { slug: proposal.slug, expected_base_rev: proposal.base_rev });
    assert.equal((await read('wiki_read', { slug: 'nginx' })).frontmatter.status, 'verified');
    const maintain = workers.get(dream.activeMode.ref);
    assert.equal((await maintain('wiki_dream_status', {})).due, true);
    await maintain('wiki_dream_checkpoint', { summary: 'Reviewed the published proxy settings.' });
    assert.equal((await maintain('wiki_dream_status', {})).due, false);
    if (check === 'wire') await checkResponsesWire(snapshots);
  } else if (check === 'registrar') {
    const { Registry } = await load('packages/tools/dist/index.js');
    const registry = new Registry();
    const { descriptor, providers, statuses } = await register(build, {
      registry, pluginToolVersions: async () => ['1'], registerTool: registry.register.bind(registry),
    });
    assert.equal(descriptor.kind, 'saturn-registrar');
    assert.equal(descriptor.apiVersion, 1);
    assert.equal(descriptor.version, '0.1.0');
    const all = await registry.snapshot({ toolSetVersion: '1' });
    assert.deepEqual(all.definitions.map(item => item.name).sort(), [...dreamReads, ...writes].toSorted());
    assert.equal(all.definitions.find(item => item.name === 'wiki_commit').effects, 'idempotent_write');
    assert.equal(all.definitions.find(item => item.name === 'wiki_dream_checkpoint').effects, 'idempotent_write');
    assert.equal(all.definitions.find(item => item.name === 'wiki_dream_status').effects, 'read');
    for (const name of ['wiki_stage_entry', 'wiki_merge_pages', 'wiki_repair_links', ...reviewWrites]) {
      assert.equal(all.definitions.find(item => item.name === name).effects, 'non_idempotent_write');
    }
    const provider = providers.resolve('knowledge-wiki-index', '1');
    assert.equal((await provider.collect({})).background.length, 0);
    const init = await registry.resolve('wiki_init', '1');
    const initialized = await init.handler.invoke({}, observationContext);
    assert.equal(initialized.outcome.status, 'success');
    for (const [name, input] of [
      ['wiki_repair_links', { slug: 'nginx', expected_rev: 1, register_aliases: { 'bad alias': 'nginx' } }],
      ['wiki_dream_checkpoint', { summary: 'Checked proxy settings.', actions_taken: { '': 1 } }],
    ]) {
      const { handler } = await registry.resolve(name, '1');
      const invalidKey = await handler.invoke(input, observationContext);
      assert.equal(invalidKey.outcome.error?.code, 'E_SCHEMA_VIOLATION', name);
    }
    assert.ok(['fts5-bm25', 'memory-bm25'].includes(statuses.get('knowledge-wiki').search_engine));
    assert.equal(statuses.get('knowledge-wiki').initialized, true);
    assert.equal(statuses.get('knowledge-wiki').published_pages, 0);
    assert.equal(statuses.get('knowledge-wiki').pending_staging, 0);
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
