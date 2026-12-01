# Saturn Knowledge Wiki · Phase B

这是一个可独立安装的 Saturn Mode 包。`wiki-build@1` 组织 Extractor 暂存带证据的事实，再派 `wiki-verify@1` 审核发布。`wiki-query@1` 检索已发布页面并按需回查原文。目标版本为 Saturn `0.1.2-dev.9` 和 Plugin API v1。

## 安装

在仓库根目录运行 `npm ci` 和 `npm run build`，生成自包含的 `plugin/index.mjs`。插件使用 Node.js 22.13 或更新版本的内置 SQLite。Saturn `0.1.2-dev.9` 宿主使用 Node.js 26。

PowerShell 安装命令如下。目录内有同名文件时会更新该 Mode 包。

```powershell
$mode = Join-Path ($env:SATURN_HOME ?? (Join-Path $HOME '.saturn')) 'modes/knowledge-wiki'; New-Item -ItemType Directory -Force (Join-Path $mode 'plugin') | Out-Null; Copy-Item .\package.json, .\mode.toml, .\templates, .\skills -Destination $mode -Recurse -Force; Copy-Item .\plugin\index.mjs -Destination (Join-Path $mode 'plugin') -Force
```

Bash 安装命令如下。

```bash
mode="${SATURN_HOME:-$HOME/.saturn}/modes/knowledge-wiki"; mkdir -p "$mode/plugin" && cp -R package.json mode.toml templates skills "$mode/" && cp plugin/index.mjs "$mode/plugin/"
```

在目标工作区打开 Saturn，用 `/mode wiki-build@1` 入库，用 `/mode wiki-query@1` 查询，也可进入 `/mode wiki-verify@1` 手动处理待审页。默认知识库路径是工作区下的 `.saturn-wiki`。把原始文档放进该目录的 `raw/`。首次运行时 Build 可以派一个 Worker 初始化，也可以在目标工作区调用已安装的 CLI。

```bash
node "${SATURN_HOME:-$HOME/.saturn}/modes/knowledge-wiki/plugin/index.mjs" wiki_init '{"initGit":true}'
node "${SATURN_HOME:-$HOME/.saturn}/modes/knowledge-wiki/plugin/index.mjs" wiki_archive '{"slug":"retired-proxy","expected_rev":3}'
node "${SATURN_HOME:-$HOME/.saturn}/modes/knowledge-wiki/plugin/index.mjs" wiki_commit '{"message":"Publish reviewed Wiki changes"}'
node "${SATURN_HOME:-$HOME/.saturn}/modes/knowledge-wiki/plugin/index.mjs" wiki_rebuild_index
```

直接调用时，参数依次为工具名、JSON 输入和可选的 JSON 插件配置。相对路径以当前工作区为基准。

## 配置和领域 Schema

可在受信任的 `$SATURN_HOME/config.toml` 内覆盖包的配置。自定义目录时，给三个 Mode 配置相同的 `wikiRoot`。Build 和 Verify 使用相同的脱敏规则。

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
```

初始化可传 `schemaTemplatePath`、`entityTypes` 和 `tagTaxonomy`。也可以从 [默认 SCHEMA.md](templates/default-schema.md) 派生新模板。保留 YAML 头中的白名单和规则字段，用正文描述领域范围、内容准入和标签用法。

```yaml
---
entityTypes: [service, decision]
tagTaxonomy: [deployment, reliability]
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

## 工具与工作流

