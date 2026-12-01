# Saturn Knowledge Wiki · Phase A

这是一个可独立安装的 Saturn Mode 包。用 `wiki-build@1` 把原始文档整理成带证据、日期和修订号的 Markdown 知识页，用 `wiki-query@1` 检索已发布页面并按需回查原文。目标版本为 Saturn `0.1.2-dev.9` 和 Plugin API v1。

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

在目标工作区打开 Saturn，用 `/mode wiki-build@1` 编译语料，用 `/mode wiki-query@1` 查询。默认知识库路径是工作区下的 `.saturn-wiki`。把原始文档放进该目录的 `raw/`，再运行入库。首次运行时 Build 可以派一个 Worker 初始化，也可以在目标工作区直接调用已安装的入口。该入口同样支持归档和索引维护。

```bash
node "${SATURN_HOME:-$HOME/.saturn}/modes/knowledge-wiki/plugin/index.mjs" wiki_init
node "${SATURN_HOME:-$HOME/.saturn}/modes/knowledge-wiki/plugin/index.mjs" wiki_archive '{"slug":"retired-proxy","expected_rev":3}'
node "${SATURN_HOME:-$HOME/.saturn}/modes/knowledge-wiki/plugin/index.mjs" wiki_rebuild_index
```

直接调用时，参数依次为工具名、JSON 输入和可选的 JSON 插件配置。相对路径以当前工作区为基准。

## 配置和领域 Schema

可在受信任的 `$SATURN_HOME/config.toml` 内覆盖包的配置。两个 Mode 要共享同一知识库时，分别给它们配置相同的 `wikiRoot`。

```toml
[modes."wiki-build@1".plugins."knowledge-wiki".config]
wikiRoot = "docs/knowledge"
freshnessWarnDays = 45
redactPatterns = ['\bfixture_id=[a-f0-9]{64}\b']
redactAllowlist = ['^fixture_id=[a-f0-9]{64}$']

[modes."wiki-query@1".plugins."knowledge-wiki".config]
wikiRoot = "docs/knowledge"
freshnessWarnDays = 45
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
| `wiki_init` | 可选的 `schemaTemplatePath`、`entityTypes`、`tagTaxonomy`。 |
| `wiki_orient` | 返回 Schema、索引或主题地图，以及最近 20 条操作记录。 |
| `wiki_prepare_batches` | 按 SHA-256 跳过未变更文件，可传 `entities_by_path`、`trust_by_path`。用 `force: true` 重新发出上次未完成的批次。 |
| `wiki_upsert_page` | 建页传 `slug`、`title`、`type`、`entries`。更新另传 `expected_rev`。可选 `tags`、`status`、`confidence`、`trust_tier`、`sources` 和 `links`。 |
| `wiki_search` | 传 `query`，可用 `type`、`tags`、`status`、`limit`。当已发布页面无匹配时，`include_raw: true` 回退到原文。 |
| `wiki_read` | 按 `slug` 或别名读已发布页，返回 `freshness_warning` 字段。 |
| `wiki_trace` | 传 `source_ref`，支持整个原文、单行或连续行，如 `raw/nginx.md#L2-L4`。 |
| `wiki_lint` | 输出按严重级别排序的 10 类健康检查结果。 |
| `wiki_archive` | 传 `slug` 和可选的 `expected_rev`，将原页移入归档并标记其他已发布页面的入链。 |
| `wiki_rebuild_index` | 重建 Markdown 目录和 SQLite。恢复中断的文件事务后再重建。 |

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

`as_of` 是证据对应的日期，`valid_from` 和 `valid_to` 是事实生效区间。替换时在新条目传 `supersede_entry_id`，新条目的起始日会成为旧事实的排除式结束日。发现矛盾时传 `conflict_with` 指向同页另一条事实，双方保留，页面进入 `conflict`。单页上限为 200 行，超过时可按子主题拆页。门禁错误带有机器可读代码，包括 `E_PROVENANCE_FAILED`、`E_SECRET_DETECTED`、`E_SCHEMA_VIOLATION`、`E_REV_CONFLICT`、`E_PAGE_BLOAT`。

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

兼容用例通过已构建的 Saturn `0.1.2-dev.9` 真实模块验证 TOML、工具准入、registrar 与 Skill 加载。默认查找 Windows 的 `F:/Saturn` 或 WSL2 的 `/mnt/f/Saturn`。可用 `SATURN_ROOT` 指定其他已构建的同版本仓库。未找到默认仓库时，只跳过这 4 项兼容用例。
