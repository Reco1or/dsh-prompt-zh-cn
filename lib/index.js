/**
 * dsh-prompt-zh-cn — 在运行时把 DeepSeek Harness 内置的
 * 系统提示词（sections）、运行时上下文（contexts）与工具定义（tools）
 * 整体替换为中文。
 *
 * 设计要点：
 *  - 包装 `systemPrompt.assemble()` 与 `systemPrompt.refreshContext()`，
 *    在组装结果返回后做整树替换；这样连 `complete: true` 的人格提示词也能覆盖。
 *  - 工具定义在注册/解析时原地翻译描述与参数 schema，原生执行器、PTC SDK、
 *    以及系统提示词里的工具声明会同时得到中文。
 *  - 所有文本按「精确匹配 → 空白折叠匹配 → 正则模板」三级查找；
 *    命中不了就原样返回，绝不猜测或破坏协议标记。
 *  - 不修改任何 DSH 源码，卸载插件即恢复英文。
 *
 * 设计参考：dsh-harness-zh-cn（MIT，zjl1989-li），详见 README「来源与致谢」。
 *
 * @module dsh-prompt-zh-cn
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Cordis 插件名。 */
export const name = 'dsh-prompt-zh-cn'

/** 依赖的系统提示词注册表与工具注册表。 */
export const inject = ['systemPrompt', 'tools']

const HERE = dirname(fileURLToPath(import.meta.url))
const DICT_DIR = join(HERE, '..', 'dict')

/** 读取一个 JSON 字典；失败时返回空表而不是中断插件加载。 */
function loadJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(join(DICT_DIR, file), 'utf8'))
  } catch (error) {
    console.warn(`[dsh-prompt-zh-cn] 无法读取 ${file}: ${error?.message ?? error}`)
    return fallback
  }
}

const SECTION_ENTRIES = loadJson('sections.json', [])
const MESSAGES = loadJson('messages.json', {})

/** 把任意空白折叠成单个空格，用于容忍源码拼接处的差异。 */
function collapse(text) {
  return text.replace(/\s+/g, ' ').trim()
}

/** 只有首尾/换行/制表符/连续空白等才可能让折叠结果不同于原文（绝大多数文本无需跑正则）。 */
function needsCollapse(text) {
  const last = text.length - 1
  if (last < 0) return false
  if (text.charCodeAt(0) <= 32 || text.charCodeAt(last) <= 32) return true
  return text.indexOf('\n') >= 0 || text.indexOf('\r') >= 0 || text.indexOf('\t') >= 0 || text.indexOf('  ') >= 0
}

/** 构建「英文 → 中文」精确表；同时索引空白折叠后的键。 */
function buildMap(source) {
  const map = new Map()
  for (const [en, zh] of Object.entries(source)) {
    if (typeof en !== 'string' || typeof zh !== 'string' || en.length === 0) continue
    map.set(en, zh)
    if (needsCollapse(en)) {
      const folded = collapse(en)
      if (folded !== en && !map.has(folded)) map.set(folded, zh)
    }
  }
  return map
}

const TOOL_DESC_MAP = buildMap({
  ...loadJson('tool-descriptions.json', {}),
  ...loadJson('tool-descriptions-extra.json', {}),
})
const TOOL_FIELD_MAP = buildMap({
  ...loadJson('tool-fields.json', {}),
  ...loadJson('tool-fields-extra.json', {}),
})
const SKILL_LINE_MAP = buildMap(MESSAGES.skillCatalog?.lines ?? {})
const SKILL_DESCRIPTION_MAP = buildMap(MESSAGES.skillCatalog?.descriptions ?? {})
const TIME_CONTEXT = MESSAGES.timeContext ?? {}

// Computer Use（dsh-cua / dsh-cua-windows）：按句段替换，长句优先，避免短句先命中造成截断。
// 加载后立即编译成「一个正则 + 一个 Map」，不再保留原始 JSON 对象与键数组。
const { CUA_REPLACEMENT_MAP, CUA_PATTERN } = (() => {
  const pairs = Object.entries(loadJson('cua.json', {}).replacements ?? {})
    .filter(([en, zh]) => typeof en === 'string' && en.length > 0 && typeof zh === 'string')
    .sort((a, b) => b[0].length - a[0].length)
  const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return {
    CUA_REPLACEMENT_MAP: new Map(pairs),
    CUA_PATTERN: pairs.length === 0 ? undefined : new RegExp(pairs.map(([en]) => escapeRegExp(en)).join('|'), 'g'),
  }
})()
// union-search 插件：标题/固定句直接查表；带引擎列表、配置值的行由特殊处理器按行生成。
const {
  replacements: UNION_SEARCH_REPLACEMENTS = {},
  toolBits: UNION_SEARCH_TOOL_BITS = {},
} = loadJson('union-search.json', {})

/** 文本里是否含汉字（译文或用户自定义的中文段不再二次翻译）。 */
const HAS_CJK = /[\u3400-\u9fff]/

/** 文本里是否还残留明显的英文句子（用于诊断漏译）。 */
function looksEnglish(text) {
  return !HAS_CJK.test(text) && /[A-Za-z]{3,}/.test(text)
}

/** 展开译文中的 $1..$9 / $0 与 $$，避免 String.replace 的 $ 语义干扰。 */
function expand(template, match) {
  return template.replace(/\$(\$|\d)/g, (whole, token) => {
    if (token === '$') return '$'
    const index = Number(token)
    return match[index] ?? whole
  })
}

/** 在精确表里查找；返回 undefined 表示没有命中。 */
function lookupExact(map, text) {
  const direct = map.get(text)
  if (direct !== undefined) return direct
  // 折叠空白的键只在原文含换行/制表符/首尾或连续空白时才可能命中；
  // 已经规范空白的文本（大多数未命中的中文 schema 文本）直接判定未命中，避免每次跑正则。
  return needsCollapse(text) ? map.get(collapse(text)) : undefined
}

/** 按名称分组的 section/context 条目；正则只编译一次，空白折叠键在加载时算好。 */
const NAMED = new Map()
for (const entry of SECTION_ENTRIES) {
  if (!entry || typeof entry !== 'object') continue
  if (typeof entry.name !== 'string' || typeof entry.zh !== 'string') continue
  const match = entry.match ?? 'exact'
  if (typeof entry.en !== 'string') continue
  entry.match = match
  if (match === 'exact') {
    entry.__foldedEn = needsCollapse(entry.en) ? collapse(entry.en) : entry.en
  } else if (match === 'regex') {
    try {
      entry.__regex = new RegExp(entry.en, entry.flags ?? '')
    } catch (error) {
      console.warn(`[dsh-prompt-zh-cn] 非法正则 ${entry.id}: ${error?.message ?? error}`)
      continue
    }
  } else {
    continue
  }
  const key = `${entry.kind}:${entry.name}`
  const list = NAMED.get(key) ?? []
  list.push(entry)
  NAMED.set(key, list)
}

