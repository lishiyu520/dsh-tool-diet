# dsh-tool-diet

**查看 DeepSeek Harness（DSH）当前会话里哪些工具最占上下文，并只隐藏你这次任务不需要的工具分组。**

[English](README.md) · 中文

DSH 每次请求都会把工具定义发给模型。MCP 服务器和插件越装越多时，大部分 schema 文本可能和当前任务无关。`dsh-tool-diet` 只做两件小事：

- `/tool-diet-check`：只读体检，按分组显示工具数量、可见/隐藏数量、Token 占用与上下文结构。
- `/tool-diet <模式>`：在当前会话隐藏某个模式里列出的工具分组，或切回其它模式。

它**不会**压缩历史、调用模型、运行本地模型或联网，只是一个本地、出问题就放行的工具表开关。

## 功能

- **工具体检**：按自定义分组、自动 `mcp__<server>__` 命名空间和 `ungrouped` 归组；显示精确 Token（若 DSH 会话投影提供）或带 `~` 标记的估算值；提供上下文估算（系统 + 工具 + 消息）。
- **可配置模式**：在 JSON 文件里定义分组和模式；模式就是一组要隐藏的分组 ID（支持 `*` 通配符）。默认模式 `full` 不隐藏任何东西。
- **按会话切换**：`/tool-diet daily` 只影响当前会话并写入本地状态；`/tool-diet full` 恢复完整工具表。
- **安全设计**：不匹配隐藏分组的工具永远不隐藏；own 工具和 `run_code` 永远不隐藏；子代理会话不处理；内部异常不会弄崩 agent；卸载插件或会话销毁会释放它创建的所有限制。

## 不做什么

- 不摘要、不截断、不折叠、不删除历史；历史压缩交给 DSH 自己。
- 不切模型、不发请求。
- v1 不自动猜任务类型，只支持显式切换模式。按关键词静默切工具很容易误伤任务，所以不做。
- 不能隐藏当前 agent 作用域自己注册的工具（DSH 只允许限制继承来的工具）和 `run_code`；这些工具在体检里仍会显示为可见。
- 带 `~` 的数字是估算值，不是账单级计数。

## 环境与兼容性

- Node.js 20+（仅跑测试需要；DSH 自带运行时）。
- 需要现代作用域工具 API：`ctx.tools.names(scope)`、`visible(scope)`、`getAll(scope)`、`restrict({ deny })`。
  - 已在 DSH **0.3.0-rc.2**（桌面端核心）和 **0.3.0-rc.4** 上验证。
  - 对旧版 `tools.schemas()` / `tools.view()` 保留只读回退。
- 非官方社区插件，与 DeepSeek 官方无关。DSH 内部 API 可能变化；若接口消失，插件会记录警告并保持会话原样。

> **不要叠加多个工具遮罩插件。** 如果另一个插件也对同一会话调用 `tools.restrict()`，两边限制会取交集。工具可见性异常时先停用其中一个。

## 安装

### DeepSeek Harness 桌面端

1. 打开 **Settings → Plugins → Add plugin**。
2. 添加本仓库（如果你的 DSH 版本支持本地源，也可以选本地 checkout 目录）。
3. 如未自动启用，启用 `dsh-tool-diet`。
4. 新开会话或重载后运行 `/tool-diet-check`。

### DSH Web / CLI

在已有的 Web profile 中通过 DSH 插件命令安装（包已发布到 npm 或你使用 DSH 支持的 Git 源时）：

```sh
npx @deepseek-ai/dsh plugin --profile web add <package-or-git-source>
```

> 桌面端请使用官方 Desktop 的 Plugins 页面；独立 CLI 会拒绝 `--profile desktop`。

安装后重启或重载 DSH，让 bundle patch 被识别，然后在会话里运行 `/tool-diet-check`。

## 快速开始

