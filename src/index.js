/**
 * dsh-ghost-completion — host half (plain JavaScript, no build step).
 *
 * Two read surfaces back the browser ghost text:
 *
 *   GET  /dsh-ghost-completion/api/dicts   -> { ok: true, data } | { ok: false, error }
 *   POST /dsh-ghost-completion/api/predict -> { ok: true, data: { text } } | { ok: false, error }
 *
 * `dicts` serves the parsed assets/builtin-dicts.json of the package directory
 * ({ version, nouns, constraints, commands }), resolved from import.meta.url
 * so the module is location-independent. A missing/unreadable asset answers
 * the SAME ok-shaped body with the three layers empty — the client already
 * degrades to an empty builtin dictionary, so a broken install never breaks
 * the composer.
 *
 * `predict` is the model tier: it forwards a typing prefix to the SAME `llm`
 * service the harness itself uses (ctx.llm.stream — the account provider, no
 * extra key, chunk protocol: block-start / text-delta / usage / finish), and
 * returns ONE short continuation. The llm service is optional here: when the
 * host has not registered it (headless profiles, older hosts) every predict
 * answers { ok: false, error: { code: 'llm-unavailable' } } and the composer
 * keeps working on the dictionary tier alone.
 *
 * Trust fence: the routes are mounted on DSH's own web server, so they are
 * same-origin by construction. A request is served only when the Host header
 * names a loopback authority or the browser marks the request as same-origin
 * (Sec-Fetch-Site) — a cross-site page cannot forge that header, the same
 * posture dsh-ide-git's /dsh-ide-git/api routes take.
 */
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'

export const name = 'dsh-ghost-completion'
export const inject = ['webServer']

const ROUTE_PREFIX = '/dsh-ghost-completion/api'
const PKG_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url))) /* package/ */
const DICTS_PATH = path.join(PKG_DIR, 'assets', 'builtin-dicts.json')
const PACKS_DIR = path.join(PKG_DIR, 'packs')

/* Prediction tuning: ONE FULL SENTENCE per call (the user asked for sentence-
   scale ghosts — single words are what the IME already does), generous idle
   budget, one call in flight. The prefix is truncated to the tail. */
const PREDICT_MAX_PREFIX = 400
const PREDICT_MAX_CHARS = 96
const PREDICT_BODY_LIMIT = 16 * 1024
const PREDICT_MAX_TOKENS = 180
const PREDICT_TIMEOUT_MS = 6_000
const MODEL_CACHE_TTL_MS = 10 * 60_000

function emptyDicts() {
  return { version: 1, nouns: [], constraints: [], commands: [] }
}

/* Small cache: the asset is read at most once per minute, so a hot composer
   never re-reads the file on every keystroke across sessions, and a dictionary
   fix picked up on a reload is honored. */
const DICTS_CACHE_TTL_MS = 60_000
let dictsCache = null
let dictsCacheAt = 0

function loadDicts() {
  const now = Date.now()
  if (dictsCache !== null && now - dictsCacheAt < DICTS_CACHE_TTL_MS) return dictsCache
  let base = null
  try {
    const parsed = JSON.parse(readFileSync(DICTS_PATH, 'utf8'))
    base = parsed !== null && typeof parsed === 'object' ? parsed : emptyDicts()
  } catch (error) {
    console.warn('[dsh-ghost-completion] builtin dictionary not readable (' + DICTS_PATH + '), serving an empty one: '
      + (error instanceof Error ? error.message : String(error)))
    base = emptyDicts()
  }
  dictsCache = mergePacks(base, loadPacks())
  dictsCacheAt = now
  return dictsCache
}

/* ---- 社区词包 (数据飞轮的社区层): package/packs/*.json 自动加载 ----
   Ghost-Pack Schema v1: { schemaVersion, dicts: {nouns, constraints, commands},
   directions?, popularity?: { [text]: { shown, accepted } } } — 与导出格式同构。
   内置词库与内置 directions 优先; 包内条目追加为附加候选, 热度统计以
   popularity 字段下发给浏览器(本地没有该条目统计时才采用)。 */

const PACKS_CACHE_TTL_MS = 60_000
let packsCache = null
let packsCacheAt = 0

function textOf(entry) {
  if (typeof entry === 'string') return entry
  if (entry !== null && typeof entry === 'object' && typeof entry.text === 'string') return entry.text
  return ''
}

function loadPacks() {
  const now = Date.now()
  if (packsCache !== null && now - packsCacheAt < PACKS_CACHE_TTL_MS) return packsCache
  const packs = []
  try {
    const names = readdirSync(PACKS_DIR).filter((name) => name.toLowerCase().endsWith('.json'))
    for (const name of names) {
      try {
        const parsed = JSON.parse(readFileSync(path.join(PACKS_DIR, name), 'utf8'))
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) packs.push({ name, pack: parsed })
      } catch (error) {
        console.warn('[dsh-ghost-completion] community pack unreadable, skipped: ' + name + ' (' + (error instanceof Error ? error.message : String(error)) + ')')
      }
    }
  } catch (error) {
    void error /* packs 目录不存在 = 没有社区包, 正常态 */
  }
  packsCache = packs
  packsCacheAt = now
  return packs
}

function mergePacks(base, packs) {
  if (packs.length === 0) return base
  const merged = {
    version: typeof base.version === 'number' ? base.version : 1,
    nouns: Array.isArray(base.nouns) ? [...base.nouns] : [],
    constraints: Array.isArray(base.constraints) ? [...base.constraints] : [],
    commands: Array.isArray(base.commands) ? [...base.commands] : [],
  }
  if (base.directions !== undefined && base.directions !== null) merged.directions = base.directions
  const seen = new Set([
    ...merged.nouns.map(textOf),
    ...merged.constraints.map(textOf),
    ...merged.commands.map(textOf),
  ].map((text) => text.toLowerCase()))
  const popularity = {}
  for (const { pack } of packs) {
    const dicts = pack !== null && typeof pack === 'object' && pack.dicts !== null && typeof pack.dicts === 'object' ? pack.dicts : null
    if (dicts !== null) {
      for (const layer of ['nouns', 'constraints', 'commands']) {
        const list = dicts[layer]
        if (!Array.isArray(list)) continue
        for (const entry of list) {
          const text = textOf(entry)
          if (text === '' || seen.has(text.toLowerCase())) continue
          seen.add(text.toLowerCase())
          merged[layer].push(typeof entry === 'string' ? text : entry)
        }
      }
    }
    if (merged.directions === undefined && pack.directions !== undefined && pack.directions !== null && typeof pack.directions === 'object') {
      merged.directions = pack.directions
    }
    const pop = pack !== null && typeof pack === 'object' && pack.popularity !== null && typeof pack.popularity === 'object' && !Array.isArray(pack.popularity) ? pack.popularity : null
    if (pop !== null) {
      for (const [text, stat] of Object.entries(pop)) {
        const key = text.toLowerCase()
        const incoming = stat !== null && typeof stat === 'object' ? { shown: Number(stat.shown) || 0, accepted: Number(stat.accepted) || 0 } : { shown: 0, accepted: 0 }
        const current = popularity[key]
        popularity[key] = current === undefined ? incoming : {
          shown: Math.max(current.shown, incoming.shown),
          accepted: Math.max(current.accepted, incoming.accepted),
        }
      }
    }
  }
  if (Object.keys(popularity).length > 0) merged.popularity = popularity
  return merged
}