/** 应用一条命名条目；没有匹配返回 undefined。`state.folded` 在一次查找内复用折叠结果。 */
function applyEntry(entry, text, state) {
  if (entry.match === 'regex') {
    const regex = entry.__regex
    if (regex.global || regex.sticky) regex.lastIndex = 0
    const replaced = text.replace(regex, (...args) => expand(entry.zh, args))
    return replaced === text ? undefined : replaced
  }
  if (text === entry.en) return entry.zh
  if (state.folded === undefined) state.folded = needsCollapse(text) ? collapse(text) : text
  return state.folded === entry.__foldedEn ? entry.zh : undefined
}

/** 只按命名条目里的 exact 规则查找译文（用于需要先拆壳再匹配的动态段落）。 */
function lookupNamedExact(kind, name, text) {
  const list = NAMED.get(`${kind}:${name}`)
  if (list === undefined) return undefined
  let folded
  for (const entry of list) {
    if (entry.match !== 'exact') continue
    if (text === entry.en) return entry.zh
    if (folded === undefined) folded = needsCollapse(text) ? collapse(text) : text
    if (folded === entry.__foldedEn) return entry.zh
  }
  return undefined
}

/** 已翻译结果的有界缓存：key 为 `kind:name`，值为 Map<原文或译文, 译文>。 */
const NAMED_CACHE = new Map()
const NAMED_CACHE_LIMIT = 1024
let namedCacheEntries = 0

function cacheNamedResult(key, text, result) {
  if (namedCacheEntries >= NAMED_CACHE_LIMIT) {
    NAMED_CACHE.clear()
    namedCacheEntries = 0
  }
  let cache = NAMED_CACHE.get(key)
  if (cache === undefined) {
    cache = new Map()
    NAMED_CACHE.set(key, cache)
  }
  cache.set(text, result)
  namedCacheEntries++
  if (result !== text && namedCacheEntries < NAMED_CACHE_LIMIT) {
    // 译文命中自身：注册入口 / waterfall / 返回后兜底重复遇到同一译文时直接返回。
    cache.set(result, result)
    namedCacheEntries++
  }
}

/** 特殊处理器：结构过于动态、无法用单条正则覆盖的段落。 */
const SPECIAL = {
  'context:subagent:identity': translateSubagentIdentity,
  'section:tools:sdk': translateToolsSdk,
  'section:plan:policy': translatePlanPolicy,
  'section:timeline:planning': translateTimelinePlanning,
  'context:timeline:state': translateTimelineState,
  'context:tool-exec-host:current': translateToolExecHostContext,
  'section:computer-use:dsh-cua': translateCuaGuidance,
  'section:union-search:engines': translateUnionSearchEngines,
}

function replaceLines(text, rules) {
  let out = text
  for (const [regex, builder] of rules) {
    out = out.replace(regex, (...args) => builder(args))
  }
  return out
}