1. 先运行 `/tool-diet-check`。没有配置文件时所有工具都可见，MCP 工具会自动归到 `mcp:<server>`。
2. 新建 `$DSH_HOME/dsh-tool-diet.json`（通常是 `~/.dsh/dsh-tool-diet.json`），可从仓库里的 `config.example.json` 复制。
3. 重启或重载 DSH。
4. 切换并复查：

```text
/tool-diet-check
/tool-diet daily
/tool-diet-check
/tool-diet full
```

`/tool-diet-check` 输出示例：

```text
[Tool Diet] check
Mode: daily (Daily work) — hides: video, game | default: full
Tools: visible 6/11 (hidden 5) | tokens 560 / 2,060 | saved 1,500 (exact)
Groups (sorted by tokens):
  video (Video): 4 tools, visible 1, 870 tok
  game (Game): 2 tools, visible 0, 750 tok
  ungrouped: 4 tools, visible 4, 290 tok
  mcp:search: 1 tools, visible 1, 150 tok
Hidden groups: video, game
Top tools by tokens: mcp__game__shoot 400, mcp__game__preset 350, mcp__video__render 300, clip_trim 250, clip_add 200
Context estimate: system 1,000 + tools 560 + messages 500 = 2,060 tokens (window 128,000)
Without hiding, current session would be about 3,560 tokens.
```

## 命令

| 命令 | 作用 |
| --- | --- |
| `/tool-diet` | 显示当前模式、可用模式和用法。 |
| `/tool-diet <模式>` | 把当前会话切到该模式，写入本地状态并立刻生效。模式 ID 不区分大小写。 |
| `/tool-diet-check` | 输出体检与 Token 统计；不接受参数，不发模型请求。 |

命令都在本地处理，不消耗模型轮次。

## 配置

配置文件路径优先级：

1. 设置了 `$DSH_TOOL_DIET_CONFIG` 时用它。
2. 否则 `$DSH_HOME/dsh-tool-diet.json`。
3. `$DSH_HOME` 默认为 `~/.dsh`。

插件行配置（`apply(ctx, config)` 的第二个参数）会在顶层覆盖文件中的 `defaultMode`、`groups`、`modes`。

```json
{
  "defaultMode": "full",
  "groups": [
    {
      "id": "video",
      "label": "Video tools",
      "match": ["mcp__video__*", "video_*", "clip_*"]
    },
    {
      "id": "game",
      "label": "Game tools",
      "match": ["mcp__game__*", "game_*"]
    }
  ],
  "modes": {
    "full": { "label": "Everything visible", "hide": [] },
    "daily": { "label": "Daily work", "hide": ["video", "game"] },
    "no-mcp": { "label": "Hide automatic MCP groups", "hide": ["mcp:*"] }
  }
}
```

### `defaultMode`

没有会话状态时使用的模式，默认 `"full"`。如果指定的模式不存在，会记录警告并回退到 `"full"`。

### `groups`

- `id`：非空、不含空格的字符串；`ungrouped` 和 `mcp:` 开头为保留 ID。
- `match`：非空字符串数组，按完整工具名做区分大小写的 glob 匹配；只支持 `*` 通配符（`mcp__video__*` 匹配该 MCP 服务器全部工具）。
- `label`：可选显示名。

归组顺序：

1. 按配置顺序测试自定义分组，**第一个匹配的生效**。
2. 否则匹配 `mcp__<server>__<name>` 的工具归入自动分组 `mcp:<server>`。
3. 其余归入 `ungrouped`。

> **注意：** 自定义分组优先于自动 MCP 分组。若 `mcp__video__render` 被自定义的 `video` 分组匹配，它属于 `video` 而不是 `mcp:video`；隐藏 `mcp:*` 不会隐藏它，要隐藏 `video`。工具名、分组 ID 和 glob 区分大小写；模式 ID 切换时不区分大小写。

### `modes`

键是模式 ID（不能含空格），值包含：