/* Test seam: pure helpers for tests/pack.test.mjs (no side effects). */
export const _internals = { mergePacks, textOf, questionizeToAction, fallbackPolicyOf, buildAttemptRoutes, parseCandidates, normalizeForCompare }

/* ============================== llm service ============================== */

let hostCtx = null
let llmService = null
let llmWarned = false
let predictInFlight = false

/* ---- 轻量流量监控(内存环, 最多 50 条) ---- */
const METRICS_MAX = 50
const metricEvents = []
let metricSeq = 0

function recordMetric(entry) {
  metricSeq += 1
  metricEvents.push(Object.assign({ seq: metricSeq, at: Date.now() }, entry))
  while (metricEvents.length > METRICS_MAX) metricEvents.shift()
}

function metricsSnapshot() {
  const events = metricEvents.slice()
  let inputTokens = 0
  let outputTokens = 0
  let totalMs = 0
  let okCount = 0
  for (const event of events) {
    inputTokens += Number(event.inputTokens) || 0
    outputTokens += Number(event.outputTokens) || 0
    totalMs += Number(event.ms) || 0
    if (event.ok === true) okCount += 1
  }
  return {
    events,
    totals: {
      count: events.length,
      okCount,
      inputTokens,
      outputTokens,
      avgMs: events.length === 0 ? 0 : Math.round(totalMs / events.length),
    },
  }
}

let predictStartedAt = 0
let inflightController = null

/* 某些适配器的 stream 在 abort 后仍不结束, 会把 in-flight 锁永久占住。
   超过预算 + 5s 还没释放就强制重置, 否则所有后续请求都会拿到 busy。 */
function resetStalePredictLock() {
  if (predictInFlight !== true) return
  if (predictStartedAt > 0 && Date.now() - predictStartedAt < PREDICT_TIMEOUT_MS + 5_000) return
  console.warn('[dsh-ghost-completion] predict lock stale, resetting')
  predictInFlight = false
  predictStartedAt = 0
}
let lastPredictRaw = ''
let lastChunkTypes = {}
let lastPredictError = ''
let lastAttempts = []

/* cordis 的服务必须通过 ctx.inject(['llm'], cb) 声明后才能在 cb 作用域里访问。
   直接读 ctx.llm 永远是 undefined —— 这是模型层曾经整体失效(BUG)的根因。
   注入回调在服务就绪时触发，因此插件先于 llm 加载也能绑定成功。 */
function bindLlm(ctx) {
  try {
    ctx.inject(['llm'], (llmCtx) => {
      let candidate = null
      try { candidate = llmCtx.llm } catch (error) { void error }
      if ((candidate === null || candidate === undefined) && typeof llmCtx.get === 'function') {
        try { candidate = llmCtx.get('llm') } catch (error) { void error }
      }
      if (candidate !== undefined && candidate !== null && typeof candidate.stream === 'function') {
        llmService = candidate
        console.info('[dsh-ghost-completion] harness llm service bound; model prediction enabled')
      }
    })
  } catch (error) {
    console.warn('[dsh-ghost-completion] llm injection unavailable: ' + (error instanceof Error ? error.message : String(error)))
  }
}

function resolveLlm() {
  if (llmService !== null) return llmService
  if (!llmWarned) {
    llmWarned = true
    console.warn('[dsh-ghost-completion] harness llm service not resolvable; model prediction stays off (dictionary tier unaffected)')
  }
  return null
}

/* provider/模型发现: 宿主可能有多个 provider 且其中一些在账户环境下没有任何模型
   (deepseek-official 实测 listModels 为空)。逐个 provider 问模型清单, 跳过空清单,
   优先账户 provider, 其次任何有模型的; 名字带 flash 的优先(快)。 */
let routeCache = null
let routeCacheAt = 0

function modelIdsOf(entries) {
  const list = Array.isArray(entries) ? entries : []
  return list.map((entry) => {
    if (entry === null || entry === undefined) return ''
    if (typeof entry === 'string') return entry
    if (typeof entry.id === 'string') return entry.id
    if (typeof entry.model === 'string') return entry.model
    if (typeof entry.name === 'string') return entry.name
    return ''
  }).filter((id) => id !== '')
}

function providerIdsOf(entries) {
  const list = Array.isArray(entries) ? entries : []
  return list.map((entry) => {
    if (entry === null || entry === undefined) return ''
    if (typeof entry === 'string') return entry
    if (typeof entry.id === 'string') return entry.id
    if (typeof entry.name === 'string') return entry.name
    return ''
  }).filter((id) => id !== '')
}