const SUBAGENT_IDENTITY_RULES = [
  [/^You are the root agent\. Your name is ("[^"]*")\.$/m, (m) => `你是指挥根代理。你的名称是 ${m[1]}。`],
  [/^You are a subagent delegated by agent ("[^"]*")\.$/m, (m) => `你是由代理 ${m[1]} 委派的子代理。`],
  [/^Your name is ("[^"]*")\.$/m, (m) => `你的名称是 ${m[1]}。`],
  [/^The root agent of your collaboration tree is ("[^"]*")\.$/m, (m) => `你的协作树根代理是 ${m[1]}。`],
  [/^To message other agents, use send_message\(\{ agent: "<agent-name>", message: "\.\.\." \}\)\.$/m,
    () => '要向其他代理发送消息，请使用 send_message({ agent: "<agent-name>", message: "..." })。'],
  [/^Use list_agents\(\{\}\) to find your collaborator agents and their names\.$/m,
    () => '使用 list_agents({}) 查找你的协作代理及其名称。'],
  [/^When you finish, use send_message to send a self-contained result to the agent that delegated you\. Message any agent as soon as a finding changes what it should do next; sending a message does not end your turn\.$/m,
    () => '完成后，使用 send_message 向委派你的代理发送一份自包含的结果。只要某个发现会改变另一个代理接下来的行动，就立即给它发消息；发送消息不会结束你的回合。'],
  [/^Your agent id is ("[^"]*")\. Your subagent tree root is unavailable\. Continue independent work; subagent discovery and messaging require an active root\.$/m,
    (m) => `你的代理 id 是 ${m[1]}。你的子代理树根不可用。继续独立工作；子代理发现和消息传递需要活动的根。`],
]

/** 子代理身份上下文：根代理/子代理名称与两条协作提示。 */
function translateSubagentIdentity(text) {
  return replaceLines(text, SUBAGENT_IDENTITY_RULES)
}

/**
 * DSH 0.3 的 plan:policy 在部署文案外多包了一层固定前缀；
 * 去掉前缀后用旧条目的 exact 译文匹配正文，再拼回中文前缀。0.2 的原文直接命中旧条目。
 */
function translatePlanPolicy(text) {
  const prefix = 'The following instructions apply only while plan mode is active.\n\n'
  if (!text.startsWith(prefix)) return text
  const body = lookupNamedExact('section', 'plan:policy', text.slice(prefix.length))
  if (body === undefined) return text
  return `以下说明仅在计划模式处于活动状态时适用。\n\n${body}`
}

/**
 * DSH 0.3 新增的可选 Timeline 计划段：固定说明 + 可选的输出语言后缀。
 * 正文由 sections.json 的 timeline:planning 条目翻译；这里处理语言后缀的拼接。
 */
function translateTimelinePlanning(text) {
  const marker = '\n\nFor Timeline task-tree content only, '
  const index = text.indexOf(marker)
  const base = index < 0 ? text : text.slice(0, index)
  const zhBase = lookupNamedExact('section', 'timeline:planning', base)
  if (zhBase === undefined) return text
  if (index < 0) return zhBase
  const suffix = text.slice(index + 2)
  const match = /^For Timeline task-tree content only, write titles, descriptions, progress notes, results, and discussion replies in (.+?)\. Follow the user's language instructions for all other work and conversation\.$/.exec(suffix)
  if (match === null) return `${zhBase}\n\n${suffix}`
  return `${zhBase}\n\n仅针对 Timeline 任务树内容，请使用 ${match[1]} 撰写标题、描述、进度记录、结果和讨论回复。其他所有工作和对话遵循用户的语言要求。`
}

const TIMELINE_STATE_RULES = [
  [/^Current Timeline plan \(turn-start state, not a new request\): /m,
    () => '当前 Timeline 计划（回合开始时的状态，不是新的请求）：'],
  [/\nAddress open discussions at a safe checkpoint\. Use timeline_read with annotation set to the ID if you need the full message or context\. Save replies with timeline_reply\. Apply pause or continue to the requested scope before confirming it\.$/m,
    () => '\n请在安全检查点处理未关闭的讨论。如果需要完整消息或上下文，请使用 timeline_read 并将 annotation 设为对应 ID。使用 timeline_reply 保存回复。在确认之前，对请求的范围应用暂停或继续操作。'],
  [/^Timeline storage is unavailable\. Continue ordinary work and report the error; preserve saved plans instead of creating replacements\.$/m,
    () => 'Timeline 存储不可用。继续正常工作并报告错误；保留已保存的计划，不要创建替代计划。'],
  [/^Report assigned work to the delegating agent\.$/m,
    () => '请向委派代理报告分配的工作。'],
  [/^Report assigned work to parent (.+)\.$/m,
    (m) => `请向父代理 ${m[1]} 报告分配的工作。`],
  [/^Timeline delegation: parent (.+?)\. These are references, not assignments\. Use the tree\/task IDs in the latest assignment message; report missing IDs to the parent\.$/m,
    (m) => `Timeline 委派：父代理 ${m[1].replaceAll('; plan owner ', '；计划所有者 ').replaceAll('; current tree ', '；当前任务树 ')}。这些只是引用，不是任务分配。请使用最新任务分配消息中的树/任务 ID；缺失的 ID 请向父代理报告。`],
]

/** DSH 0.3 新增的可选 Timeline 状态上下文：保留 JSON 与工具名，只翻译固定句子。 */
function translateTimelineState(text) {
  return replaceLines(text, TIMELINE_STATE_RULES)
}

const TOOL_EXEC_HOST_RULES = [
  [/^Tool calls run on the local machine, host ("[^"]*")\.$/m,
    (m) => `工具调用在本机运行，主机为 ${m[1]}。`],
  [/^Tool calls run on host ("[^"]*") \((.+?)\) in directory ("(?:\\.|[^"])*"); relative paths resolve against that directory\. The working directory applies to host ("[^"]*")\. Tools that do not support this host fail\.$/m,
    (m) => `工具调用在主机 ${m[1]}（${m[2]}）上运行，目录为 ${m[3]}；相对路径按该目录解析。工作目录设置适用于主机 ${m[4]}。不支持此主机的工具会失败。`],
]

/** DSH 0.3 新增的执行主机上下文（仅 allowHostSwitch 开启时出现）。 */
function translateToolExecHostContext(text) {
  return replaceLines(text, TOOL_EXEC_HOST_RULES)
}

const CUA_DYNAMIC_RULES = [
  [/^- `(show|activate)\(\)` requires (\d+) ms without (keyboard|desktop) input and waits up to (\d+) ms\.$/gm,
    (m) => `- \`${m[1]}()\` 需要连续 ${m[2]} 毫秒没有${m[3] === 'keyboard' ? '键盘' : '桌面'}输入，最多等待 ${m[4]} 毫秒。`],
  [/^- A Windows `typeText\(\)`, `paste\(\)` or `scroll\(\)` call requires (\d+) ms without (keyboard|desktop) input and waits up to (\d+) ms\.$/gm,
    (m) => `- Windows 上的 \`typeText()\`、\`paste()\` 或 \`scroll()\` 调用需要连续 ${m[1]} 毫秒没有${m[2] === 'keyboard' ? '键盘' : '桌面'}输入，最多等待 ${m[3]} 毫秒。`],
  [/^- An action using `useSystemInput: true` requires (\d+) ms without (keyboard|desktop) input and waits up to (\d+) ms\. Explicit releases skip this check\.$/gm,
    (m) => `- 使用 \`useSystemInput: true\` 的操作需要连续 ${m[1]} 毫秒没有${m[2] === 'keyboard' ? '键盘' : '桌面'}输入，最多等待 ${m[3]} 毫秒。显式释放会跳过此检查。`],
  [/^Accessibility tree defaults: maxElements=(\d+), maxDepth=(\d+)\.$/gm,
    (m) => `无障碍树默认值：maxElements=${m[1]}，maxDepth=${m[2]}。`],
  [/^Maximum click holdMs: (\d+) ms\.$/gm,
    (m) => `click 的最长按住时间 holdMs：${m[1]} 毫秒。`],
]

/**
 * DSH 0.3 内置 Computer Use（dsh-cua / dsh-cua-windows）的操作说明。
 * 所有译句合并为一个预编译正则一次扫描（长句优先），方法签名、JSON 与代码块保持原样；
 * 等待间隔、无障碍树默认值等带数字的行再由 CUA_DYNAMIC_RULES 处理。
 */
function translateCuaGuidance(text) {
  if (typeof text !== 'string' || text.length === 0) return text
  const out = CUA_PATTERN === undefined
    ? text
    : text.replace(CUA_PATTERN, match => CUA_REPLACEMENT_MAP.get(match) ?? match)
  return replaceLines(out, CUA_DYNAMIC_RULES)
}

/** union-search 的 `union-search:engines` 段：保留引擎 id、配置值与工具名，只翻译动态行中的说明文字。 */
function translateUnionSearchEngines(text) {
  if (typeof text !== 'string' || text.length === 0) return text
  return text.split('\n').map((line) => {
    const exact = UNION_SEARCH_REPLACEMENTS[line]
    if (exact !== undefined) return exact
    let match
    if ((match = /^Current mode: (.+?)\. Enabled engines: (.+)\.$/.exec(line)) !== null) {
      return `当前模式：${match[1]}。已启用的引擎：${match[2]}。`
    }
    if ((match = /^(\d+) more enabled engine\(s\) need an API key or prerequisite before they can run - ask the user before naming one\.(?: For Baidu results use baidu_browser \(keyless\)\.)?$/.exec(line)) !== null) {
      const baidu = line.includes('For Baidu results use baidu_browser') ? '如需百度结果，请使用 baidu_browser（无需密钥）。' : ''
      return `${match[1]} 个已启用的引擎需要 API 密钥或前置条件才能运行——在指定它们之前请先询问用户。${baidu}`
    }
    if (/^Auto routing chooses among enabled engines by query language\/time filter\.(?: Custom global priority is applied inside route groups and the remaining fallback chain\.)?$/.test(line)) {
      return `自动路由会根据查询语言/时间筛选在已启用的引擎中选择。${line.includes('Custom global priority') ? ' 自定义全局优先级会在路由组内部以及剩余的备用链中生效。' : ''}`
    }
    if ((match = /^The configured preferred engine is disabled; searches start from the enabled fallback chain: (.+)\.$/.exec(line)) !== null) {
      return `配置的首选引擎已禁用；搜索将从已启用的备用链开始：${match[1]}。`
    }
    if ((match = /^If the preferred engine fails, fallback uses: (.+)\.$/.exec(line)) !== null) {
      return `如果首选引擎失败，将使用以下备用链：${match[1]}。`
    }
    if ((match = /^Explicit-selection-only engines \((.+)\) run only when named explicitly - the automatic fallback chain and Auto routing never pick them \(some of them bill per search\)\.$/.exec(line)) !== null) {
      return `仅在显式指定时运行的引擎（${match[1]}）只有被明确点名时才会运行——自动备用链和自动路由永远不会选择它们（其中一些按次计费）。`
    }
    if ((match = /^Safe search: (.+) \(applies only to enabled Bing\/DuckDuckGo engines\)\.$/.exec(line)) !== null) {
      return `安全搜索：${match[1]}（仅适用于已启用的 Bing/DuckDuckGo 引擎）。`
    }
    if ((match = /^Bing market: (.+)\.$/.exec(line)) !== null) {
      return `Bing 市场：${match[1]}。`
    }
    if ((match = /^Tools: (.+)\.$/.exec(line)) !== null) {
      const bits = match[1].split('; ').map(bit => UNION_SEARCH_TOOL_BITS[bit] ?? bit)
      return `工具：${bits.join('；')}。`
    }
    return line
  }).join('\n')
}

/** 系统提示词生命周期通知的固定译文（DSH 0.3 起，替换/退役通知随章节更新单独写入）。 */
const NOTICE_EXACT = {
  'From this point onward, none of the earlier system-prompt sections apply.': '从此刻起，先前的所有系统提示词分区都不再适用。',
  'From this point onward, the following complete system prompt replaces all earlier system-prompt sections.': '从此刻起，以下完整系统提示词将取代先前的所有系统提示词分区。',
  'From this point onward, the following system-prompt sections replace all earlier system-prompt sections.': '从此刻起，以下系统提示词分区将取代先前的所有系统提示词分区。',
  'The goal-management tools are no longer available. Their guidance no longer applies.': '目标管理工具不再可用，其指导不再适用。',
  'The background-job tools are no longer available. Their guidance no longer applies.': '后台任务工具不再可用，其指导不再适用。',
  'The subagent delegation tools are no longer available. Their instructions no longer apply.': '子代理委派工具不再可用，其说明不再适用。',
  'The shared task board is no longer available. Its instructions no longer apply.': '共享任务板不再可用，其说明不再适用。',
  'The harness-development instructions no longer apply.': 'Harness 开发说明不再适用。',
  'The Web-client development instructions no longer apply.': 'Web 客户端开发说明不再适用。',
  'The CUA instructions no longer apply.': 'CUA 说明不再适用。',
  'Plan mode is no longer available. Its instructions no longer apply.': '计划模式不再可用，其说明不再适用。',
  'Plan mode is inactive.': '计划模式未启用。',
}

const NOTICE_RULES = [
  [/^The earlier instructions from (.+?) no longer apply\.$/, (m) => `来自 ${m[1]} 的先前说明不再适用。`],
  [/^The following replaces the earlier instructions from (.+?)\.$/, (m) => `以下内容将取代来自 ${m[1]} 的先前说明。`],
  [/^The (.+) tool is no longer available\. Its guidance no longer applies\.$/, (m) => `\`${m[1]}\` 工具不再可用，其指导不再适用。`],
  [/^The (.+) tool is no longer available\. Its instructions no longer apply\.$/, (m) => `\`${m[1]}\` 工具不再可用，其说明不再适用。`],
  [/^The instructions for (.+?) no longer apply\.$/, (m) => `${m[1]} 的说明不再适用。`],
  [/^The earlier instructions supplied by MCP server (.+?) no longer apply\.$/, (m) => `MCP 服务器 ${m[1]} 提供的先前说明不再适用。`],
]

/** 翻译一条生命周期通知；未命中或已是中文时原样返回。 */
function translateNotice(text) {
  if (typeof text !== 'string' || text.length === 0 || HAS_CJK.test(text)) return text
  const exact = NOTICE_EXACT[text]
  if (exact !== undefined) return exact
  return replaceLines(text, NOTICE_RULES)
}

const TOOLS_SDK_RULES = [
    [/^## Writing code for run_code$/m, () => '## 为 run_code 编写代码'],
    [/^`run_code` takes two required arguments: `code`, the body of an async TypeScript function \(erasable syntax only — no `enum` or namespaces; type annotations are advisory, the code runs type-stripped\), and `description`, a short summary of what the program does\. The declarations below are SDK bindings for this program\. A declaration does not make its name a directly callable tool; only names supplied as separate tool schemas may be called directly\.$/m,
      () => '`run_code` 接受两个必填参数：`code`，一个异步 TypeScript 函数的函数体（仅限可擦除语法——不能使用 `enum` 或命名空间；类型注解只是提示，代码会剥离类型后运行）；以及 `description`，对程序所做事情的简短说明。下面的声明是本程序的 SDK 绑定。声明本身并不会使其名称成为可直接调用的工具；只有作为独立工具 schema 提供的名称才能直接调用。'],
    [/^`run_code` takes two required arguments: `code`, the program to execute, and `description`, a short summary of what the program does\. The declarations below are SDK bindings for this program\. A declaration does not make its name a directly callable tool; only names supplied as separate tool schemas may be called directly\.$/m,
      () => '`run_code` 接受两个必填参数：`code`，要执行的程序；以及 `description`，对程序所做事情的简短说明。下面的声明是本程序的 SDK 绑定。声明本身并不会使其名称成为可直接调用的工具；只有作为独立工具 schema 提供的名称才能直接调用。'],
    [/^Inside the program:$/m, () => '程序内部：'],
    [/^- Call tools as `await tools\.name\(args\)` — quoted access for exotic names: `tools\["my-tool"\]\(args\)`\. Every call resolves to the tool's typed canonical JSON value\. Tool arguments must be lossless JSON\.$/m,
      () => '- 以 `await tools.name(args)` 调用工具；特殊名称用带引号的访问方式：`tools["my-tool"](args)`。每次调用都会解析为该工具带类型的规范 JSON 值。工具参数必须是可无损表示的 JSON。'],
    [/^- A FAILED tool call rejects with `ToolCallError`, whose `toolName` identifies the failed tool and whose `message` is human-readable — `try\/catch` it to handle and continue\.$/m,
      () => '- 失败的工具调用会以 `ToolCallError` 拒绝，其 `toolName` 标识失败的工具，`message` 为可读文本——用 `try/catch` 处理并继续。'],
    [/^- Independent read-only calls MAY overlap under `Promise\.all` \(safe calls run concurrently; mutating calls run alone, in submission order\)\. Sequence dependent work with `await`\.$/m,
      () => '- 相互独立的只读调用可以在 `Promise.all` 下重叠执行（安全调用并发运行；修改型调用按提交顺序单独运行）。有依赖关系的工作用 `await` 串行化。'],
    [/^- Emit results with `return` and\/or `console\.log\(\.\.\.\)`\. Only what you print or return is program output\. A successful tool result containing an image is attached after the run so you can inspect it on the next step; every other intermediate result stays out of the conversation, so extract just what you need\.$/m,
      () => '- 用 `return` 和/或 `console.log(...)` 输出结果。只有你打印或返回的内容才是程序输出。包含图片的成功工具结果会在运行结束后附加，以便你在下一步查看；其他所有中间结果都不会进入对话，因此只提取你需要的内容。'],
    [/^- Only values emitted as program output enter the conversation\. A successful tool result containing an image is attached after the run so you can inspect it on the next step; every other intermediate result stays out of the conversation, so extract just what you need\.$/m,
      () => '- 只有作为程序输出发出的值才会进入对话。包含图片的成功工具结果会在运行结束后附加，以便你在下一步查看；其他所有中间结果都不会进入对话，因此只提取你需要的内容。'],
    [/^Program-only SDK bindings:$/m, () => '仅程序内的 SDK 绑定：'],
  [/^ When no separate `bash` schema is supplied, invoke a declared `bash` binding inside `run_code`:$/m,
    () => ' 当没有单独提供 `bash` schema 时，在 `run_code` 内调用已声明的 `bash` 绑定：'],
]

/** PTC 模式 `tools:sdk`：翻译固定说明文字，保留生成的声明代码。 */
function translateToolsSdk(text) {
  return replaceLines(text, TOOLS_SDK_RULES)
}

/** 把 15m 1s 这类紧凑时长转成中文单位。 */
function translateDurationZh(value) {
  if (value === 'unavailable') return '不可用'
  return value
    .replace(/(\d+)d/g, (_, n) => `${n} 天`)
    .replace(/(\d+)h/g, (_, n) => `${n} 小时`)
    .replace(/(\d+)m/g, (_, n) => `${n} 分`)
    .replace(/(\d+)s/g, (_, n) => `${n} 秒`)
}

/**
 * time-context 的 durable 快照消息：
 * `Time sampled while preparing turn N, step M: ...` 等三行。
 */
function translateTimeContextText(text) {
  if (typeof text !== 'string' || text.length === 0) return text
  return text.split('\n').map((line) => {
    let match
    if ((match = /^Time sampled while preparing turn (\d+), step (\d+): (.+)$/.exec(line))) {
      return expand(TIME_CONTEXT.sampled ?? line, [line, match[1], match[2], match[3]])
    }
    if ((match = /^Browser time zone for this request: mixed (.*)\. Ask the user to clarify otherwise-unqualified dates and times\.$/.exec(line))) {
      return expand(TIME_CONTEXT.browserMixed ?? line, [line, match[1]])
    }
    if (line === 'Browser time zone for this request: unavailable. Ask the user to clarify otherwise-unqualified dates and times.') {
      return TIME_CONTEXT.browserMissing ?? line
    }
    if ((match = /^Browser time zone for this request: (.+)\. Interpret otherwise-unqualified dates and times in this zone\.$/.exec(line))) {
      return expand(TIME_CONTEXT.browserResolved ?? line, [line, match[1]])
    }
    if ((match = /^Elapsed since the preceding model-visible message: (.+)\.$/.exec(line))) {
      return expand(TIME_CONTEXT.elapsedModel ?? line, [line, translateDurationZh(match[1])])
    }
    if ((match = /^Elapsed since the preceding step context: (.+)\.$/.exec(line))) {
      return expand(TIME_CONTEXT.elapsedStep ?? line, [line, translateDurationZh(match[1])])
    }
    return line
  }).join('\n')
}

/**
 * skill-catalog 的 `<system-reminder>` 消息：
 * 翻译框架句与内置技能描述，保留技能名、`<available_skills>` 标签和未知技能原文。
 */
function translateSkillCatalogText(text) {
  if (typeof text !== 'string' || text.length === 0) return text
  return text.split('\n').map((line) => {
    const trimmed = line.trim()
    const lineHit = lookupExact(SKILL_LINE_MAP, trimmed)
    if (lineHit !== undefined) return line.replace(trimmed, lineHit)
    const entry = /^- `([^`]+)`: (.*)$/.exec(trimmed)
    if (entry !== null) {
      const description = lookupExact(SKILL_DESCRIPTION_MAP, entry[2])
      if (description !== undefined) return line.replace(trimmed, `- \`${entry[1]}\`: ${description}`)
    }
    return line
  }).join('\n')
}

/** 每条历史消息的派生译文只计算一次（原始消息冻结不变，WeakMap 不阻止回收）。 */
const derivedMessageCache = new WeakMap()

/** 翻译单条派生消息：只克隆 time-context / skill-catalog 的文本块，其余内容原样复用。 */
function translateDerivedMessage(message) {
  if (message === null || typeof message !== 'object') return message
  const kind = message.source?.kind
  const translator = kind === 'time-context'
    ? translateTimeContextText
    : kind === 'skill-catalog' ? translateSkillCatalogText : undefined
  if (translator === undefined || !Array.isArray(message.content)) return message
  let messageChanged = false
  const content = []
  for (const block of message.content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      const next = translator(block.text)
      if (next !== block.text) {
        content.push({ ...block, text: next })
        messageChanged = true
        continue
      }
    }
    content.push(block)
  }
  return messageChanged ? { ...message, content } : message
}

/**
 * 翻译 deriveMessages() 返回的消息数组：只克隆 time-context / skill-catalog，
 * 其余消息原样复用。返回新数组，不修改会话日志里的冻结消息。
 * 历史消息对象是冻结且复用的，按对象缓存译文后，后续请求只做 WeakMap 读取。
 */
function translateDerivedMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return messages
  let changed = false
  const out = new Array(messages.length)
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]
    let translated = message
    if (message !== null && typeof message === 'object') {
      translated = derivedMessageCache.get(message)
      if (translated === undefined) {
        translated = translateDerivedMessage(message)
        derivedMessageCache.set(message, translated)
      }
    }
    if (translated !== message) changed = true
    out[i] = translated
  }
  return changed ? out : messages
}

