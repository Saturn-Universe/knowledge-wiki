# Knowledge Wiki 进阶参考

[返回快速上手](README.md) · [安装](#安装) · [配置和领域 Schema](#配置和领域-schema) · [工具与工作流](#工具与工作流) · [独立 Git 与回滚](#独立-git-与回滚) · [存储和索引恢复](#存储和索引恢复)

## 版本与兼容性

Knowledge Wiki 0.1.0 使用 Mode Bundle v1 和 Plugin API v1。四个 Wiki Mode 需要 Saturn `0.1.3-dev.10` 或更高版本。使用 `/wiki` 另需支持 `setupCommands` 的 Saturn 构建。首次安装前请确认 Node.js 版本满足当前 Saturn 的要求。

建库默认使用 `low` 推理档位提取资料，独立核验使用 `high`。本地 `config.toml` 中的 Mode 推理配置优先于这些默认值。

## 安装

推荐使用 Saturn 的 Mode 命令。仓库已提交自包含的 `plugin/index.mjs`；只有修改源码后才需要在仓库根目录重新运行 `npm ci` 和 `npm run build`。校验并安装当前目录：

```bash
saturn mode check .
saturn mode install .
```

也可以直接从 GitHub 安装：

```bash
saturn mode install https://github.com/Saturn-Universe/knowledge-wiki
```

插件使用 Node.js 22.13 或更新版本的内置 SQLite。Saturn `0.1.3-dev.10+` 宿主使用 Node.js 26，并提供持久化 Completion Guard、`queryToolExecutions`、`ask_operator`、按角色作用域的 Context Provider 以及 Mode 级 `retry`/`compaction` 配置。低于该版本的 Saturn 请先升级。

需要手工放置时，可用下面的命令。目录内有同名文件时会更新该 Mode 包。

PowerShell 安装命令如下。

```powershell
$mode = Join-Path ($env:SATURN_HOME ?? (Join-Path $HOME '.saturn')) 'modes/knowledge-wiki'; New-Item -ItemType Directory -Force (Join-Path $mode 'plugin') | Out-Null; Copy-Item .\package.json, .\mode.toml, .\templates, .\skills, .\prompts -Destination $mode -Recurse -Force; Copy-Item .\plugin\index.mjs -Destination (Join-Path $mode 'plugin') -Force
```

Bash 安装命令如下。

```bash
mode="${SATURN_HOME:-$HOME/.saturn}/modes/knowledge-wiki"; mkdir -p "$mode/plugin" && cp -R package.json mode.toml templates skills prompts "$mode/" && cp plugin/index.mjs "$mode/plugin/"
```

在目标工作区打开 Saturn，用 `/mode wiki-build@1` 入库、`/mode wiki-query@1` 查询、`/mode wiki-verify@1` 手动处理待审页，或用 `/mode wiki-dream@1` 开展离线维护。默认知识库路径是工作区下的 `.saturn-wiki`。把原始文档放进该目录的 `raw/`。首次运行时 Build 可以派一个 Worker 初始化，也可以在目标工作区调用已安装的 CLI。

```bash
node "${SATURN_HOME:-$HOME/.saturn}/modes/knowledge-wiki/plugin/index.mjs" wiki_init '{"initGit":true}'
node "${SATURN_HOME:-$HOME/.saturn}/modes/knowledge-wiki/plugin/index.mjs" wiki_dream_status
node "${SATURN_HOME:-$HOME/.saturn}/modes/knowledge-wiki/plugin/index.mjs" wiki_archive '{"slug":"retired-proxy","expected_rev":3,"reason":"Proxy configuration retired"}'
node "${SATURN_HOME:-$HOME/.saturn}/modes/knowledge-wiki/plugin/index.mjs" wiki_commit '{"message":"Publish reviewed Wiki changes"}'
node "${SATURN_HOME:-$HOME/.saturn}/modes/knowledge-wiki/plugin/index.mjs" wiki_rebuild_index
```

直接调用时，参数依次为工具名、JSON 输入和可选的 JSON 插件配置。相对路径以当前工作区为基准。

## 知识库目录和绑定

库名可用小写字母、数字、短横线和下划线。用户目录默认是 `~/.saturn`，可用 `SATURN_HOME` 指定。注册表和工作区绑定保存在 `knowledge/libraries.json`，新建和导入的库位于 `knowledge/libraries/<名称>`。Windows 和 WSL 默认使用各自的用户目录。切换前请结束该工作区的所有 Run，包括其他终端正在跟踪的任务。

工作区绑定优先于 Mode 的 `wikiRoot` 配置。`/wiki use local` 指定当前工作区的 `.saturn-wiki/`，`/wiki reset` 清除绑定，恢复 `wikiRoot` 或默认目录。直接调用插件 CLI 时，显式传入的 `wikiRoot` 优先。

导入复制原文、发布页、提案、归档、元数据和日志，跳过 Git 历史和本地 SQLite 缓存。导入前请先恢复源库的未完成事务。管理命令在本地运行，不请求模型。建库、审核、查询和维护会使用配置的模型。

## 配置和领域 Schema

可在受信任的 `$SATURN_HOME/config.toml` 内覆盖包的配置。自定义目录时，给四个 Mode 配置相同的 `wikiRoot`。Build、Verify 和 Dream 使用相同的脱敏规则。

```toml
[modes."wiki-build@1".plugins."knowledge-wiki".config]
wikiRoot = "docs/knowledge"
freshnessWarnDays = 45
redactPatterns = ['\bfixture_id=[a-f0-9]{64}\b']
redactAllowlist = ['^fixture_id=[a-f0-9]{64}$']

[modes."wiki-query@1".plugins."knowledge-wiki".config]
wikiRoot = "docs/knowledge"
freshnessWarnDays = 45

[modes."wiki-verify@1".plugins."knowledge-wiki".config]
wikiRoot = "docs/knowledge"
freshnessWarnDays = 45
redactPatterns = ['\bfixture_id=[a-f0-9]{64}\b']
redactAllowlist = ['^fixture_id=[a-f0-9]{64}$']

[modes."wiki-dream@1".plugins."knowledge-wiki".config]
wikiRoot = "docs/knowledge"
freshnessWarnDays = 45
dreamMinHours = 24
dreamMinActivity = 5
redactPatterns = ['\bfixture_id=[a-f0-9]{64}\b']
redactAllowlist = ['^fixture_id=[a-f0-9]{64}$']
```

初始化可传 `schemaTemplatePath`、`entityTypes` 和 `tagTaxonomy`。也可以从 [默认 SCHEMA.md](templates/default-schema.md) 派生新模板。保留 YAML 头中的白名单和规则字段，用正文描述领域范围、内容准入和标签用法。

```yaml
---
entityTypes: [service, decision]
tagTaxonomy: [deployment, reliability]
relationTypes: [depends-on, replaces]
typeDirectories:
  service: entities
  decision: decisions
minEntries: 1
freshnessWarnDays: 30
---
# 服务运维知识库
```

`typeDirectories` 将自定义类型映射到 `entities`、`concepts`、`decisions` 或 `conflicts`。未指定映射的自定义类型放进 `entities`。在 `aliases.json` 中定义别名，例如 `{"pg":"postgresql"}`。可以使用别名链，链必须终止于规范 slug。

插件默认拦截常见云 API Key、PEM/SSH 私钥和 Bearer Token。配置中的 `redactPatterns` 扩展检测规则。`redactAllowlist` 对每一个命中的字符串应用豁免表达式，建议用锚点限定完整的安全值。SHA-256 本身允许存储。上例演示自定义规则覆盖技术指纹字段时，怎样仅豁免该字段的匹配值。查询原文工具返回语料原文，放入 `raw/` 的内容应适合当前工作区可见范围。

省略 `relationTypes` 或设为 `[]` 时，页面继续使用普通 Wiki 链接。声明关系类型后，可在 `wiki_stage_entry` 或 `wiki_upsert_page` 中提供以下数据。提供 `relations` 时替换页面整组关系，省略时保留，传空数组可清空。只修订现有页的关系时，用 `wiki_upsert_page` 并传当前 `expected_rev` 与 `entries: []`。晋升时会再次校验白名单，并把目标别名解析为规范 slug。目标须与本页不同，备注最多 160 字并通过脱敏检查。

```yaml
relations:
  - type: depends-on
    target: config-store
    note: Deployments read feature settings from this service.
```

关系保存在 Markdown 和本地 SQLite。沿 `wiki_read` 的入边和出边逐页读取可以走多跳。`wiki_lint` 用 `broken-relation` 报告指向缺失或已归档页面的关系。

## 工具与工作流

| 工具 | 输入要点 |
| --- | --- |
| `wiki_init` | 可选的 `schemaTemplatePath`、`entityTypes`、`tagTaxonomy`、`initGit`，默认 `initGit: false`。 |
| `wiki_orient` | 读取 Schema、索引或主题地图，以及最近 20 条操作记录。提取资料时用 `schema_only: true` 仅读取 Schema。 |
| `wiki_import_artifact` | 在同一 Saturn 用户目录的不同工作区间传递 Markdown。Build 接收 `{id}`，Host 校验接收方、有效期、版本和摘要，再写入 `raw/imports/<sha256>.md`。按摘要去重。仅支持 `saturn.markdown@1`，单份最多 8 MiB。 |
| `wiki_import_raw` | Build 主代理和 Worker 可传导出凭据 `{path, sha256}`。只导入工作区 `.saturn-wiki/raw/ctf/<event>/<file>.md`，可在 Build 插件配置中设置 `workspaceImportDir` 修改来源目录。目标固定在 Wiki 的 `raw/ctf/` 下，同内容可重试，异内容同名拒绝覆盖。导入后以返回的 `source_ref` 调用 `wiki_trace`。 |
| `wiki_prepare_batches` | 按 SHA-256 跳过未变更文件，返回每份原文的 `bytes`、`total_lines` 与 `preview` 轻摘要，可传 `entities_by_path`、`trust_by_path`。用 `force: true` 重新发出上次未完成的批次。 |
| `wiki_upsert_page` | 保留 Phase A 的 CLI 运维入口。建页传 `slug`、`title`、`type`、`entries`，更新另传 `expected_rev`。可选 `tags`、`status`、`confidence`、`trust_tier`、`sources` 和 `links`。 |
| `wiki_stage_entry` | 建议新页传 `slug`、`title`、`type`、`entries`，更新传 `slug`、`entries` 和当前 `base_rev`。支持 `patch_entries: true`（含可选 `remove_entry_ids`）与 `replace_existing: true` 原地修订待审提案。可选 `tags`、`trust_tier`、`confidence`、`sources` 和 `links`。 |
| `wiki_list_staging` | 返回提案事实、原文路径、冲突标记、暂存基础修订号与正式修订号。 |
| `wiki_promote_staging` | 传 `slug`、`expected_base_rev`，可选 `verification_note`。通过原文 SHA-256、修订号与（`requireVerifyTrace: true` 时的）`wiki_trace` 执行记录复查后发布。 |
| `wiki_reject_staging` | 传 `slug` 和 `reason`，清理暂存并写审计日志。 |
| `wiki_resolve_conflict` | 传 `slug`、`expected_rev`、`winning_entry_id`、`superseded_entry_id`、`resolved_on`，可选 `resolution_note` 和带完整溯源的 `resolution_entry`。 |
| `wiki_search` | 传 `query`，可用 `type`、`tags`、`status`、`limit`。用 `scope` 选择 `wiki`、`raw` 或 `all`。未指定时，`include_raw: true` 回退到原文。 |
| `wiki_read` | 按 `slug` 或别名读已发布页，返回 `freshness_warning`、`line_count`、`remaining_lines`、普通入链 `inbound_links`、类型化出边 `outbound_relations` 与入边 `inbound_relations`。 |
| `wiki_trace` | 传 `source_ref`，支持整个原文、单行或连续行，如 `raw/nginx.md#L2-L4`；支持 `numbered: true` 带行号前缀、`max_lines` 分页（大文件自动截断并返回 `next_source_ref`）与越界末行自动截断到 EOF。 |
| `wiki_lint` | 检查索引、入链、原文、待审提案和 Git 状态，按严重级别返回全库计数和默认 25 条问题。支持 `summary_only`、`path_prefix`、`code`、`severity`、`limit`（最多 100）和 `offset`。用 `next_offset` 继续读取，`matched` 为过滤后的总数。传 `page_slug` 可单独检查一篇已发布页面的内容、出链和证据，结果标记为 `scope: "page"`。全库索引、入链和跨页检查仍需在最终验收时省略 `page_slug` 执行。 |
| `wiki_archive` | 传 `slug` 和可选的 `expected_rev`、`reason`，将原页移入归档并标记其他已发布页面的入链。 |
| `wiki_rebuild_index` | 重建 Markdown 目录和 SQLite。恢复中断的文件事务后再重建。 |
| `wiki_commit` | 可选 `message`、`init_repo`。仅提交受控知识文件。工作树无受控变更时返回 `no_changes: true`。 |
| `wiki_dream_status` | 返回双门控状态、计时和活动数、lint 计数、待归档候选页、断链页、孤儿页、冲突页和过期待审提案数。 |
| `wiki_repair_links` | 传 `slug`、`expected_rev`，按需传 `replace_links: [{from, to}]`、`add_links`、`remove_links`、`register_aliases`。替换与新增的目标必须使用已发布的规范 slug。 |
| `wiki_merge_pages` | 传 `source_slug`、`target_slug`、`expected_source_rev`、`expected_target_rev` 和可选的 `reason`。保留事实溯源，重定向入链与旧别名，将来源页归档。 |
| `wiki_dream_checkpoint` | 传 `summary` 和可选的 `actions_taken`，追加审计日志并重置活动基线。 |

1. Build Coordinator 先运行 `wiki_prepare_batches`，给并行 Extractor 分配互斥的 `exclusive_slugs`，再逐个派发 `parallel:false` 批次。Extractor 用 `wiki_stage_entry` 写待审提案，同一 slug 同时保留一个提案。Coordinator 可用 `team_steer_member` 和 `team_stop_member` 调整运行中的任务。Worker 可用 `team_notify_parent` 汇报进度。
2. Coordinator 用 `wiki_list_staging` 获取待审列表，经 `spawn_team` 在 `members[].modeRef` 指定 `wiki-verify@1`。Verifier 对每条事实调用 `wiki_trace`，核对摘录、上下文、适用条件、版本和矛盾，随后晋升或驳回。存在未关闭的冲突时，发布页状态为 `conflict`。裁决关闭败方的有效区间，最后一对冲突关闭后页面恢复 `verified`。
3. 审核完成后运行 `wiki_lint`。`stale-staging` 提示提案已跨过新鲜度窗口或正式页修订已变化。已配置独立 Git 时，`uncommitted-changes` 提示有知识文件待提交。Coordinator 调用 `wiki_commit` 将本轮已审核的改动归入同一个提交。

入库批次接受 `entities_by_path`，例如 `{"raw/nginx.md":["nginx"]}`。共享同一规范实体的文档合并给一个 Worker。无法确定实体归属的文档放在串行队列。来源信任级别设为 `primary`、`secondary` 或 `unverified`，可由 `trust_by_path` 覆盖。目录名为 `primary/` 与 `secondary/` 的文档有对应默认级别，其余使用 `unverified`。

每条事实至少提供以下字段。插件将原文 SHA-256 写入页面的 `sources` 和事实的 `source_sha256`。

```json
{
  "id": "F-01",
  "claim": "Nginx keeps upstream connections open for 60 seconds.",
  "valid_from": "2025-03-01",
  "valid_to": null,
  "source_ref": "raw/nginx.md#L2",
  "as_of": "2025-03-01",
  "evidence_quote": "Nginx keeps upstream connections open for 60 seconds."
}
```

`as_of` 是证据对应的日期，`valid_from` 和 `valid_to` 是事实生效区间。替换时在新条目传 `supersede_entry_id`，新条目的起始日会成为旧事实的排除式结束日。发现矛盾时传 `conflict_with` 指向同页另一条事实。暂存前按合并后的正式页检查白名单、脱敏、溯源和 200 行上限。审核期间原文发生字节变化会返回 `E_PROVENANCE_FAILED`，正式修订变化会返回 `E_REV_CONFLICT`。驳回后可按当前原文和修订重新暂存。

## Dreaming 离线维护

1. 进入 `wiki-dream@1` 后先调用 `wiki_dream_status`。默认距上次维护至少 24 小时且累计至少 5 次活动才运行。活动数为新增变更日志条目和 `raw/` 内新增、修改、删除的文件数之和。首次有活动即可运行。也可明确要求强制维护。
2. 调用 `wiki_lint`，按 error、warning、info 处理。用 `wiki_trace` 对照原文，以 `wiki_upsert_page` 和 `supersede_entry_id` 发布带证据的新事实。用 `wiki_repair_links` 修复断链和连接孤儿页，用 `wiki_merge_pages` 合并确认重复的页。确认过期、零召回且来源失效后，用 `wiki_archive` 记录原因并归档。
3. 重跑 `wiki_lint` 并报告剩余问题。仅用于已过期或归档事实的原文漂移保留为警告，仍支撑当前事实的漂移继续报错。
4. 已有独立 Git 时调用一次 `wiki_commit`，最后调用 `wiki_dream_checkpoint`。摘要、原因和页面内容均经过脱敏检查。修链和合并都校验修订号与 200 行上限。

## 独立 Git 与回滚

在初始化时传 `initGit: true`，或在已初始化的 Wiki 调用 `wiki_commit` 并传 `init_repo: true`。两种方式都在 `wikiRoot` 内建立独立仓库。已有外层 Git 时仍需显式初始化，缺少本地 `.git` 会返回 `E_GIT_NOT_INITIALIZED`。提交可使用现有身份配置，缺失时仅在当次命令中补齐身份。

提交范围包括 `SCHEMA.md`、`index.md`、`aliases.json`、`log*.md`、`_meta/topic-map.md`、`_meta/topics/`、`wiki/`、`_archive/`、`raw/manifest.json` 和 `.gitignore`。暂存提案、原文语料、本地 SQLite、召回计数、Dreaming 状态 `_meta/dream-state.json` 和事务临时文件保留在工作树。下面的示例使用默认路径，共享库请将 `.saturn-wiki` 替换为 `/wiki status` 显示的路径。回滚已发布批次时，先在 Wiki 仓库执行 `git -C .saturn-wiki revert <提交SHA>`，再从工作区调用 `node plugin/index.mjs wiki_rebuild_index`，让查询结果与回滚后的 Markdown 一致。

Dreaming 在提交后写入 checkpoint 审计行，因此该行随下一次 Wiki 提交入库。如果要立即回滚 Dreaming 提交，先暂存本地日志改动，例如 `git -C .saturn-wiki stash push -m "Dream checkpoint audit" -- 'log*.md'`，再执行 revert 与索引重建。原文和 Dreaming 的本地计时状态由工作树保留。

## 存储和索引恢复

- `raw/` 保存原始文档，工具唯一维护的原文目录文件是 `raw/manifest.json`。保留旧版本原文时，建议为它使用稳定路径，以便重读旧事实的证据。
- `staging/` 保存 `proposed` 页面，`wiki/` 保存发布页，`_archive/` 保存归档。默认检索和 Context Provider 使用发布页目录。
- `index.md` 达到 150 条页面记录时拆到 `_meta/topic-map.md` 和按类型分组的子索引。目录各文件与 Context Provider 均最多 150 行。日志保留最新 500 条，更早记录进入对应年份的 `log-YYYY.md`。
- `.wiki-index.sqlite` 使用 FTS5/BM25，并存储入链、出链、类型化关系和召回计数。没有 FTS5 时使用确定性的内存 BM25。工具返回与插件状态会显示 `fts5-bm25` 或 `memory-bm25`。
- 搜索只更新本地派生数据与被 Git 忽略的 `_meta/recalls.md`。该 Markdown 文件可在 SQLite 丢失时恢复召回时间和次数。手工修改 Markdown、合并其他分支或替换 SQLite 后可运行 `wiki_rebuild_index`。

## 验证

```bash
npm ci
npm run typecheck
npm run build
npm test
```

`tests/bundle.test.ts` 按 Mode Bundle v1 规则检查 `[bundle]` 元数据、四个 Mode 的 `instructions_file` / `text_file` 引用、提示词文件大小和版本一致性。兼容用例使用本机已构建的 Saturn `0.1.2-dev.9` 或更新版本验证四种 Mode 的加载、八份角色工具快照、原生 `spawn_team` v3 的跨 Mode 选择、20 个工具的注册和 Skill 加载。宿主低于 `0.1.2-dev.14` 时，测试脚本会把 `prompts/` 中的外置提示词展开后再交给宿主，以便继续校验同一份业务配置。八份快照还会通过真实 `openai-responses` 网关发送给本地 mock fetch，验证工具定义序列化前后一致。默认查找 Windows 的 `F:/Saturn` 或 WSL2 的 `/mnt/f/Saturn`。在 WSL2 可用 `SATURN_ROOT=/mnt/f/Saturn npm test` 显式指定宿主。未找到默认仓库时，只跳过这 5 项兼容用例。安装校验需要 Saturn `0.1.2-dev.14` 或更新版本：`saturn mode check .`。