async function pickRoute(llm, forceRefresh) {
  const now = Date.now()
  if (forceRefresh !== true && routeCache !== null && now - routeCacheAt < MODEL_CACHE_TTL_MS) return routeCache
  let providers = []
  try {
    providers = providerIdsOf(typeof llm.listProviders === 'function' ? await llm.listProviders() : [])
  } catch (error) { void error }
  const preferred = ['opencode-go', 'deepseek-account', 'deepseek-official']
  const ordered = preferred.concat(providers.filter((item) => !preferred.includes(item)))
  const candidates = []
  for (const provider of ordered) {
    let models = []
    try { models = modelIdsOf(await llm.listModels(provider)) } catch (error) { void error }
    if (models.length === 0) continue
    /* 同 provider 内挑一个又快又稳的: 优先已知好用的 flash 系列 */
    /* 实测可用性(2026-11): opencode-go 下 deepseek-v4-flash / glm-5.3-flash / kimi-k3 会返回 Model is unavailable, 故排在后面 */
    const known = ['claude-haiku-5-5', 'qwen3.8-flash', 'deepseek-v4.1-flash', 'glm-5.3-flash', 'deepseek-v4-pro', 'qwen3.8-max', 'mimo-v2.6-flash', 'deepseek-v4-flash', 'deepseek-flash']
    const byKnown = known.find((id) => models.indexOf(id) !== -1) || null
    const flash = models.find((id) => /flash/i.test(id)) || null
    candidates.push({ provider, model: byKnown || flash || models[0] })
  }
  if (candidates.length === 0) return { provider, model: 'deepseek-v4-flash', alternatives: [] }
  const primary = { provider: candidates[0].provider, model: candidates[0].model, alternatives: candidates.slice(1) }
  routeCache = primary
  routeCacheAt = now
  return primary
}

/* 预测请求的 system 提示: 规则放 system, 上下文放 user。
   关键语义(踩过坑): 用户已经打出来的字, 输出会被【直接追加】在它后面 ——
   模型绝不能改写、复述、或换个说法重说一遍草稿, 只能往下写新的内容。 */
const PREDICT_SYSTEM_PROMPT = [
  '你是聊天输入框的「下一句预测」引擎，运行在 DeepSeek Harness（AI 编程与工程协作工具）里。',
  '你要预测的是：用户本人接下来会对助手说的那句话。',
  '',
  '【写成什么】',
  '1. 用用户口吻，写成**下一步要做什么**的动作句：先排查X / 换成Y / 加一个Z来验证 / 先量一下W。',
  '2. 句首必须是动作词（先 / 把 / 用 / 换 / 加 / 跑 / 量 / 打印 / 注释掉）。',
  '   禁止用「是不是」「有没有」「会不会」「为什么」「能不能」开头；需要判断时把判断放到句末。',
  '   纯问句只在必须澄清需求时使用，且三条里最多一条。',
  '3. 不要用助手口吻解释知识、给完整答案或下结论。',
  '4. 你的输出会被【原样追加】在用户已输入内容后面。绝不重复、改写、复述用户已打出来的字——',
  '   即使只改标点、加空格、换同义词，也属于回显，会被丢弃。',
  '5. 第一条候选必须从草稿最后半句的话题【顺势接下去】，读起来像同一段话，而不是另起一句。',
  '6. 优先用「架构式推进」的写法：先定目标与边界，再比较方案，再拆分步，最后给验收；',
  '   一句话点出「下一步该确定什么」，比堆细节更有用。',
  '',
  '【三条候选要覆盖不同方向】',
  '① 定位：缩小范围、分离变量（先注释掉某段、只保留最小复现）。',
  '② 验证：用另一个手段确认假设（换一块板子、换一个程序、量一下波形）。',
  '③ 改法：换实现或加机制（把阻塞改非阻塞、加超时、换中断方式）。',
  '并结合"同类问题的常规做法"给出方向，而不是泛泛而问。',
  '',
  '【两种模式】',
  '- 草稿已是一句完整的话 → 预测它【之后】的下一句动作。',
  '- 草稿是半句 → 续写这半句，让它通顺完整。',
  '',
  '【输出格式】',
  '- 输出 5 行候选（程序只取前三条符合格式的），每行一整句话（15~60 字），按可能性从高到低',
  '- 只写句子本身：不要编号、不要引号、不要解释、不要 markdown、不要"用户："前缀',
  '- 用与用户相同的语言（中文为主）',
  '- 反例（不要这样写）：「是不是卡在 delay 里？」→ 应写成「把 delay 注释掉重新烧录，看串口是否恢复」',
  '- 完全无法预测时只输出一个空行',
  '',
  '示例 A（灯闪烁的中断里加了 delay 导致卡住）：',
  '用户已输入：我在小灯闪烁的定时器中断里加了 delay 函数，现在整机像卡住了',
  '候选：',
  '把中断里的 delay 去掉，改成置标志位在主循环里处理。',
  '用最小程序只点灯，确认灯珠和限流电阻是不是好的。',
  '量一下中断进出的时间间隔，看有没有被 delay 拖住。',
  '',
  '示例 B（需求还很模糊）：',
  '用户已输入：我想给这个插件加个功能',
  '候选：',
  '看现有设置页有哪些位置可以挂，挑改动最小的一个先做。',
  '写个最小验证脚本，确认这个功能需要的接口能拿到。',
  '把需求写成三条验收标准，再决定做不做。',
].join('\n')

/* 判断草稿是否已经是一句完整的话 */
function draftLooksComplete(draft) {
  const text = String(draft || '').trim()
  if (text === '') return false
  return /[。！？!?…]$/.test(text) || text.length >= 12
}

/* user 侧上下文: 真实对话 + 工作方向 + 当前草稿 + 明确的预测模式 */
function draftForHints(prefix) {
  return typeof prefix === 'string' ? prefix.trim() : ''
}