/** 包装 session.deriveMessages()，在请求构建前替换模型可见的历史注入消息。 */
function patchSessionMessages(session, restore) {
  if (session === null || typeof session !== 'object' || typeof session.deriveMessages !== 'function') return
  if (patchedSessions.has(session)) return
  patchedSessions.add(session)
  const original = session.deriveMessages
  const wrapped = function (...args) {
    const messages = original.apply(this, args)
    try {
      return translateDerivedMessages(messages)
    } catch (error) {
      console.warn(`[dsh-prompt-zh-cn] 历史消息翻译失败: ${error?.message ?? error}`)
      return messages
    }
  }
  try {
    session.deriveMessages = wrapped
    restore.push(() => {
      if (session.deriveMessages === wrapped) session.deriveMessages = original
      patchedSessions.delete(session)
    })
  } catch (error) {
    patchedSessions.delete(session)
    console.warn(`[dsh-prompt-zh-cn] 无法包装 deriveMessages: ${error?.message ?? error}`)
  }
}

const patchedSessions = new WeakSet()

const misses = new Map()
let missCount = 0
/** 仅在配置了 diagFile 时收集漏译样本；正常使用不为此付出字符串扫描成本。 */
let collectMisses = false

function recordMiss(kind, source, text) {
  if (!collectMisses || !looksEnglish(text)) return
  missCount++
  if (misses.size >= 300) return
  const key = `${kind}|${source}|${collapse(text).slice(0, 120)}`
  if (!misses.has(key)) misses.set(key, { kind, name: source, text })
}

