# 中文提示词（dsh-prompt-zh-cn）

DeepSeek Harness 中文提示词插件：在运行时把 DSH 内置的**系统提示词 sections**、**运行时上下文**、**自动注入消息**、**工具定义**与**系统提示词生命周期通知**替换为中文，不修改任何 DSH 源码，卸载或停用即恢复英文。
**很多时候在AGENTS.md内写用中文思考也没用，本项目能大幅增加模型思考过程为中文的概率**
> 本项目**借鉴并重构**了 [zjl1989-li/dsh-harness-zh-cn](https://github.com/zjl1989-li/dsh-harness-zh-cn)（MIT）；
> 差异与本项目重写的部分见文末「来源与致谢」。

## 兼容的 DSH 版本

- **DSH 0.2.x**（按 `0.2.2-rc.3` / `0.2.2-rc.5` 的内置提示词编写）与 **DSH 0.3.x**（按 `0.3.0-rc.2` 适配并验证）都能用；其中 `cua_run_code` 在 `0.3.0-rc.3` 下的动态完整描述已实测覆盖（见「覆盖范围与限制」）。
- `package.json` 的 `engines.dsh` 为 `>=0.2.0-0 <0.4.0-0`；0.4 及以后版本尚未验证，会被该范围拒绝，而不是无提示地加载。
- 运行时自动识别两种组装接口：0.2 读取 `assemble()` 的返回值渲染；0.3 在 `assemble()` 内部用 `systemUpdates()` 生成章节更新（详见「工作原理」）。

## 它翻译什么

- **系统提示词 sections**：身份行、部署人格前缀、计划模式策略与状态、团队策略、各内置工具的使用指导、文件引用规范、交付物规范、结构化输出指令、PTC 模式说明等。
- **Computer Use（`computer-use:dsh-cua`）**：DSH 0.3 内置 Computer Use 的完整操作说明（观察、无障碍树、截图、模拟鼠标/键盘、中断级别、按住输入、系统输入审批、Windows 输入限制与等待间隔、PTC 桥接初始化说明），以及 `cua` / `cua_run_code` 工具描述与协议参数字段。`cua_run_code` 在 0.3 由 `PtcToolRegistry` 动态生成整段描述（cua 固定前缀 + 运行时执行说明 + Session 目录尾句 + 可选沙箱提权说明），插件按完整文本译为中文，并保留 `inspect(...values)`、`globalThis`、`eval`、`new Function`、`await import(...)`、`process.cwd()`、`require`、`module`、`let`/`const`/`var` 等标识符原样。
- **union-search 引擎提示（`union-search:engines`）**：`dsh-union-search` 插件的动态引擎说明段（multi/auto 模式、备用链、显式引擎、安全搜索、Bing 市场、内置搜索屏蔽、工具清单等），保留引擎 id、配置值、工具名与 `/union-search-engine` 命令。
- **运行时上下文**：当前工作目录、沙箱文件策略、审批策略、委派限制、Harness 检出目录、Web GUI URL、子代理身份、子代理委派声明等。
- **工具定义**：内置工具的描述（`description`）以及参数 schema 中每一层 `description` / `title`，覆盖原生工具模式与 PTC 模式。
- **自动注入的上下文消息**：`time-context` 的时间快照、`skill-catalog` 的 `<system-reminder>` 框架句与内置技能描述。
- **系统提示词生命周期通知**：0.3 中章节被替换、退役或整段提示词被取代时发出的通知文本（例如 `` `read` 工具不再可用，其指导不再适用。``）。

工具名称、参数名、命令、路径、`[exit code: N]`、`[sandbox: ...]`、`<system-reminder>` 等机器协议标识保持原样，不改变 DSH 的解析与执行行为。

## 安装

### 从 npm 安装

打开 **设置 → 插件 → 添加插件**，输入包名：

```text
dsh-prompt-zh-cn
```

检查后安装并启用；如果提示重启，重启 DSH。

## 配置

安装后可在 profile 的 `cordis.patch.yml` 中按 id 覆盖配置（0.2 与 0.3 相同）：

```yaml
- id: dsh-prompt-zh-cn
  config:
    sections: true    # 翻译系统提示词 sections
    contexts: true    # 翻译运行时上下文
    tools: true       # 翻译工具描述与参数描述
    messages: true    # 翻译 time-context / skill-catalog 注入消息
    diagFile: ""      # 可选：写入首次组装快照与漏译样本的绝对路径
    verbose: false
```

`diagFile` 仅用于排查覆盖率：写入一次组装结果、工具 schema 与未命中的英文文本，不含用户消息。

## 工作原理

- **注册入口预翻译**：包装 `systemPrompt.section()` 与 `systemPrompt.context()`，在定义进入注册表前翻译其 `text`、`replacement`、`retirement`；保留调用方 `this`，`agent.ctx.systemPrompt.section()` 这类 agent/预设作用域注册的行为不变。这样能覆盖 DSH 0.3 中 `complete: true` 的完整人格提示词（内核会在 waterfall 之后把完整段恢复为唯一 section，普通监听器改不动它）。
- **waterfall 内翻译 sections**：监听 `system-prompt/assemble`，在 `next()` 返回后、`assemble()` 生成 `renderedSections` 之前翻译 `sections` 与 `contexts`。DSH 0.3 在 `assemble()` 返回之前就把 `renderedSections` 捕获进 `systemUpdates()` 闭包，返回后再改 `assembly.sections` 已经来不及；把译文放进 waterfall 还能保证 Session 投影比较与提交的都是同一份中文文本，不会每轮被判定为“章节变化”。
- **返回后兜底**：包装 `systemPrompt.assemble()` 与 `refreshContext()`。`refreshContext()` 会按 provider 重新求值 `contexts`（覆盖中文），因此返回后再翻译一次 `contexts`；0.2 的调用方直接在返回的 `assembly` 上渲染，返回后翻译对 sections/contexts/tools 仍全部有效。
- **工具定义**：启动时只读遍历已注册定义（0.2 用 `tools.definitions()`；0.3 已移除 `definitions()`/`resolve()`，改用 `tools.getAll()`），翻译 `description` 与参数 schema；之后新注册/作用域工具由 `assemble()` 返回的 `assembly.tools` 统一翻译（原生执行器与 PTC 工具的共同来源），不包装 `tools` 服务方法。`PtcToolRegistry` 的 `cua_run_code` 原始定义只有只读 `description` getter，启动遍历时安全跳过（不报错，也不计入漏译）；模型实际收到的是 `systemPrompt` 投影出的可写副本，由同一份字典完整翻译。
- **0.3 生命周期通知**：包装 0.3 `assembly.systemUpdates()` 的返回值，只翻译其中**不被 `contentIndex` 引用**的文本块（替换、退役、整段替换通知）；正文块仍由 waterfall 写入的中文决定，保持与 Session 投影一致。
- **注入消息**：包装每个 agent 所属 session 的 `deriveMessages()`：在每次请求构建历史前，把 `time-context` / `skill-catalog` 消息克隆并翻译成中文；不修改会话日志与 `source.entries`。0.3 的 `time-context` 带 `<system-reminder>` 外框时仍按行翻译读数并保留外框。因此当前会话里已有的英文快照/目录也会在模型侧变成中文。
- **文本匹配顺序**：精确匹配 → 空白折叠匹配 → 正则模板（含 `plan:policy`、`timeline:*`、执行主机等动态段落的特殊处理器）；未命中时原样返回，不做猜测性替换。`computer-use:dsh-cua` 使用 `dict/cua.json` 的句段替换表（保留签名、JSON 与代码块；全部译句合并为一个预编译正则单次扫描），`union-search:engines` 使用 `dict/union-search.json` 的固定行与工具清单译文并逐行处理动态引擎列表。已翻译结果按「类型 + 名称」做有界缓存，注册入口、waterfall 与返回后兜底等重复路径直接命中缓存；正则条目在加载时编译一次，`deriveMessages` 的译文按冻结消息对象用 WeakMap 缓存。漏译样本只在配置了 `diagFile` 时收集。
- **卸载恢复**：所有被替换的方法、注册入口与事件监听都登记恢复函数；停用/卸载插件后下一次请求即恢复英文提示词。

## GUI 原始记录与模型侧内容的差异

`time-context` 与 `skill-catalog` 在 GUI 的“上下文注入”里仍可能显示英文，但模型实际收到的是中文。

原因：GUI 读取持久化的会话日志（原始消息不可变），模型请求读取 `session.deriveMessages()` 每次派生的历史。插件只在派生层克隆并翻译这两类消息，不改会话日志、`source.entries` 或用户消息。

系统提示词 sections 本身由 DSH 写入 `system/message`；插件在 assemble/waterfall 阶段翻译后再提交，因此模型请求、会话日志与投影中的章节文本一致（生命周期通知同理）。注意，DSH 0.3 在下一次普通组装时只追加**变化**的章节：在已经提交过英文章节的旧会话里启用本插件后，下一次组装会追加中文更新并附上替换通知，旧英文内容仍留在历史中但已被说明为不再适用。

## 覆盖范围与限制

- 覆盖 DSH `0.2.2-rc.3` 与 `0.3.0-rc.2` 当前 Desktop profile，以及随发行版提供的 `standard`、`ptc`、`minimal`、`cordis`、`chat` 内置预设所用到的系统提示词 section、运行时上下文、工具 schema 与 `time-context` / `skill-catalog` 注入消息。
- `sections.json` 同时保留 0.2 旧文案与 0.3 新文案：0.2 的 40 余条与 0.3 改写的 `ui:deliverable-file-references`、`tool:pty-panel`、`tool:subagent`、`context:subagent:delegation`、`plan:policy` 前缀版、`plan:status`、`timeline:planning/state/maintenance`、`tool-exec-host:current`、子代理身份新增句等。
- 工具词典按 0.3 的工具目录重新生成并保留 0.2 条目：0.2 为 77 个内置工具、191 条参数字段；0.3 目录为 88 个工具、208 条参数字段（新增的 34 条字段译文已补齐）。动态生成的工具描述/参数变体（随配置分支出现的措辞）未逐一穷举，未命中时保持英文并记入诊断。`cua_run_code` 的动态描述单独补录在 `dict/tool-descriptions-extra.json`：覆盖 `0.3.0-rc.3` 默认的 `persistent-in-memory` + scoped REPL（Node API 可用）完整描述，含沙箱提权说明（3576 字符）与无提权说明（3264 字符）两种版本，并保留早期 276 字符短版。若把 `standaloneRunCode.runtime.replScoped` 设为 `false`，或 DSH 改写运行时执行说明，未命中的整段描述会保持英文并记入诊断。
- MCP 服务器自带的外部工具描述、第三方插件自定义的提示词（已显式适配的 `union-search:engines` 除外）、用户自己的 `AGENTS.md`、技能正文（加载后的 `SKILL.md` 内容）与工具输出不翻译。
- 会话日志本身保持原样；插件只在模型请求的历史派生中替换 `time-context` / `skill-catalog` 文本，UI 的原始会话记录仍可能显示英文。对于系统提示词，插件翻译的是提交给 `system/message` 的文本。
- 技能目录只翻译框架句与内置技能描述；用户/第三方技能的描述保持原文。`mcp:*`、应用插件自带的 CLI 路径上下文等外部注入文本保持原文。
- **完整提示词（`complete: true`）限制**：内置 `minimal`（“You are a helpful software engineer assistant.”）与 `chat`（中文人格）预设会在本插件之后按 agent 挂载，因此能被注册入口预翻译。若第三方插件在**本插件加载之前**就注册了 `complete: true` 的英文完整提示词，DSH 0.3 会在 waterfall 后强制恢复该段，此时插件改不到模型实际收到的文本（0.2 因返回后渲染不受此限制）。
- **Computer Use（0.3 内置 CUA）**：Windows 平台的 `dsh-cua` / `dsh-cua-windows` 操作说明已覆盖：系统输入开启/关闭两种模式、按住输入说明、Windows 输入通道限制、等待间隔、无障碍树默认值与 click 最长按住时间、PTC 桥接初始化说明；同时覆盖 `cua` 与 `cua_run_code` 的工具描述、`cua_run_code` 的 `description` 参数描述以及 CUA 协议中带描述的参数字段。macOS 等其它平台的 CUA 平台专属句未逐一验证，未命中的句子保持英文。
- **union-search**：按 `dsh-union-search@0.41.81` 的 `union-search:engines` 段适配（`0.41.82` 的引擎提示文本与之逐字相同，译文继续适用），覆盖 multi / auto / 首选引擎禁用 / 普通回退、显式引擎列表、安全搜索、Bing 市场、blockSystemSearch、百度浏览器提示及工具清单。引擎 id、配置值、工具名与命令保持原样；该第三方插件若在后续版本改写句子，未命中的行保持英文。`search_fetch_tool_manual` 的工具输出不在此插件范围内。
- 其它独立可选包（如 Stagehand 浏览器）自带的整段提示词不在默认覆盖内；它们未安装时不会出现。
- 内部辅助提示（压缩摘要、插件市场描述）不属于系统提示词，不在此插件范围内。
- DSH 升级若改动内置提示词措辞，未命中的段落会保持英文；可通过 `diagFile` 定位后补充字典。0.4 及以上版本未验证，`engines.dsh` 会拒绝加载。

## 来源与致谢

本插件**借鉴并重构**了 [zjl1989-li/dsh-harness-zh-cn](https://github.com/zjl1989-li/dsh-harness-zh-cn)（MIT，Copyright (c) 2026 dsh-harness-zh contributors）。原项目面向旧版 DSH，通过 `system-prompt/assemble` 瀑布、`commands.list` 与客户端 `locale.lookup` 做汉化；本项目针对 DSH `0.2.2-rc.3` 重新实现了运行时接入（`systemPrompt.assemble/refreshContext` + `session.deriveMessages`），并重新整理、扩充了系统提示词与工具定义词典；针对 `0.3.0-rc.2` 增加了 waterfall 翻译、注册入口预翻译与 `systemUpdates` 通知翻译。原项目的词典组织方式与术语（agent→代理、job→任务、session→会话、provider→提供方、fiber→纤程）给了我们重要参考。

本插件不包含原项目的运行时代码或词典副本。如果后续复制其代码或词典，需要同时附上原项目的 MIT 版权与许可声明。

DeepSeek Harness 及其官方中文文档同样以 MIT 许可证发布；本插件的英文原文与工具 schema 取自本机安装的 DSH `0.2.2-rc.5` 与 `0.3.0-rc.2`；`cua_run_code` 的 `0.3.0-rc.3` 完整描述取自运行中的会话请求头。

## 许可证

MIT