function buildPredictUserPrompt(prefix, context) {
  const ctx = context !== undefined && context !== null && typeof context === 'object' && !Array.isArray(context) ? context : null
  const transcript = ctx !== null && Array.isArray(ctx.transcript)
    ? ctx.transcript
      .filter((item) => item !== null && typeof item === 'object' && typeof item.text === 'string' && item.text.trim() !== '')
      .slice(-8)
    : []
  const lines = []
  if (transcript.length > 0) {
    lines.push('【最近对话】（从旧到新，最后一条是最新进展；已截断）')
    for (const item of transcript) {
      const who = item.kind === 'user' ? '用户' : '助手'
      lines.push(who + '：' + item.text.replace(/\s+/g, ' ').slice(0, 240))
    }
    lines.push('')
  } else if (ctx !== null && Array.isArray(ctx.recent) && ctx.recent.length > 0) {
    lines.push('【用户最近发过的消息】')
    for (const item of ctx.recent.slice(-3)) {
      if (typeof item === 'string' && item.trim() !== '') lines.push('- ' + item.slice(0, 200))
    }
    lines.push('')
  }
  if (ctx !== null) {
    const direction = ctx.direction !== undefined && ctx.direction !== null && typeof ctx.direction === 'object' && !Array.isArray(ctx.direction) ? ctx.direction : null
    if (direction !== null && typeof direction.name === 'string' && direction.name !== '') {
      const stageHint = typeof direction.stageHint === 'string' && direction.stageHint !== '' ? '；可能的下一站：' + direction.stageHint : ''
      lines.push('【工作方向】' + direction.name + stageHint)
      lines.push('')
    }
  }
  /* 词库命中的候选作为正向约束喂给模型: 它知道"用户词库里有什么",
     可以在其基础上续写或直接采用, 于是词库能力被并入预测而不是单独一档。 */
  const hints = ctx !== null && Array.isArray(ctx.hints)
    ? ctx.hints.filter((item) => typeof item === 'string' && item.trim() !== '').slice(0, 4)
    : []
  if (draftForHints(prefix) !== '' && hints.length > 0) {
    lines.push('【词库里的相关候选】（可优先采用或据此改写，不要整句照抄；不要复述用户已输入部分）')
    for (const item of hints) lines.push('- ' + item.slice(0, 80))
    lines.push('')
  }
  const draft = typeof prefix === 'string' ? prefix : ''
  if (draft.trim() === '') {
    lines.push('【用户正在输入】输入框是空的 —— 用户正要开口说第一句话，预测这一整句。')
    return lines.join('\n')
  }
  lines.push('【用户已输入】（你的输出会直接追加在这段文字后面）')
  lines.push('«' + draft + '»')
  lines.push('')
  const complete = draftLooksComplete(draft)
  lines.push(complete
    ? '【模式】用户已经说完一句 —— 预测它之后的下一句全新内容。禁止复述或改写上面这句话。'
    : '【模式】用户还没说完 —— 续写这半句，让它通顺完整。')
  return lines.join('\n')
}

/* 复述检测: 模型最常见的失败是"把草稿换个说法重说一遍"。用户要的是下一句,
   所以候选里只要出现与草稿重合的连续 6 字片段, 就判定为复述并丢弃。 */
function hasCopiedShingle(candidate, draft, size) {
  const clean = (value) => String(value === undefined || value === null ? '' : value).replace(/[\s\p{P}\p{S}]/gu, '')
  const a = clean(candidate)
  const b = clean(draft)
  const n = typeof size === 'number' && size > 2 ? size : 6
  if (a.length < n || b.length < n) return false
  for (let i = 0; i + n <= a.length; i++) {
    if (b.indexOf(a.slice(i, i + n)) !== -1) return true
  }
  return false
}

/* 回合结束后给用户的「下一步」建议(复刻豆包/Qwen 的三选一):
   面向"用户接下来会说什么", 三条分别覆盖 深入 / 验证 / 推进。 */
const SUGGEST_SYSTEM_PROMPT = [
  '你是聊天输入框的「下一步建议」引擎，运行在 DeepSeek Harness（AI 编程与工程协作工具）里。',
  '根据对话，给出用户接下来最可能对助手说出的 3 条话。',
  '',
  '规则（必须遵守）：',
  '- 用用户口吻，写成**下一步要做什么**的动作句（先排查X / 换成Y / 加一个Z验证），不要写成反问句',
  '- 只写句子本身，每条 12~28 字；不要编号、不要引号、不要解释',
  '- 三条覆盖不同方向：① 定位问题 ② 验证假设 ③ 改法/推进',
  '- 结合上面进展与同类问题的常规做法，给出具体可执行的方向，不要空泛',
  '- 不要复述对话里已有的内容',
  '- 用中文',
  '- 完全无法判断时只输出一个空行',
].join('\n')

function buildSuggestUserPrompt(context) {
  const ctx = context !== undefined && context !== null && typeof context === 'object' && !Array.isArray(context) ? context : null
  const transcript = ctx !== null && Array.isArray(ctx.transcript)
    ? ctx.transcript
      .filter((item) => item !== null && typeof item === 'object' && typeof item.text === 'string' && item.text.trim() !== '')
      .slice(-10)
    : []
  const lines = []
  if (transcript.length > 0) {
    lines.push('【最近对话】（从旧到新，最后一条是最新完成的助手回复）')
    for (const item of transcript) {
      const who = item.kind === 'user' ? '用户' : '助手'
      lines.push(who + '：' + item.text.replace(/\s+/g, ' ').slice(0, 400))
    }
  } else {
    lines.push('【最近对话】暂无内容。')
  }
  lines.push('')
  lines.push('请给出用户接下来最可能输入的 3 条短句。')
  return lines.join('\n')
}

/* 候选必须"动作句开头"。模型经常仍写成问句(尤其草稿本身是"先确认一下"),
   这里做机械改写:
     - "是A还是B，把C做一遍"  -> 取逗号后的动作句 "把C做一遍"
     - "是不是卡在delay里"    -> "先确认是不是卡在delay里"
     - 改不出来(既非动作开头也无法拆分) -> 丢弃 */
const QUESTION_LEAD = /^(?:是不是|是否|是|有没有|会不会|能不能|可不可以|为什么|为何|要不要|应不应该|难道|怎么|如何|哪里|哪个)/u
const QUESTION_IN_HEAD = /(到底|有没有|是不是|是否|成没成|行不行|对不对|还是|为什么|怎么|没有)/u
const ACTION_LEAD = /^(?:先|把|用|换|加|跑|量|打印|注释|看|试|测|改|拆|移|删|写|检查|确认|对比|打开|关闭|记录|重跑|重新|挂|烧录|连|断|清|保留|定位|分开|隔离|抓|录|画)/u

function questionizeToAction(text) {
  const value = String(text).replace(/[？?]+$/u, '').trim()
  if (value === '') return ''
  /* 形态一: "疑问从句，动作句" -> 取动作句 */
  const comma = /^(.{2,60}?)[，,；;]\s*(.+)$/u.exec(value)
  if (comma !== null) {
    const head = comma[1]
    const tail = comma[2].trim()
    if (ACTION_LEAD.test(tail) === true && QUESTION_IN_HEAD.test(head) === true) return tail
  }
  /* 形态二: 本身就是动作句 */
  if (ACTION_LEAD.test(value) === true) return value
  /* 形态三: 纯问句 -> 前面加动作词, 保留原问法(不要改写语义) */
  const firstClause = value.split(/[，,]/u)[0]
  if (QUESTION_LEAD.test(value) === true || QUESTION_IN_HEAD.test(firstClause) === true) {
    return '先确认一下' + value
  }
  return value
}