/** 翻译一个 section 或 context。 */
function translateNamed(kind, name, text) {
  if (typeof text !== 'string' || text.length === 0) return text
  const key = `${kind}:${name}`
  const cache = NAMED_CACHE.get(key)
  if (cache !== undefined) {
    const hit = cache.get(text)
    if (hit !== undefined) return hit
  }
  // 注意：不能用“含汉字就跳过”做短路——0.3 的 timeline:planning 等段会带中文语言名
  // （如 “in 简体中文”），整段仍是英文模板，必须先经过命名字典与特殊处理器。
  let result = text
  const list = NAMED.get(key)
  if (list !== undefined) {
    const state = {}
    for (const entry of list) {
      const translated = applyEntry(entry, text, state)
      if (translated !== undefined) {
        result = translated
        break
      }
    }
  }
  if (result === text) {
    const special = SPECIAL[key]
    if (special !== undefined) {
      const translated = special(text)
      if (translated !== text) result = translated
    }
  }
  if (result === text) recordMiss(kind, name, text)
  cacheNamedResult(key, text, result)
  return result
}

/** 递归翻译 schema 里的 description/title。 */
function translateSchemaNode(node, seen) {
  if (node === null || typeof node !== 'object') return
  if (seen.has(node)) return
  seen.add(node)
  if (typeof node.description === 'string' && !HAS_CJK.test(node.description)) {
    const hit = lookupExact(TOOL_FIELD_MAP, node.description)
    if (hit !== undefined) node.description = hit
    else recordMiss('field', '', node.description)
  }
  if (typeof node.title === 'string' && !HAS_CJK.test(node.title)) {
    const hit = lookupExact(TOOL_FIELD_MAP, node.title)
    if (hit !== undefined) node.title = hit
  }
  for (const key in node) {
    const value = node[key]
    // 属性名本身可能就叫 description/title；只有子对象才需要继续递归，字符串注解已被上面处理。
    if (value !== null && typeof value === 'object') translateSchemaNode(value, seen)
  }
}