- `label`：可选显示名。
- `hide`：匹配**分组 ID**（不是工具名）的 glob 列表：
  - `["video", "mcp:search"]`：隐藏这两个分组。
  - `["mcp:*"]`：隐藏所有未被自定义分组接管的自动 MCP 分组。
  - `["*"]`：隐藏所有已分组工具（仍不会隐藏 `ungrouped`、own 工具和 `run_code`）。
  - `[]`：不隐藏。

`full` 始终存在；配置里没有定义时会自动补上 `full` 且 `hide: []`。

### 校验与重载

- 无效分组、模式或字段会被跳过并记录警告，其余有效部分照常加载；JSON 写坏则回退默认值。
- 配置在插件加载时读取一次；修改文件后需重启或重载 DSH。
- 重载后运行 `/tool-diet` 确认模式列表。

## Token 数字怎么来的

- **精确值**：若 DSH 的 `sessionProjections` 在 `contextHeaders` 中提供每个工具的 Token 数，则直接采用，不加 `~`。
- **估算值**：否则按工具 schema 的 JSON 长度估算（`ceil(length / 3.5)`）。只有工具名时，使用精确值平均值（下限 400），没有精确值时用 400；估算总数带 `~` 和 `(estimated)`。
- 至少发过一次模型请求后会话才有上下文投影；没有时 `/tool-diet-check` 会明确说明。
- 上下文估算 = `systemTokens + 可见工具 Token + messageTokens`；“不隐藏时”用全部已知工具的 Token 代替可见工具 Token。
- 这些数字用于对比分组和找出膨胀项，不是账单，也不保证与模型侧缓存计费完全一致。

## 状态与隐私

- 会话模式状态仅保存在本地 `$DSH_HOME/storages/dsh-tool-diet/state.json`（最多保留最近 500 个会话，原子写，Windows 有回退路径）。
- 不联网、不埋点、不需要 API key、不跑本地模型、无外部依赖。
- 不读取对话正文，不改消息和系统提示词文本；对请求的唯一影响是限制继承工具的可见性，并在最终工具表组装时按已计算的拒绝名单做兜底过滤。
- 卸载插件或销毁 agent 时释放它持有的全部限制。

## 实现说明（给审查者）

1. 加载时读取一次配置并编译 glob。
2. 在会话生命周期事件（`agent/created`、运行中的 `agent/status`、`agent/pre-step`、`systemPrompt` 变量提供器、`system-prompt/assemble` waterfall）里解析会话模式，并从 `tools.names(agent).restrictable` 计算应拒绝的工具名。
3. 只拒绝“可限制且属于隐藏分组”的名字；调用 `agent.ctx.tools.restrict({ deny })` 并保存 disposer。签名不变时跳过，避免重复事件反复限制。
4. 整体限制抛错时逐个工具重试并保留成功的部分；失败只记录警告并在命令回复里提示。
5. `system-prompt/assemble` 只过滤拒绝对话集合里的名字作为第二道防线，绝不过滤 own 工具、未分组工具或 `run_code`。
6. `agent/disposed` 或插件卸载时释放全部限制。子代理会话（`origin === 'subagent'` 或 `delegationDepth > 0`）直接跳过。

## 开发与测试

无第三方依赖：

```sh
npm test
npm run check
```

`npm test` 使用 Node 内置测试运行器，覆盖纯规则测试和 mock DSH 核心集成：默认模式不生效、分组隐藏、own/未分组/`run_code` 保护、精确与估算 Token 输出、组装兜底过滤、子代理跳过、非法模式、限制失败回退、状态持久化、销毁清理、配置校验。此外已在真实 DSH 0.3.0-rc.2（桌面端核心）和 0.3.0-rc.4 的 `ToolsService` + `SystemPrompt` 组合上运行过集成测试。

目录结构：

```text
lib/config.js    默认配置、文件读取、校验
lib/rules.js     glob、分组、拒绝名单计算、Token 汇总
lib/store.js     本地会话状态 sidecar
lib/index.js     DSH 插件接线、事件、命令
test/            node:test 测试
```

## 许可证

MIT，见 [LICENSE](LICENSE)。