/* 把模型输出的多行候选清洗成字符串数组 */
/* 归一化: 去空白/标点/符号后比较。模型回显草稿时常常改个标点或加个空格,
   直接字符串比较会漏掉 —— 这正是「蓝色重复我已打完的内容」的来源。 */
function normalizeForCompare(value) {
  return String(value === undefined || value === null ? '' : value).replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase()
}

function parseCandidates(raw, prefix) {
  const out = []
  const seen = new Set()
  for (const line of String(raw).split(/\r?\n/)) {
    let text = line.trim()
    if (text === '') continue
    text = text.replace(/^\s*(?:[-*•]|\d+[.)、]|[（(]\d+[)）])\s*/, '')
    text = text.replace(/^(?:候选|Candidate|选项)\s*\d*\s*[:：]\s*/i, '')
    text = text.replace(/^[\s"'`«»]+/, '').replace(/[\s"'`]+$/, '')
    text = text.replace(/^(?:用户|User)\s*[:：]\s*/i, '')
    if (typeof prefix === 'string' && prefix.length >= 2) {
      for (let k = Math.min(prefix.length, text.length); k >= 2; k--) {
        if (text.startsWith(prefix.slice(prefix.length - k))) { text = text.slice(k); break }
      }
    }
    text = text.replace(/\s+$/, '')
    if (text === '') continue
    /* 动作句改写: 句首为疑问词的候选转成动作句, 转不了就丢 */
    text = questionizeToAction(text)
    if (text === '') continue
    /* 防复述 1: 归一化后回显草稿（短草稿尤其容易漏，6 字闸门拦不住） */
    const normDraft = normalizeForCompare(prefix)
    const normCand = normalizeForCompare(text)
    if (normDraft.length >= 2 && normCand.startsWith(normDraft) === true) continue
    if (normDraft.length >= 2 && normCand.length >= 2 && normDraft.startsWith(normCand) === true) continue
    /* 防复述 2: 与草稿有连续 6 字重合 */
    if (hasCopiedShingle(text, prefix, 6)) continue
    const key = text.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(text.slice(0, PREDICT_MAX_CHARS))
    if (out.length >= 5) break
  }
  return out
}

/* 客户端会把当前会话 id 随请求发来(一次性调用带上它更接近宿主原生形态) */
function sessionIdOf(context) {
  if (context === null || context === undefined || typeof context !== 'object') return undefined
  return typeof context.sessionId === 'string' && context.sessionId !== '' ? context.sessionId : undefined
}

/* 单次尝试: 用指定 provider/model 发一次请求, 返回文本与 chunk 统计 */
async function attemptPredict(llm, route, messages, context, controller, systemPrompt) {
  const startedAt = Date.now()
  const counts = {}
  let text = ''
  let usage = null
  let stream = null
  const systemText = typeof systemPrompt === 'string' && systemPrompt !== '' ? systemPrompt : PREDICT_SYSTEM_PROMPT
  try {
    if (typeof llm.prepareCall === 'function') {
      const prepared = await llm.prepareCall(Object.assign({}, route, { maxTokens: PREDICT_MAX_TOKENS }), controller.signal, (controls, model) => {
        /* 像宿主的标题生成一样选该模型最低推理力度: 预测要快, 不要思考过程 */
        let effort
        try {
          if (model !== null && model !== undefined && model.reasoning !== null && model.reasoning !== undefined) {
            const efforts = model.reasoning.efforts
            if (Array.isArray(efforts) && efforts.length > 0 && efforts[0] !== null && typeof efforts[0] === 'object' && typeof efforts[0].id === 'string') effort = efforts[0].id
          }
        } catch (error) { void error }
        return effort === undefined ? controls : Object.assign({}, controls, { reasoningEffort: effort })
      })
      if (prepared !== null && prepared !== undefined && typeof prepared.stream === 'function') {
        stream = prepared.stream(Object.assign({}, prepared.config, {
          messages,
          system: systemText,
          purpose: 'ghost-completion',
          sessionId: sessionIdOrFallback(context),
          signal: controller.signal,
        }))
      }
    }
  } catch (error) {
    lastPredictError = error instanceof Error ? error.message : String(error)
    stream = null
  }
  if (stream === null) {
    stream = llm.stream(Object.assign({}, route, {
      messages,
      system: systemText,
      maxTokens: PREDICT_MAX_TOKENS,
      sessionId: sessionIdOrFallback(context),
      signal: controller.signal,
    }))
  }
  /* 硬预算: 底层流即使不响应 abort 也不会把调用永久挂住 */
  const drain = (async () => {
    for await (const chunk of stream) {
      if (chunk === null || typeof chunk !== 'object') continue
      const type = typeof chunk.type === 'string' ? chunk.type : 'unknown'
      if (type === 'usage' && chunk.usage !== null && typeof chunk.usage === 'object') usage = chunk.usage
      counts[type] = (counts[type] || 0) + 1
      if (type === 'text-delta' && typeof chunk.text === 'string' && chunk.text !== '') {
        text += chunk.text
        if (text.length >= PREDICT_MAX_CHARS * 4) break
      }
    }
  })()
  let timer = null
  const budget = new Promise((resolve) => {
    timer = setTimeout(() => resolve('timeout'), PREDICT_TIMEOUT_MS)
  })
  const outcome = await Promise.race([drain.then(() => 'done'), budget])
  if (timer !== null) { clearTimeout(timer); timer = null }
  if (outcome === 'timeout') {
    try { controller.abort() } catch (error) { void error }
    lastPredictError = 'stream timeout'
  }
  return { text, counts, usage, ms: Date.now() - startedAt }
}

/* 设置页里选定的 provider/model 随请求发来; 先试它, 失败再回落到默认路由 */
/* opencode-go 等 provider 强制要求会话标识(x-opencode-session), 缺了直接 400。
   客户端会带真实 sessionId; 万一没带, 用进程内稳定的兜底 id 而不是空值。 */
const FALLBACK_SESSION_ID = 'ghost-completion-' + randomUUID()

function sessionIdOrFallback(context) {
  const fromContext = sessionIdOf(context)
  return fromContext === undefined ? FALLBACK_SESSION_ID : fromContext
}

function routeFromContext(context) {
  if (context === null || context === undefined || typeof context !== 'object') return null
  const route = context.route
  if (route === null || route === undefined || typeof route !== 'object') return null
  const provider = typeof route.provider === 'string' ? route.provider : ''
  const model = typeof route.model === 'string' ? route.model : ''
  if (provider === '' || model === '') return null
  return { provider, model }
}

/* 坏路由记忆: 某 provider/model 实测返回空(常见 provider 侧 Model is unavailable),
   10 分钟内不再优先尝试, 避免每次都等一次失败再降级。 */
const badRoutes = new Map()

function routeKeyOf(route) {
  return String(route.provider) + '/' + String(route.model)
}

function markBadRoute(route) {
  badRoutes.set(routeKeyOf(route), Date.now())
}

function isBadRoute(route) {
  const at = badRoutes.get(routeKeyOf(route))
  if (at === undefined) return false
  if (Date.now() - at > 10 * 60_000) {
    badRoutes.delete(routeKeyOf(route))
    return false
  }
  return true
}

/* 回退策略(用户可控, 默认最严):
     'none'          只打选定的那一个路由; 失败就算了, 绝不换 provider/模型
     'same-provider' 仅当用户显式开启时: 同 provider 内换模型重试
   跨 provider 回退永远不存在 —— 避免"选了套餐却扣原厂 token"。 */
function fallbackPolicyOf(context) {
  if (context === null || context === undefined || typeof context !== 'object') return 'none'
  return context.fallback === 'same-provider' ? 'same-provider' : 'none'
}

async function buildAttemptRoutes(llm, picked, override, context) {
  const primary = override !== null
    ? { provider: override.provider, model: override.model }
    : { provider: picked.provider, model: picked.model }
  const routes = [primary]
  if (fallbackPolicyOf(context) !== 'same-provider') return routes
  /* 同 provider 内换模型: 取该 provider 的模型清单, 排除已选的那个 */
  try {
    const models = modelIdsOf(await llm.listModels(primary.provider))
    let added = 0
    for (const model of models) {
      if (model === primary.model) continue
      routes.push({ provider: primary.provider, model })
      added += 1
      if (added >= 2) break
    }
  } catch (error) {
    void error
  }
  return routes
}

async function runPredict(prefix, context) {
  resetStalePredictLock()
  /* 新输入优先: 取消在途请求再发新的。单飞锁 + 高延迟会把后续请求全部挡掉,
     导致用户越打字越拿不到结果。 */
  if (predictInFlight && inflightController !== null) {
    try { inflightController.abort() } catch (error) { void error }
  }
  const llm = resolveLlm()
  if (llm === null) return { ok: false, error: { code: 'llm-unavailable', message: 'harness llm service is not available here' } }
  predictInFlight = true
  predictStartedAt = Date.now()
  const controller = new AbortController()
  inflightController = controller
  const timer = setTimeout(() => { try { controller.abort() } catch (error) { void error } }, PREDICT_TIMEOUT_MS)
  try {
    const picked = await pickRoute(llm)
    const override = routeFromContext(context)
    /* 默认只打一个路由; 只有用户显式开启同 provider 回退才会扩展 */
    const routes = await buildAttemptRoutes(llm, picked, override, context)
    const messages = [{ role: 'user', content: [{ type: 'text', text: buildPredictUserPrompt(prefix, context) }] }]
    /* 跳过近期实测不可用的路由(绝不因此绕到别的 provider) */
    const healthyRoutes = routes.filter((route) => !isBadRoute(route))
    const attemptRoutes = healthyRoutes.length > 0 ? healthyRoutes : routes
    const attempts = []
    let text = ''
    let counts = {}
    for (const route of attemptRoutes) {
      if (controller.signal.aborted) break
      let attempt = null
      const attemptStartedAt = Date.now()
      try {
        attempt = await attemptPredict(llm, route, messages, context, controller)
      } catch (error) {
        attempts.push({ provider: route.provider, model: route.model, error: error instanceof Error ? error.message : String(error) })
        recordMetric({
          kind: 'predict',
          provider: route.provider,
          model: route.model,
          ms: Date.now() - attemptStartedAt,
          ok: false,
          inputTokens: 0,
          outputTokens: 0,
          chars: 0,
        })
        continue
      }
      attempts.push({ provider: route.provider, model: route.model, chunks: attempt.counts, textLen: attempt.text.length })
      recordMetric({
        kind: 'predict',
        provider: route.provider,
        model: route.model,
        ms: attempt.ms,
        ok: attempt.text.trim() !== '',
        inputTokens: attempt.usage === null ? 0 : Number(attempt.usage.inputTokens) || 0,
        outputTokens: attempt.usage === null ? 0 : Number(attempt.usage.outputTokens) || 0,
        chars: attempt.text.length,
      })
      counts = attempt.counts
      if (attempt.text.trim() !== '') { text = attempt.text; break }
      markBadRoute(route) /* 空返回: 记下来, 10 分钟内不优先 */
    }
    lastPredictRaw = text
    lastChunkTypes = counts
    lastAttempts = attempts
    const candidates = parseCandidates(text, prefix).slice(0, 3)
    if (candidates.length === 0) return { ok: true, data: { text: '', candidates: [] } }
    return { ok: true, data: { text: candidates[0], candidates } }
  } catch (error) {
    routeCache = null
    lastPredictError = error instanceof Error ? error.message : String(error)
    return { ok: false, error: { code: 'predict-failed', message: lastPredictError } }
  } finally {
    clearTimeout(timer)
    if (inflightController === controller) inflightController = null
    predictInFlight = false
  }
}

/* 诊断用: 用不同的请求形态打同一个模型, 报告每种形态收到的 chunk 序列。
   目的: 一次重启就能确定"哪种调用方式能拿到 text-delta"。 */
async function runProbeOnce(llm, variant, prompt, probeSessionId, routeOverride) {
  const picked = await pickRoute(llm)
  const useOverride = routeOverride !== null && routeOverride !== undefined && typeof routeOverride === 'object'
  const model = useOverride && typeof routeOverride.model === 'string' && routeOverride.model !== '' ? routeOverride.model : picked.model
  const provider = useOverride && typeof routeOverride.provider === 'string' && routeOverride.provider !== '' ? routeOverride.provider : picked.provider
  const controller = new AbortController()
  const timer = setTimeout(() => { try { controller.abort() } catch (error) { void error } }, 20_000)
  try {
    const messages = [{ role: 'user', content: [{ type: 'text', text: prompt }] }]
    let stream = null
    let configKeys = null
    if (variant === 'plain') {
      stream = llm.stream({ provider, model, messages, signal: controller.signal })
    } else if (variant === 'plain-harness-msg') {
      const harnessMessages = [{ id: randomUUID(), role: 'user', content: [{ type: 'text', text: prompt }], source: { kind: 'ghost-completion' } }]
      stream = llm.stream({ provider, model, messages: harnessMessages, signal: controller.signal })
    } else if (variant === 'stream-system') {
      stream = llm.stream({ provider, model, messages, system: '你是一个简洁的助手。', signal: controller.signal })
    } else if (variant === 'stream-max') {
      stream = llm.stream({ provider, model, messages, maxTokens: 200, signal: controller.signal })
    } else {
      const prepared = await llm.prepareCall({ provider, model, maxTokens: 200 }, controller.signal, (controls) => controls)
      configKeys = prepared.config === null || prepared.config === undefined ? null : Object.keys(prepared.config)
      const options = Object.assign({}, prepared.config, { messages, signal: controller.signal })
      if (variant === 'prepare-system') options.system = '你是一个简洁的助手。'
      if (variant === 'prepare-session' || variant === 'prepare-session-real') {
        options.system = '你是一个简洁的助手。'
        options.sessionId = variant === 'prepare-session-real' ? (typeof probeSessionId === 'string' && probeSessionId !== '' ? probeSessionId : 'ghost-probe') : 'ghost-probe'
        options.purpose = 'ghost-completion'
      }
      stream = prepared.stream(options)
    }
    const chunks = []
    let text = ''
    let finishDetail = null
    for await (const chunk of stream) {
      if (chunk === null || typeof chunk !== 'object') { chunks.push('non-object'); continue }
      const type = String(chunk.type || 'unknown')
      if (type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      if (type === 'finish' || type === 'error') {
        finishDetail = JSON.stringify(chunk).slice(0, 600)
        chunks.push(type + ':' + finishDetail)
      } else {
        chunks.push(type)
      }
      if (chunks.length >= 30) break
    }
    return { variant, model, text: text.slice(0, 300), chunkCount: chunks.length, chunks, configKeys, finishDetail }
  } catch (error) {
    return { variant, error: error instanceof Error ? error.message : String(error) }
  } finally {
    clearTimeout(timer)
  }
}

async function runProbe(variant, prompt, sessionId, bodyRoute) {
  const llm = resolveLlm()
  if (llm === null) return { ok: false, error: { code: 'llm-unavailable', message: 'llm service not bound' } }
  const all = ['plain', 'plain-harness-msg', 'stream-system', 'stream-max', 'prepare-system', 'prepare-session', 'prepare-session-real']
  const wanted = variant === 'all' ? all : all.filter((item) => item === variant)
  const results = []
  for (const item of wanted) {
    if (predictInFlight) return { ok: false, error: { code: 'busy', message: 'predict in flight, retry' } }
    results.push(await runProbeOnce(llm, item, prompt, sessionId, routeFromContext({ route: bodyRoute })))
  }
  return { ok: true, data: { model: routeCache === null ? null : routeCache.provider + '/' + routeCache.model, results } }
}

async function runSuggest(context) {
  resetStalePredictLock()
  if (predictInFlight) return { ok: false, error: { code: 'busy', message: 'a prediction is already in flight' } }
  const llm = resolveLlm()
  if (llm === null) return { ok: false, error: { code: 'llm-unavailable', message: 'harness llm service is not available here' } }
  predictInFlight = true
  predictStartedAt = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => { try { controller.abort() } catch (error) { void error } }, PREDICT_TIMEOUT_MS)
  try {
    const picked = await pickRoute(llm)
    const override = routeFromContext(context)
    const routes = await buildAttemptRoutes(llm, picked, override, context)
    const healthy = routes.filter((route) => !isBadRoute(route))
    const attemptRoutes = healthy.length > 0 ? healthy : routes
    const messages = [{ role: 'user', content: [{ type: 'text', text: buildSuggestUserPrompt(context) }] }]
    let text = ''
    for (const route of attemptRoutes) {
      if (controller.signal.aborted) break
      let attempt = null
      const attemptStartedAt = Date.now()
      try {
        attempt = await attemptPredict(llm, route, messages, context, controller, SUGGEST_SYSTEM_PROMPT)
      } catch (error) {
        recordMetric({ kind: 'suggest', provider: route.provider, model: route.model, ms: Date.now() - attemptStartedAt, ok: false, inputTokens: 0, outputTokens: 0, chars: 0 })
        void error
        continue
      }
      if (attempt.text.trim() !== '') { text = attempt.text; break }
      markBadRoute(route)
    }
    const suggestions = parseCandidates(text, '').slice(0, 3)
    lastSuggestRaw = text
    return { ok: true, data: { suggestions } }
  } catch (error) {
    return { ok: false, error: { code: 'suggest-failed', message: error instanceof Error ? error.message : String(error) } }
  } finally {
    clearTimeout(timer)
    predictInFlight = false
  }
}

let lastSuggestRaw = ''

/* ============================== http plumbing ============================== */

function headerOf(req, name) {
  const value = req.headers[name]
  if (Array.isArray(value)) return value[0]
  return value
}

/** Loopback authority, or a same-origin browser request (desktop shell / remote UI). */
function isTrusted(req) {
  const host = headerOf(req, 'host')
  if (host === undefined || host === '') return false
  const hostname = host.replace(/^\[/, '').replace(/\]:\d+$/, '').replace(/:\d+$/, '')
  if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '0.0.0.0') return true
  if (/^127\./.test(hostname)) return true
  const site = headerOf(req, 'sec-fetch-site')
  return site === 'same-origin' || site === 'same-site'
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function handle(req, res) {
  if (!isTrusted(req)) {
    sendJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'forbidden' } })
    return
  }
  const pathname = new URL(req.url === undefined ? '/' : req.url, 'http://dsh.internal').pathname
  try {
    if (req.method === 'GET' && pathname === ROUTE_PREFIX + '/dicts') {
      sendJson(res, 200, { ok: true, data: loadDicts() })
      return
    }
    if (req.method === 'GET' && pathname === ROUTE_PREFIX + '/providers') {
      const llm = resolveLlm()
      if (llm === null) {
        sendJson(res, 200, { ok: false, error: { code: 'llm-unavailable', message: 'llm service not bound' } })
        return
      }
      const out = { providers: [], models: {} }
      try {
        const providers = typeof llm.listProviders === 'function' ? await llm.listProviders() : []
        out.providers = Array.isArray(providers) ? providers.map((item) => (item !== null && typeof item === 'object' ? (item.id || item.name || JSON.stringify(item).slice(0, 80)) : String(item))) : []
      } catch (error) { out.providersError = error instanceof Error ? error.message : String(error) }
      for (const provider of out.providers) {
        try {
          const models = await llm.listModels(provider)
          out.models[provider] = Array.isArray(models)
            ? models.map((item) => (item !== null && typeof item === 'object' ? (item.id || item.model || item.name || JSON.stringify(item).slice(0, 120)) : String(item)))
            : []
        } catch (error) { out.models[provider] = ['ERR: ' + (error instanceof Error ? error.message : String(error))] }
      }
      sendJson(res, 200, { ok: true, data: out })
      return
    }
    if (req.method === 'GET' && pathname === ROUTE_PREFIX + '/metrics') {
      sendJson(res, 200, { ok: true, data: metricsSnapshot() })
      return
    }
    if (req.method === 'GET' && pathname === ROUTE_PREFIX + '/health') {
      const dicts = loadDicts()
      sendJson(res, 200, {
        ok: true,
        data: {
          llmBound: llmService !== null,
          model: routeCache === null ? null : routeCache.provider + '/' + routeCache.model,
          chunkTypes: lastChunkTypes,
          error: lastPredictError,
          attempts: lastAttempts,
          nouns: Array.isArray(dicts.nouns) ? dicts.nouns.length : 0,
          constraints: Array.isArray(dicts.constraints) ? dicts.constraints.length : 0,
          commands: Array.isArray(dicts.commands) ? dicts.commands.length : 0,
          domains: dicts.directions !== undefined && dicts.directions !== null && Array.isArray(dicts.directions.domains) ? dicts.directions.domains.length : 0,
          popularityKeys: dicts.popularity !== undefined && dicts.popularity !== null ? Object.keys(dicts.popularity).length : 0,
        },
      })
      return
    }
    if (req.method === 'POST' && pathname === ROUTE_PREFIX + '/predict') {
      if (llmService === null) {
        sendJson(res, 200, { ok: false, error: { code: 'llm-unavailable', message: 'harness llm service is not available here' } })
        return
      }
      const raw = await readBody(req, PREDICT_BODY_LIMIT)
      let body = null
      try { body = JSON.parse(raw) } catch (error) { void error }
      /* 前缀可以为空: 空输入框也要能预测「接下来会打的第一句话」 */
      const prefix = body !== null && typeof body === 'object' && typeof body.prefix === 'string' ? body.prefix : ''
      if (prefix.length > 4000) {
        sendJson(res, 200, { ok: false, error: { code: 'prefix-too-long', message: 'prefix too long' } })
        return
      }
      const context = body !== null && typeof body === 'object' && body.context !== undefined && body.context !== null && typeof body.context === 'object' && !Array.isArray(body.context) ? body.context : null
      const result = await runPredict(prefix.slice(-PREDICT_MAX_PREFIX), context)
      if (body !== null && typeof body === 'object' && body.debug === true && result !== null && typeof result === 'object') {
        result.debug = {
          raw: String(lastPredictRaw || '').slice(0, 1200),
          transcriptCount: context !== null && Array.isArray(context.transcript) ? context.transcript.length : 0,
          transcriptChars: context !== null && Array.isArray(context.transcript)
            ? context.transcript.reduce((sum, item) => sum + (item !== null && typeof item === 'object' && typeof item.text === 'string' ? item.text.length : 0), 0)
            : 0,
          model: routeCache === null ? null : routeCache.provider + '/' + routeCache.model,
          chunkTypes: lastChunkTypes,
          error: lastPredictError,
          attempts: lastAttempts,
        }
      }
      sendJson(res, 200, result)
      return
    }
    if (req.method === 'POST' && pathname === ROUTE_PREFIX + '/suggest') {
      const raw = await readBody(req, PREDICT_BODY_LIMIT)
      let body = null
      try { body = JSON.parse(raw) } catch (error) { void error }
      const context = body !== null && typeof body === 'object' && body.context !== undefined && body.context !== null && typeof body.context === 'object' && !Array.isArray(body.context) ? body.context : null
      const result = await runSuggest(context)
      sendJson(res, 200, result)
      return
    }
    if (req.method === 'POST' && pathname === ROUTE_PREFIX + '/probe') {
      const raw = await readBody(req, PREDICT_BODY_LIMIT)
      let body = null
      try { body = JSON.parse(raw) } catch (error) { void error }
      const prompt = body !== null && typeof body === 'object' && typeof body.prompt === 'string' && body.prompt !== '' ? body.prompt : '用一句中文打个招呼'
      const variant = body !== null && typeof body === 'object' && typeof body.variant === 'string' ? body.variant : 'all'
      const sessionId = body !== null && typeof body === 'object' && typeof body.sessionId === 'string' ? body.sessionId : ''
      const bodyRoute = body !== null && typeof body === 'object' && body.route !== null && typeof body.route === 'object' ? body.route : null
      const result = await runProbe(variant, prompt, sessionId, bodyRoute)
      sendJson(res, 200, result)
      return
    }
    sendJson(res, req.method === 'GET' || req.method === 'POST' ? 404 : 405, {
      ok: false,
      error: { code: req.method === 'GET' || req.method === 'POST' ? 'not-found' : 'method-error', message: 'unknown resource or method' },
    })
  } catch (error) {
    sendJson(res, 500, { ok: false, error: { code: 'internal', message: error instanceof Error ? error.message : String(error) } })
  }
}

export function apply(ctx) {
  hostCtx = ctx
  bindLlm(ctx)
  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, handler: handle }),
    'dsh-ghost-completion: /dsh-ghost-completion/api dicts+predict routes',
  )
}