/**
 * 尝试把译文写回原字段；属性只有 getter（如 PtcToolRegistry 的动态 description）或不可写时返回 false。
 * 这类原始定义只用于启动时遍历，模型侧收到的是 systemPrompt 投影出的可写副本，由返回后的兜底再翻译。
 */
function tryWriteTranslation(target, key, value) {
  const descriptor = Object.getOwnPropertyDescriptor(target, key)
  if (descriptor !== undefined && descriptor.writable !== true && typeof descriptor.set !== 'function') return false
  try {
    target[key] = value
    return target[key] === value
  } catch {
    return false
  }
}

/** 翻译一条工具定义（原地；对只读动态属性安全跳过）。 */
function translateDefinition(definition) {
  if (definition === null || typeof definition !== 'object') return
  if (typeof definition.description === 'string' && !HAS_CJK.test(definition.description)) {
    const original = definition.description
    const hit = lookupExact(TOOL_DESC_MAP, original)
    const name = typeof definition.name === 'string' ? definition.name : ''
    if (hit !== undefined) {
      // PtcToolRegistry 的 description 是每次读取都会重新拼接执行说明的 getter；
      // 原始定义写不进去不影响模型：投影副本（assembly.tools）会再次走到这里并命中同一条译文。
      const descriptor = Object.getOwnPropertyDescriptor(definition, 'description')
      const dynamicOnly = descriptor !== undefined && typeof descriptor.get === 'function' && descriptor.set === undefined
      if (!tryWriteTranslation(definition, 'description', hit) && !dynamicOnly) recordMiss('tool', name, original)
    } else {
      recordMiss('tool', name, original)
    }
  }
  const seen = new Set()
  translateSchemaNode(definition.parameters, seen)
  if (definition.output && typeof definition.output === 'object') {
    translateSchemaNode(definition.output.schema, seen)
  }
}