| 工具 | 输入要点 |
| --- | --- |
| `wiki_init` | 可选的 `schemaTemplatePath`、`entityTypes`、`tagTaxonomy`、`initGit`，默认 `initGit: false`。 |
| `wiki_orient` | 返回 Schema、索引或主题地图，以及最近 20 条操作记录。 |
| `wiki_prepare_batches` | 按 SHA-256 跳过未变更文件，可传 `entities_by_path`、`trust_by_path`。用 `force: true` 重新发出上次未完成的批次。 |
| `wiki_upsert_page` | 保留 Phase A 的 CLI 运维入口。建页传 `slug`、`title`、`type`、`entries`，更新另传 `expected_rev`。可选 `tags`、`status`、`confidence`、`trust_tier`、`sources` 和 `links`。 |
| `wiki_stage_entry` | 建议新页传 `slug`、`title`、`type`、`entries`，更新传 `slug`、`entries` 和当前 `base_rev`。可选 `tags`、`trust_tier`、`confidence`、`sources` 和 `links`。 |
| `wiki_list_staging` | 返回提案事实、原文路径、冲突标记、暂存基础修订号与正式修订号。 |
| `wiki_promote_staging` | 传 `slug`、`expected_base_rev`，可选 `verification_note`。通过原文 SHA-256 和修订号复查后发布。 |
| `wiki_reject_staging` | 传 `slug` 和 `reason`，清理暂存并写审计日志。 |
| `wiki_resolve_conflict` | 传 `slug`、`expected_rev`、`winning_entry_id`、`superseded_entry_id`、`resolved_on`，可选 `resolution_note` 和带完整溯源的 `resolution_entry`。 |
| `wiki_search` | 传 `query`，可用 `type`、`tags`、`status`、`limit`。当已发布页面无匹配时，`include_raw: true` 回退到原文。 |
| `wiki_read` | 按 `slug` 或别名读已发布页，返回 `freshness_warning` 字段。 |
| `wiki_trace` | 传 `source_ref`，支持整个原文、单行或连续行，如 `raw/nginx.md#L2-L4`。 |
| `wiki_lint` | 检查索引、入链、原文、待审提案和 Git 状态，按严重级别返回问题。 |
| `wiki_archive` | 传 `slug` 和可选的 `expected_rev`，将原页移入归档并标记其他已发布页面的入链。 |
| `wiki_rebuild_index` | 重建 Markdown 目录和 SQLite。恢复中断的文件事务后再重建。 |
| `wiki_commit` | 可选 `message`、`init_repo`。仅提交受控知识文件。工作树无受控变更时返回 `no_changes: true`。 |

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

## 独立 Git 与回滚

在初始化时传 `initGit: true`，或在已初始化的 Wiki 调用 `wiki_commit` 并传 `init_repo: true`。两种方式都在 `wikiRoot` 内建立独立仓库。已有外层 Git 时仍需显式初始化，缺少本地 `.git` 会返回 `E_GIT_NOT_INITIALIZED`。提交可使用现有身份配置，缺失时仅在当次命令中补齐身份。

提交范围包括 `SCHEMA.md`、`index.md`、`aliases.json`、`log*.md`、`_meta/topic-map.md`、`_meta/topics/`、`wiki/`、`_archive/`、`raw/manifest.json` 和 `.gitignore`。暂存提案、原文语料、本地 SQLite、召回计数和事务临时文件保留在工作树。回滚已发布批次时，先在 Wiki 仓库执行 `git -C .saturn-wiki revert <提交SHA>`，再从工作区调用 `node plugin/index.mjs wiki_rebuild_index`，让查询结果与回滚后的 Markdown 一致。

## 存储和索引恢复

- `raw/` 保存原始文档，工具唯一维护的原文目录文件是 `raw/manifest.json`。保留旧版本原文时，建议为它使用稳定路径，以便重读旧事实的证据。
- `staging/` 保存 `proposed` 页面，`wiki/` 保存发布页，`_archive/` 保存归档。默认检索和 Context Provider 使用发布页目录。
- `index.md` 达到 150 条页面记录时拆到 `_meta/topic-map.md` 和按类型分组的子索引。目录各文件与 Context Provider 均最多 150 行。日志保留最新 500 条，更早记录进入对应年份的 `log-YYYY.md`。
- `.wiki-index.sqlite` 使用 FTS5/BM25，并存储入链、出链和召回计数。没有 FTS5 时使用确定性的内存 BM25。工具返回与插件状态会显示 `fts5-bm25` 或 `memory-bm25`。
- 搜索只更新本地派生数据与被 Git 忽略的 `_meta/recalls.md`。该 Markdown 文件可在 SQLite 丢失时恢复召回时间和次数。手工修改 Markdown、合并其他分支或替换 SQLite 后可运行 `wiki_rebuild_index`。

## 验证

```bash
npm ci
npm run typecheck
npm run build
npm test
```

兼容用例使用已构建的 Saturn `0.1.2-dev.9` 验证三种 Mode 的 TOML 加载、六份角色工具快照、原生 `spawn_team` v3 的跨 Mode 选择、16 个工具的注册和 Skill 加载。默认查找 Windows 的 `F:/Saturn` 或 WSL2 的 `/mnt/f/Saturn`。在 WSL2 可用 `SATURN_ROOT=/mnt/f/Saturn npm test` 显式指定宿主。未找到默认仓库时，只跳过这 4 项兼容用例。
