<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/knowledge-wiki-bit-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="assets/knowledge-wiki-bit-light.png">
    <img src="assets/knowledge-wiki-bit-light.png" width="128" height="128" alt="">
  </picture>
</p>

# Saturn Knowledge Wiki 0.1.0

把项目文档、会议记录和技术决策整理成一个能直接提问的本地知识库。Saturn 核对原文后再发布页面，回答时能指到具体文件和行号。

> **问**　导出链接为什么只保留七天？
>
> **答**　团队决定限制旧链接的访问时间，所以导出链接会在生成七天后失效。
>
> **出处**　`raw/primary/export.md#L2`

下面用这份笔记跑一遍。已经有 Wiki 了？可以直接[让多个项目共用一个库](#让多个项目共用一个库)。

## 从一份笔记开始

### 1. 安装

在系统终端运行一次。需要 [Saturn](https://github.com/Saturn-Universe/Saturn) 和一个已连接的模型。

```bash
saturn mode install https://github.com/Saturn-Universe/knowledge-wiki
```

### 2. 放入资料

选一个空文件夹试用。在里面新建 `.saturn-wiki/raw/primary/export.md`，把下面两行保存进去。

> [!NOTE]
> 已经配置过共享库？先在 Saturn 里用 `/wiki status` 确认目录。想单独试用这个例子，可以在这个空文件夹里执行 `/wiki use local`，结束后用 `/wiki reset` 恢复默认配置。

```markdown
# 导出链接
2026-04-01 起，为限制旧链接的访问时间，导出链接在生成七天后失效。
```

也可以换成自己的 Markdown 笔记。先用一两份适合发给所选模型的资料试跑，确认效果后再添加更多。

### 3. 建库

在刚才的文件夹里打开终端，运行以下命令。

```bash
saturn --mode wiki-build@1
```

进入 Saturn 后，发送这条消息。

> 使用默认模板初始化知识库，整理刚放入的笔记，核对原文后发布。完成时告诉我发布了哪些页面。

等 Saturn 报告发布结果。打开 `.saturn-wiki/wiki/` 就能看到生成的 Markdown 页面，原始笔记仍在 `raw/` 里。

### 4. 提问

在 Saturn 输入框里单独发送 `/mode wiki-query@1`，切换后再问。

> 导出链接为什么只保留七天？请引用原文，给出文件名和行号。

核对回答能否指到 `raw/primary/export.md#L2`。再问一句「谁批准了这个决定？」。笔记里没写批准人，Saturn 应当说明知识库中未收录。

## 日常使用

| 我想做什么 | 在 Saturn 里输入 | 接着告诉它 |
| --- | --- | --- |
| 整理新增或改过的资料 | `/mode wiki-build@1` | 整理这次更新的笔记，列出与旧结论冲突的地方。 |
| 查一个决定的依据 | `/mode wiki-query@1` | 这个规则从哪天开始生效？给我看原文。 |
| 处理待审核的页面 | `/mode wiki-verify@1` | 检查待审页面，告诉我哪些说法还缺证据。 |
| 清理积累的问题 | `/mode wiki-dream@1` | 先检查重复页和失效链接，只列建议，暂时别改。 |

平时用 **Build** 和 **Query** 就够了。Build 会自动安排独立审核。更新资料时，把新文件放进库里的 `raw/`，保留仍被引用的旧版本，再运行 Build。

## 让多个项目共用一个库

默认情况下，每个项目都使用自己的 `.saturn-wiki/`。要在另一个项目里查到刚才的笔记，只需两步。

1. 在原项目的 Saturn 里输入 `/wiki import research` 并确认。Saturn 会复制当前项目的 `.saturn-wiki/`，把这个项目切换到新库 `research`，保留原库。
2. 在另一个项目的 Saturn 里输入 `/wiki use research` 并确认。切换到 Query，就能问同一个问题。以后两个项目的 Build 都会写入 `research`。

输入 **`/wiki`** 就能从菜单选择或创建库。`/wiki status` 会显示实际目录和页面数量。要给共享库添加资料，打开这个目录下的 `raw/`。

| 你的情况 | 选择 |
| --- | --- |
| 准备从零开始 | `/wiki create research`，首次 Build 时初始化 |
| 已经有一个库，想在原处继续维护 | `/wiki connect research <库的绝对路径>`，保留原来的 Git 历史 |
| 想保留原库，单独维护一个副本 | `/wiki import research`，可在库名后指定源库绝对路径 |
| 想切回项目自己的库 | `/wiki use local`，或用 `/wiki reset` 恢复默认配置 |

接入同一库的项目可以读写同一批资料。切换前请结束这个工作区的所有任务。导入会重建索引，同名库不会被覆盖，原库和副本之间不会自动同步。

<details>
<summary>找不到 /wiki，或切换后看不到笔记？</summary>

- `/wiki` 需要同时支持插件命令的 Saturn 和 Knowledge Wiki。请在本地全屏终端的空闲主会话中使用，也可按 Ctrl+P 搜索「管理知识库」。旧版仍可按上面的 Build 和 Query 步骤使用项目本地库。
- 用 `/wiki status` 对照两边的目录。Windows 和 WSL 默认使用不同的用户目录，库名相同也可能指向不同位置。
- 原文已经放好但没有发布页时，回到 Build 查看审核结果。只复制笔记不会自动建库。

</details>

<details>
<summary>从源码安装、更新或自定义知识库</summary>

在仓库根目录运行 `saturn mode check .` 和 `saturn mode install .`。安装包已包含编译好的插件。更新已有安装时，先确认安装目录里没有要保留的修改，再加 `--force`。

[进阶参考](REFERENCE.md) 包含安装选项、存储路径、自定义模板、Git 回滚、索引恢复和工具参数。

</details>