/**
 * 翻译一次提示词展示内容（PromptPresentation / PromptAssembly 的 sections 与 contexts，原地）。
 * 0.3 在 assemble() 内部用 waterfall 结果生成 systemUpdates，因此这次翻译必须发生在
 * waterfall 监听器中；0.2 则在 assemble() 返回后由 translateAssembly 再兜底。
 */
function translatePresentation(presentation, options = {}) {
  if (presentation === null || typeof presentation !== 'object') return presentation
  try {
    if (options.sections !== false && Array.isArray(presentation.sections)) {
      for (const section of presentation.sections) {
        if (section === null || typeof section !== 'object') continue
        if (section.retire === true) {
          section.text = translateNotice(section.text)
        } else {
          section.text = translateNamed('section', section.name, section.text)
        }
        if (typeof section.replacement === 'string' && section.replacement.length > 0) {
          section.replacement = translateNotice(section.replacement)
        }
      }
    }
  } catch (error) {
    console.warn(`[dsh-prompt-zh-cn] section 翻译失败: ${error?.message ?? error}`)
  }
  try {
    if (options.contexts !== false && Array.isArray(presentation.contexts)) {
      for (const context of presentation.contexts) {
        if (context === null || typeof context !== 'object') continue
        context.text = translateNamed('context', context.name, context.text)
      }
    }
  } catch (error) {
    console.warn(`[dsh-prompt-zh-cn] context 翻译失败: ${error?.message ?? error}`)
  }
  return presentation
}

/** 翻译一次组装结果（原地）。 */
function translateAssembly(assembly, options = {}) {
  if (assembly === null || typeof assembly !== 'object') return assembly
  translatePresentation(assembly, options)
  try {
    if (options.tools !== false && Array.isArray(assembly.tools)) {
      for (const tool of assembly.tools) translateDefinition(tool)
    }
  } catch (error) {
    console.warn(`[dsh-prompt-zh-cn] tool 翻译失败: ${error?.message ?? error}`)
  }
  return assembly
}

/** Cordis 的 traceable 代理每次读取方法都会生成新的包装函数，用标记位判断是否仍是我们的包装。 */
function isOwnWrapper(service, method, wrapped) {
  try {
    const current = service?.[method]
    return current === wrapped
      || (wrapped?.__dshPromptZhCn !== undefined && current?.__dshPromptZhCn === wrapped.__dshPromptZhCn)
  } catch {
    return false
  }
}

/** 包装一个服务方法，返回恢复函数。 */
function wrapMethod(service, method, wrap) {
  const original = service?.[method]
  if (typeof original !== 'function') return () => {}
  let wrapped
  try {
    wrapped = wrap(function (...args) { return original.apply(service, args) })
    wrapped.__dshPromptZhCn = Symbol('dsh-prompt-zh-cn')
    service[method] = wrapped
  } catch (error) {
    console.warn(`[dsh-prompt-zh-cn] 无法包装 ${method}: ${error?.message ?? error}`)
    return () => {}
  }
  return () => {
    try {
      if (isOwnWrapper(service, method, wrapped)) service[method] = original
    } catch { /* 卸载时尽力恢复 */ }
  }
}

/**
 * 包装注册入口（section/context）：在定义进入注册表前翻译其文本与生命周期通知。
 * 保留调用方的 this，使 agent/预设作用域注册仍落到调用方的 scope 层。
 * 0.3 的 complete: true 完整提示词在 waterfall 之后会被恢复，只有从这里才能改写其文本。
 */
function patchRegistrar(service, method, transform) {
  const original = service?.[method]
  if (typeof original !== 'function') return () => {}
  let wrapped
  try {
    wrapped = function (...args) {
      try {
        if (args.length > 0 && args[0] !== null && typeof args[0] === 'object') {
          const next = transform(args[0])
          if (next !== undefined) args[0] = next
        }
      } catch (error) {
        console.warn(`[dsh-prompt-zh-cn] ${method}() 定义翻译失败: ${error?.message ?? error}`)
      }
      return original.apply(this, args)
    }
    wrapped.__dshPromptZhCn = Symbol('dsh-prompt-zh-cn')
    service[method] = wrapped
  } catch (error) {
    console.warn(`[dsh-prompt-zh-cn] 无法包装 ${method}(): ${error?.message ?? error}`)
    return () => {}
  }
  return () => {
    try {
      if (isOwnWrapper(service, method, wrapped)) service[method] = original
    } catch { /* 卸载时尽力恢复 */ }
  }
}

/**
 * 翻译 0.3 的 systemUpdates() 返回的通知文本块（替换、退役、整段替换通知）。
 * contentIndex 指向的章节正文已经是译文（由 waterfall 在 admission 比较前写入），保持不动，
 * 这样 Session 投影比较的仍是同一份中文文本，不会每轮都判定为“章节变化”。
 */
function translateSystemUpdate(update) {
  const message = update?.message
  const sections = message?.source?.sections
  if (message === null || typeof message !== 'object' || !Array.isArray(message.content) || !Array.isArray(sections)) return update
  const contentIndexes = new Set()
  for (const section of sections) {
    if (section !== null && typeof section === 'object' && typeof section.contentIndex === 'number') {
      contentIndexes.add(section.contentIndex)
    }
  }
  let changed = false
  const content = message.content.map((block, index) => {
    if (contentIndexes.has(index)) return block
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      const next = translateNotice(block.text)
      if (next !== block.text) {
        changed = true
        return { ...block, text: next }
      }
    }
    return block
  })
  if (!changed) return update
  return { ...update, message: { ...message, content } }
}

/** 包装 0.3 的 assembly.systemUpdates()，返回前翻译其中的通知文本块。 */
function patchSystemUpdates(assembly, options) {
  if (options.sections === false) return
  if (assembly === null || typeof assembly !== 'object' || typeof assembly.systemUpdates !== 'function') return
  const original = assembly.systemUpdates
  const wrapped = function (...args) {
    const updates = original.apply(this, args)
    if (!Array.isArray(updates)) return updates
    return updates.map(translateSystemUpdate)
  }
  try {
    assembly.systemUpdates = wrapped
  } catch (error) {
    console.warn(`[dsh-prompt-zh-cn] 无法包装 systemUpdates: ${error?.message ?? error}`)
  }
}

/** Cordis 插件入口。 */
export function apply(ctx, config = {}) {
  const options = {
    sections: config.sections !== false,
    contexts: config.contexts !== false,
    tools: config.tools !== false,
    messages: config.messages !== false,
    diagFile: typeof config.diagFile === 'string' ? config.diagFile : undefined,
    verbose: config.verbose === true,
  }
  collectMisses = options.diagFile !== undefined

  const prompt = ctx.systemPrompt
  const tools = ctx.get?.('tools') ?? ctx.tools
  let dumped = false

  /** 可选：把首次组装结果与漏译样本写到诊断文件，便于核对覆盖率。 */
  function maybeDump(assembly) {
    if (options.diagFile === undefined || dumped) return
    dumped = true
    try {
      const payload = {
        generatedAt: new Date().toISOString(),
        sections: assembly?.sections ?? [],
        contexts: assembly?.contexts ?? [],
        tools: assembly?.tools ?? [],
        misses: [...misses.values()],
        missCount,
      }
      writeFileSync(options.diagFile, JSON.stringify(payload, null, 2), 'utf8')
      if (options.verbose) console.info(`[dsh-prompt-zh-cn] 诊断快照已写入 ${options.diagFile}（漏译 ${missCount} 处）`)
    } catch (error) {
      console.warn(`[dsh-prompt-zh-cn] 诊断写入失败: ${error?.message ?? error}`)
    }
  }

  const restore = []

  if (prompt !== undefined) {
    // 注册入口的预翻译：覆盖 complete: true 的完整提示词、之后才注册的 agent/预设作用域段，
    // 以及注册时自带的生命周期通知。保留调用方 this，作用域注册仍归属调用方。
    restore.push(patchRegistrar(prompt, 'section', (definition) => {
      if (options.sections === false) return definition
      const next = { ...definition }
      const name = typeof definition.name === 'string' ? definition.name : ''
      if (typeof definition.text === 'function') {
        const text = definition.text
        next.text = (...args) => translateNamed('section', name, text(...args))
      } else if (typeof definition.text === 'string') {
        next.text = translateNamed('section', name, definition.text)
      }
      if (typeof definition.retirement === 'string') next.retirement = translateNotice(definition.retirement)
      if (typeof definition.replacement === 'string') next.replacement = translateNotice(definition.replacement)
      return next
    }))
    restore.push(patchRegistrar(prompt, 'context', (definition) => {
      if (options.contexts === false) return definition
      const next = { ...definition }
      const name = typeof definition.name === 'string' ? definition.name : ''
      if (typeof definition.text === 'function') {
        const text = definition.text
        next.text = (...args) => translateNamed('context', name, text(...args))
      } else if (typeof definition.text === 'string') {
        next.text = translateNamed('context', name, definition.text)
      }
      return next
    }))

    // DSH 0.2 与 0.3 都有 system-prompt/assemble waterfall；0.3 在 assemble() 内部用其返回值
    // 生成 systemUpdates()，所以章节译文必须在这里写入（返回后再改 assembly.sections 已来不及）。
    if (typeof ctx.on === 'function') {
      try {
        const disposeAssemble = ctx.on('system-prompt/assemble', async function (presentation, _context, next) {
          const result = await next()
          try {
            translatePresentation(result, options)
          } catch (error) {
            console.warn(`[dsh-prompt-zh-cn] 提示词组装翻译失败: ${error?.message ?? error}`)
          }
          return result
        }, { global: true })
        if (typeof disposeAssemble === 'function') restore.push(disposeAssemble)
      } catch (error) {
        console.warn(`[dsh-prompt-zh-cn] 无法监听 system-prompt/assemble: ${error?.message ?? error}`)
      }
    }

    restore.push(wrapMethod(prompt, 'assemble', (original) => async function (...args) {
      const assembly = await original.apply(this, args)
      // 兜底：即使 agent/created 没覆盖到，也在这里补挂该 agent 的 session。
      // 0.3 的 AssembleContext 仍带 agent，同时直接暴露 session，两者都尝试。
      try {
        patchSessionMessages(args[0]?.agent?.session ?? args[0]?.session, restore)
      } catch (error) {
        console.warn(`[dsh-prompt-zh-cn] 补挂 session 失败: ${error?.message ?? error}`)
      }
      translateAssembly(assembly, options)
      patchSystemUpdates(assembly, options)
      maybeDump(assembly)
      return assembly
    }))
    restore.push(wrapMethod(prompt, 'refreshContext', (original) => function (...args) {
      const assembly = original.apply(this, args)
      // refreshContext 只按 provider 重新求值 contexts；sections/tools 沿用已验收的 assembly，无需再扫一遍。
      translatePresentation(assembly, { sections: false, contexts: options.contexts })
      return assembly
    }))
  }

  if (tools !== undefined && options.tools) {
    // 只读遍历一次已注册定义；之后新注册的工具由 assemble 时的 assembly.tools 覆盖。
    // 0.2 用 tools.definitions()；0.3 已移除 definitions()/resolve()，改为 tools.getAll()。
    try {
      const definitions = typeof tools.definitions === 'function'
        ? tools.definitions()
        : typeof tools.getAll === 'function' ? tools.getAll() : []
      for (const definition of definitions ?? []) translateDefinition(definition)
    } catch (error) {
      console.warn(`[dsh-prompt-zh-cn] 遍历已有工具失败: ${error?.message ?? error}`)
    }
  }

  if (options.messages) {
    // 包装每个 agent 所属 session 的 deriveMessages()：模型请求构建前，
    // 历史里的 time-context / skill-catalog 会被替换成中文克隆，不改会话日志。
    const hookAgent = (agent) => {
      patchSessionMessages(agent?.session, restore)
    }
    const agents = ctx.get?.('agents')
    try {
      if (typeof agents?.list === 'function') for (const agent of agents.list()) hookAgent(agent)
      if (typeof ctx.on === 'function') {
        const disposeCreated = ctx.on('agent/created', ({ agent }) => hookAgent(agent), { global: true })
        if (typeof disposeCreated === 'function') restore.push(disposeCreated)
      }
    } catch (error) {
      console.warn(`[dsh-prompt-zh-cn] 无法监听 agent/created: ${error?.message ?? error}`)
    }
  }

  ctx.effect(() => () => {
    for (const undo of restore.reverse()) {
      try { undo() } catch { /* 卸载时尽力恢复 */ }
    }
  }, 'dsh-prompt-zh-cn: restore patched services')

  if (options.verbose) {
    console.info(`[dsh-prompt-zh-cn] 已启用：sections=${options.sections} contexts=${options.contexts} tools=${options.tools}`)
  }
}

/** Cordis 加载器同时接受具名导出与默认导出。 */
export default { name, inject, apply }
