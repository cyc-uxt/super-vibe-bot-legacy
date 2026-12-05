/**
 * super-vibe-bot — client half (plain JavaScript, no build step).
 *
 * Copilot-style ghost text for the DSH chat composer:
 *
 *   the composer is a CONTENTEDITABLE rich editor ([data-composer-input] with
 *   role="textbox" — NOT a <textarea>; verified against the live DOM). The
 *   ghost is a position:fixed pale span parked at the caret's client rect
 *   (Selection.getRangeAt(0).getBoundingClientRect()), repositioned on every
 *   recalc. TAB accepts the visible candidate and cycles through the rest by
 *   replacing the previously inserted span (range selection +
 *   execCommand('insertText'), the React-friendly input path); ESC dismisses
 *   until typing resumes.
 *
 * Data surfaces:
 *   GET <mount>/super-vibe-bot/api/dicts (same origin — document.baseURI
 *   relative, mirroring dsh-ide-git's API_BASE comment) feeds the builtin
 *   dictionary; personal tokens learned from SENT messages live in
 *   localStorage and always outrank it.
 *
 * Mounting: the module registers ONE overlay seat through the
 * dsh-client-ui-slots bridge (effect() lives on the injected slotCtx scope,
 * same pattern as dsh-ide-git's composer pill):
 *
 *   conversation.input.overlay — a pass-through component hanging
 *   [data-ghost-layer] inside [data-composer-overlay]; from there plain DOM
 *   work (a MutationObserver keeps re-attaching to whatever editor the host
 *   rebuilds on session switches and reconnects) drives the ghost.
 *
 * Everything is React.createElement — the factory requires react only.
 * The engine algorithms (tokenize / index / complete) are INLINED here since
 * the client graph must not open sibling files; src/engine.js holds the same
 * code for the Node test suite.
 */
window.__ModuleLoader__.load({
  id: 'super-vibe-bot',
  factory: (require) => {
    const React = require('react')
    const E = React.createElement
    const useRef = React.useRef
    const useEffect = React.useEffect

    const NS = 'super-vibe-bot'
    /* 设置卡片挂在插件详情页(plugins.bundle.config), key 必须等于包名 */
    const SETTINGS_KEY = NS
    /* 浏览器端状态全部挂在 NS 前缀下 —— 集中定义, 改名时一处迁移 */
    const LS_CUSTOM = NS + '.custom.v1'
    const LS_LEARNED = NS + '.learned.v1'
    const LS_ENABLED = NS + '.enabled'
    const LS_ACCEPTED = NS + '.accepted.v1'
    const LS_KEYS = NS + '.keys.v1'
    const LS_MODEL = NS + '.model.v1'
    const LS_ROUTE = NS + '.route.v1'
    const LS_FALLBACK = NS + '.fallback.v1'
    const LS_LAYERS = NS + '.layers.v1'
    /* API base is MOUNT-RELATIVE (no leading slash): fetch resolves it against
       document.baseURI, which dsh serves as the mount the page was loaded from
       — the origin root, or a prefix-stripping proxy's sub-path. */
    const API_BASE = NS + '/api'

    /* 旧包名(dsh-ghost-completion)的浏览器端状态迁移一次: 学习词库/导入词库/
       键位与分层开关都是用户资产, 不该因为改名被清空; 新键已存在则不覆盖。 */
    const LEGACY_NS = 'dsh-ghost-completion'
    function migrateLegacyStorage() {
      try {
        for (const key of [SETTINGS_KEY, LS_CUSTOM, LS_LEARNED, LS_ENABLED, LS_ACCEPTED, LS_KEYS, LS_MODEL, LS_ROUTE, LS_FALLBACK, LS_LAYERS]) {
          if (localStorage.getItem(key) !== null) continue
          const legacy = localStorage.getItem(LEGACY_NS + key.slice(NS.length))
          if (legacy !== null) localStorage.setItem(key, legacy)
        }
      } catch (error) { void error }
    }
    migrateLegacyStorage()

    const LEARNED_CAP = 500
    const ACCEPTED_CAP = 2000
    const WRITE_THROTTLE_MS = 2000
    const RECALC_DEBOUNCE_MS = 60
    const RESCAN_THROTTLE_MS = 120
    const GHOST_MAX_CHARS = 120 /* 虚影单行最多展示的字符数, 超出截断加 '…' */
    const PREDICT_IDLE_MS = 400       /* 词库未命中时, 停顿多久才发模型预测 */
    const PREDICT_MIN_PREFIX = 2      /* 太短的输入不值得一次模型调用 */
    const PREDICT_CACHE_MAX = 50
    const GHOST_COLOR_LOCAL = 'var(--dsw-alias-fg-muted, rgba(128,128,128,.55))'
    const GHOST_COLOR_LLM = 'var(--dsw-alias-accent-muted, rgba(96,140,215,.6))' /* 模型预测用偏蓝灰区分 */
    const GHOST_COLOR_SUGGEST = 'var(--dsw-alias-fg-muted, rgba(150,120,60,.65))' /* 回合建议用暖色区分 */

    /* ======================================================================
       Inlined engine — SAME algorithms as src/engine.js (kept behaviorally
       identical): normalizeText / tokenizeForLearning / buildIndex /
       locateToken / matchCandidate / complete.
       ====================================================================== */

    const CJK_SEGMENT_RE = /[\u3007\u3400-\u4dbf\u4e00-\u9fff]+/g
    const CJK_TAIL_RE = /[\u3007\u3400-\u4dbf\u4e00-\u9fff]+$/
    const ASCII_TOKEN_RE = /[\w/]+$/
    const LAYER_WEIGHT = { learned: 0, commands: 1, constraints: 2, nouns: 3 }

    function normalizeText(s) {
      return String(s === undefined || s === null ? '' : s).toLowerCase()
    }

    function inlineTokenizeForLearning(text) {
      const raw = typeof text === 'string' ? text : String(text === undefined || text === null ? '' : text)
      const out = []
      const seen = new Set()
      const push = (token) => {
        if (token === '' || seen.has(token)) return
        seen.add(token)
        out.push(token)
      }
      for (const match of raw.matchAll(CJK_SEGMENT_RE)) {
        const seg = match[0]
        if (seg.length >= 2 && seg.length <= 12) push(seg)
        if (seg.length >= 3 && seg.length <= 8) {
          for (let i = 0; i + 2 <= seg.length; i++) push(seg.slice(i, i + 2))
        }
      }
      for (const match of raw.matchAll(/[\w/]+/g)) {
        const word = match[0]
        if (word === '/') continue
        push(word)
      }
      return out
    }

    function inlineBuildIndex(builtin, learned) {
      const out = []
      const seen = new Set()
      const learnObj = learned !== undefined && learned !== null && typeof learned === 'object' && !Array.isArray(learned) ? learned : {}
      for (const entry of Object.entries(learnObj)) {
        const text = entry[0]
        const meta = entry[1]
        if (typeof text !== 'string' || text === '') continue
        const key = normalizeText(text)
        if (key === '' || seen.has(key)) continue
        seen.add(key)
        const count = Number(meta === undefined || meta === null ? 0 : meta.count)
        const last = Number(meta === undefined || meta === null ? 0 : meta.last)
        out.push({
          text,
          layer: 'learned',
          weight: LAYER_WEIGHT.learned,
          count: Number.isFinite(count) && count > 0 ? count : 1,
          last: Number.isFinite(last) ? last : 0,
        })
      }
      const base = builtin !== undefined && builtin !== null && typeof builtin === 'object' && !Array.isArray(builtin) ? builtin : {}
      for (const layer of ['commands', 'constraints', 'nouns']) {
        const list = base[layer]
        if (!Array.isArray(list)) continue
        for (const raw of list) {
          const text = typeof raw === 'string'
            ? raw
            : (raw !== null && typeof raw === 'object' && typeof raw.text === 'string' ? raw.text : '')
          if (text === '' || text.trim() === '') continue
          const key = normalizeText(text)
          if (seen.has(key)) continue
          seen.add(key)
          out.push({ text, layer, weight: LAYER_WEIGHT[layer], count: 0, last: 0 })
        }
      }
      return out
    }

    function commonPrefixLength(a, b) {
      const limit = Math.min(a.length, b.length)
      let i = 0
      while (i < limit && a[i] === b[i]) i++
      return i
    }

    function inlineLocateToken(value, caret) {
      if (caret <= 0) return null
      const before = value.slice(0, caret)
      if (before.trim() === '') return null
      const ascii = ASCII_TOKEN_RE.exec(before)
      if (ascii !== null && ascii[0] !== '') {
        const token = ascii[0]
        const start = caret - token.length
        return { token, start, commandOnly: value.charAt(start) === '/' }
      }
      const zh = CJK_TAIL_RE.exec(before)
      if (zh !== null && zh[0] !== '') {
        return { token: zh[0], start: caret - zh[0].length, commandOnly: false }
      }
      return null
    }

    function inlineMatchCandidate(cand, token, commandOnly) {
      const normToken = normalizeText(token)
      const normCand = normalizeText(cand.text)
      if (normCand === '' || normToken === '') return null
      if (commandOnly && cand.layer !== 'commands') return null
      if (!commandOnly && normCand.charAt(0) === '/' && normToken.charAt(0) !== '/') return null
      const lcp = commonPrefixLength(normToken, normCand)
      if (lcp === normToken.length) {
        const insert = cand.text.slice(lcp)
        return insert === '' ? null : { insert, kind: 0 }
      }
      if (normCand.charCodeAt(0) !== normToken.charCodeAt(0)) return null
      let pos = 1
      for (let i = 1; i < normToken.length; i++) {
        const found = normCand.indexOf(normToken[i], pos)
        if (found === -1) return null
        pos = found + 1
      }
      if (pos >= normCand.length) return null
      return { insert: cand.text.slice(pos), kind: 1 }
    }

    function inlineComplete(index, text, caret) {
      const value = typeof text === 'string' ? text : ''
      let at = caret === undefined || caret === null ? value.length : Number(caret)
      if (!Number.isFinite(at)) at = value.length
      at = Math.max(0, Math.min(Math.floor(at), value.length))
      const token = inlineLocateToken(value, at)
      if (token === null) return []
      const candList = Array.isArray(index) ? index : []
      const results = []
      const seenKey = new Set()
      for (const cand of candList) {
        if (cand === undefined || cand === null || typeof cand !== 'object' || typeof cand.text !== 'string' || cand.text === '') continue
        const m = inlineMatchCandidate(cand, token.token, token.commandOnly === true)
        if (m === null) continue
        if (m.insert === '') continue
        const key = normalizeText(cand.text)
        if (seenKey.has(key)) continue
        seenKey.add(key)
        results.push({
          insert: m.insert,
          layer: cand.layer,
          kind: m.kind,
          weight: cand.weight === undefined ? 99 : Number(cand.weight),
          count: cand.count === undefined ? 0 : Number(cand.count) || 0,
          last: cand.last === undefined ? 0 : Number(cand.last) || 0,
          text: cand.text,
          _accepted: cand._accepted === undefined ? 0 : Number(cand._accepted) || 0,
          _shown: cand._shown === undefined ? 0 : Number(cand._shown) || 0,
        })
      }
      results.sort((a, b) => {
        if (a.kind !== b.kind) return a.kind - b.kind
        const boostA = inlineQualityBoost(a)
        const boostB = inlineQualityBoost(b)
        if (boostA !== boostB) return boostB - boostA
        if (a.weight !== b.weight) return a.weight - b.weight
        if (a.count !== b.count) return b.count - a.count
        if (a.text.length !== b.text.length) return a.text.length - b.text.length
        return a.text < b.text ? -1 : (a.text > b.text ? 1 : 0)
      })
      const perLayer = new Map()
      const capped = []
      for (const result of results) {
        const layerKey = result.layer
        const used = perLayer.get(layerKey) || 0
        if (used >= 5) continue
        perLayer.set(layerKey, used + 1)
        capped.push({ insert: result.insert, layer: result.layer })
        if (capped.length >= 8) break
      }
      return capped
    }

    /* ---- direction layer (会话方向感知, 与 src/engine.js 行为一致) ---- */

    function inlineDetectDirection(directions, tokens) {
      if (directions === undefined || directions === null || typeof directions !== 'object') return null
      const domains = Array.isArray(directions.domains) ? directions.domains : []
      const tokenList = [...(tokens || [])].map((token) => String(token).toLowerCase()).filter((token) => token !== '')
      if (domains.length === 0 || tokenList.length === 0) return null
      const tokenHits = (needle) => tokenList.some((token) => token.includes(needle) || needle.includes(token))
      let best = null
      for (const domain of domains) {
        if (domain === undefined || domain === null || typeof domain !== 'object' || !Array.isArray(domain.signals)) continue
        let hits = 0
        for (const signal of domain.signals) {
          const needle = String(signal).toLowerCase()
          if (needle !== '' && tokenHits(needle)) hits++
        }
        if (hits > 0 && (best === null || hits > best.hits)) best = { domain, hits }
      }
      if (best === null) return null
      const domain = best.domain
      const stages = Array.isArray(domain.stages) ? domain.stages : []
      let stageIndex = -1
      stages.forEach((stage, index) => {
        if (stage === undefined || stage === null || typeof stage !== 'object' || !Array.isArray(stage.keywords)) return
        const hit = stage.keywords.some((keyword) => {
          const needle = String(keyword).toLowerCase()
          return needle !== '' && tokenHits(needle)
        })
        if (hit) stageIndex = index
      })
      const nextStage = stageIndex >= 0 && stageIndex + 1 < stages.length ? stages[stageIndex + 1] : (stageIndex < 0 && stages.length > 0 ? stages[0] : null)
      return {
        domain,
        name: typeof domain.name === 'string' ? domain.name : String(domain.id || ''),
        stageIndex,
        stage: stageIndex >= 0 ? stages[stageIndex] : null,
        nextStage,
      }
    }

    function inlineDirectionCandidates(directions, tokens, sendCount) {
      if (directions === undefined || directions === null || typeof directions !== 'object') return []
      const out = []
      const pushAll = (list) => {
        for (const text of list) {
          if (typeof text === 'string' && text.trim() !== '') out.push({ text, layer: 'direction', weight: 1 })
        }
      }
      const count = sendCount === undefined || sendCount === null ? 0 : Number(sendCount)
      if (!Number.isFinite(count) || count <= 0) {
        pushAll(Array.isArray(directions.openingHints) ? directions.openingHints : [])
        return out
      }
      const direction = inlineDetectDirection(directions, tokens)
      if (direction === null) return []
      const stage = direction.nextStage !== null && direction.nextStage !== undefined ? direction.nextStage : direction.stage
      if (stage !== null && stage !== undefined && Array.isArray(stage.suggest)) pushAll(stage.suggest)
      return out
    }

    /* ---- 数据飞轮质量注入 (与 src/engine.js 的 applyQuality 行为一致) ---- */

    function inlineApplyQuality(index, stats) {
      const list = Array.isArray(index) ? index : []
      const table = stats !== undefined && stats !== null && typeof stats === 'object' && !Array.isArray(stats) ? stats : {}
      return list.map((cand) => {
        if (cand === undefined || cand === null || typeof cand !== 'object' || typeof cand.text !== 'string') return cand
        const key = normalizeText(cand.text)
        const stat = table[key]
        const accepted = stat !== undefined && stat !== null && typeof stat === 'object' && Number.isFinite(Number(stat.accepted)) ? Number(stat.accepted) : 0
        const shown = stat !== undefined && stat !== null && typeof stat === 'object' && Number.isFinite(Number(stat.shown)) ? Number(stat.shown) : 0
        const annotated = Object.assign({}, cand)
        annotated._accepted = accepted
        annotated._shown = shown
        return annotated
      })
    }

    function inlineQualityBoost(result) {
      const accepted = result === undefined || result === null ? 0 : Number(result._accepted) || 0
      if (accepted > 0) return 1000 + Math.min(accepted, 100)
      const shown = result === undefined || result === null ? 0 : Number(result._shown) || 0
      return shown >= 8 ? -1000 : 0
    }

    /* ======================================================================
       Module-level shared state: builtin dictionary, learned store, index.
       Multiple mounted seats share them; each mount keeps its per-composer
       DOM work inside its own effect closure.
       ====================================================================== */

    let builtinDicts = { version: 1, nouns: [], constraints: [], commands: [] }
    let indexCache = null
    let indexDirty = true

    /* ---- 会话级状态(仅内存, 页面刷新即清): 方向层与预测上下文的来源 ---- */
    const sessionTexts = []   /* 最近发送的原文, 最多 5 条, 每条截尾 200 字符 */
    const sessionTokens = new Set()
    let sessionSendCount = 0
    let dirEntryCache = null
    let dirEntryCacheKey = -1
    let dirInfoCache = null

    /* 从对话区摘真实上下文: [data-chat-flow] 下每行带 data-chat-flow-kind=
       user-message|assistant-message。宽容匹配(包含 user/assistant 即可),
       这是让预测真正"看见"上一轮结果的关键。 */
    function harvestTranscriptFrom(doc) {
      try {
        if (doc === undefined || doc === null || typeof doc.querySelector !== 'function') return []
        const flow = doc.querySelector('[data-chat-flow]') || doc
        if (flow === null || flow === undefined) return []
        const rows = flow.querySelectorAll('[data-chat-flow-kind]')
        const out = []
        const start = Math.max(0, rows.length - 16)
        for (let i = start; i < rows.length; i++) {
          const row = rows[i]
          const kindRaw = String(row.getAttribute('data-chat-flow-kind') || '').toLowerCase()
          let kind = ''
          if (kindRaw.indexOf('user') !== -1 || kindRaw.indexOf('human') !== -1) kind = 'user'
          else if (kindRaw.indexOf('assistant') !== -1) kind = 'assistant'
          if (kind === '') continue
          const raw = typeof row.innerText === 'string' && row.innerText !== '' ? row.innerText : (row.textContent || '')
          const text = raw.replace(/\s+/g, ' ').trim()
          if (text === '') continue
          out.push({ kind, text: text.slice(0, 400) })
        }
        return out.slice(-12)
      } catch (error) {
        void error
        return []
      }
    }

    /* 只有 provider 与 model 都选定才发 route; 否则服务端用自己的默认路由 */
    function routeForRequest() {
      const route = loadRouteConfig()
      if (route.provider === '' || route.model === '') return null
      return { provider: route.provider, model: route.model }
    }

    /* 当前会话 id: 宿主把 session 挂在对话桥节点上(data-cm-context-bridge="session-…")。
       一次性模型调用带真实 sessionId 才能被宿主正常受理(标题生成也这么做)。 */
    function currentSessionId() {
      try {
        const node = document.querySelector('[data-cm-context-bridge]')
        if (node === null || node === undefined) return ''
        const value = node.getAttribute('data-cm-context-bridge') || ''
        return typeof value === 'string' ? value : ''
      } catch (error) {
        void error
        return ''
      }
    }

    /* 助手是否正在生成: 对话流上挂着 data-chat-running 时不要抢跑猜下一句 */
    function conversationRunning() {
      try {
        return document.querySelector('[data-chat-flow][data-chat-running]') !== null
      } catch (error) {
        void error
        return false
      }
    }

    /* 自查数据: 控制台 window.__superVibeBot.diag() 可看预测链路真实状态 */
    const diagState = { lastPredictAt: 0, lastPrefixLen: 0, lastTranscriptCount: 0, lastTranscriptChars: 0, lastCandidates: 0, lastError: '' }
    /* 回合建议链路的诊断(模块作用域: 桥接与控制台都能读) */
    const suggestDiag = { lastTrigger: '', lastRequestAt: 0, lastOk: false, lastCount: 0, lastError: '' }
    /* 挂载时注册的手动触发(排查用) */
    let suggestManualRef = null
    /* 挂载时注册的运行时快照函数(排障用) */
    let dumpStateRef = null

    /* ---- 外部导入词库(用户自己的提示词文件) ----
       支持 .txt/.md(每行一条)、.csv(取首列)、.json(字符串数组 / {nouns,constraints,commands} / ghost-pack)。
       导入后存 localStorage, 作为 weight 1 的候选源(与指令层同级), 立刻参与补全。 */

    let customEntries = loadCustomEntries()

    function loadCustomEntries() {
      try {
        const raw = localStorage.getItem(LS_CUSTOM)
        if (!raw) return []
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object') return []
        const list = Array.isArray(parsed.entries) ? parsed.entries : []
        const out = []
        const seen = new Set()
        for (const item of list) {
          if (item === null || typeof item !== 'object') continue
          const text = typeof item.text === 'string' ? item.text.trim() : ''
          if (text === '') continue
          const key = normalizeText(text)
          if (seen.has(key)) continue
          seen.add(key)
          out.push({ text, layer: typeof item.layer === 'string' ? item.layer : 'custom', source: typeof item.source === 'string' ? item.source : 'import' })
        }
        return out
      } catch (error) {
        void error
        return []
      }
    }

    function saveCustomEntries(entries) {
      customEntries = entries
      try { localStorage.setItem(LS_CUSTOM, JSON.stringify({ version: 1, entries })) } catch (error) { void error }
      indexDirty = true
    }

    /* 解析导入文件内容 -> 词条数组 */
    function parseImportText(raw, fileName) {
      const out = []
      const seen = new Set()
      const push = (text, layer) => {
        if (typeof text !== 'string') return
        const value = text.trim().replace(/^[-*•]\s*/, '')
        if (value === '' || value.length > 120) return
        const key = normalizeText(value)
        if (seen.has(key)) return
        seen.add(key)
        out.push({ text: value, layer: typeof layer === 'string' && layer !== '' ? layer : 'custom', source: 'import:' + String(fileName || 'file').slice(0, 40) })
      }
      const trimmed = String(raw === undefined || raw === null ? '' : raw).trim()
      if (trimmed === '') return out
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          const parsed = JSON.parse(trimmed)
          if (Array.isArray(parsed)) {
            for (const item of parsed) push(typeof item === 'string' ? item : (item !== null && typeof item === 'object' && typeof item.text === 'string' ? item.text : ''))
            if (out.length > 0) return out
          } else if (parsed !== null && typeof parsed === 'object') {
            const dicts = parsed.dicts !== null && typeof parsed.dicts === 'object' ? parsed.dicts : parsed
            for (const layer of ['nouns', 'constraints', 'commands']) {
              if (Array.isArray(dicts[layer])) {
                for (const item of dicts[layer]) push(typeof item === 'string' ? item : (item !== null && typeof item === 'object' && typeof item.text === 'string' ? item.text : ''), layer)
              }
            }
            if (Array.isArray(parsed.entries)) {
              for (const item of parsed.entries) push(typeof item === 'string' ? item : (item !== null && typeof item === 'object' && typeof item.text === 'string' ? item.text : ''))
            }
            if (out.length > 0) return out
          }
        } catch (error) {
          void error /* 不是合法 JSON: 退化成逐行模式 */
        }
      }
      for (const line of trimmed.split(/\r?\n/)) {
        const text = line.trim()
        if (text === '' || text.startsWith('#') || text.startsWith('//')) continue
        push(text.split(',')[0])
      }
      return out
    }

    /* 导入词条 -> 补全候选(weight 1 = 与指令层同级, 排在约束/名词之前) */
    function customCandidates() {
      if (!Array.isArray(customEntries) || customEntries.length === 0) return []
      return customEntries.map((entry) => ({ text: entry.text, layer: entry.layer || 'custom', weight: 1 }))
    }

    function sessionDirectionEntries() {
      if (dirEntryCacheKey === sessionSendCount && dirEntryCache !== null) return dirEntryCache
      const dirs = builtinDicts !== null && typeof builtinDicts === 'object' ? builtinDicts.directions : null
      dirEntryCache = inlineDirectionCandidates(dirs, sessionTokens, sessionSendCount)
      const direction = dirs !== null && dirs !== undefined ? inlineDetectDirection(dirs, sessionTokens) : null
      dirInfoCache = direction === null ? null : {
        name: direction.name,
        stageHint: direction.nextStage !== null && direction.nextStage !== undefined && Array.isArray(direction.nextStage.suggest)
          ? direction.nextStage.suggest.join('；')
          : '',
      }
      dirEntryCacheKey = sessionSendCount
      return dirEntryCache
    }

    function getIndex() {
      if (indexDirty) {
        indexCache = inlineBuildIndex(builtinDicts, learnedStore)
        indexDirty = false
      }
      return indexCache
    }

    function messageOf(error) {
      return error instanceof Error ? error.message : String(error)
    }

    /* ---- 数据飞轮: 接受信号统计(localStorage) ----
       accepted > 0 的候选跨越层级冒泡到前排; 反复展示却从未被接受的条目
       沉底(不删除)。所有个人数据只存本机, 导出/导入是唯一外流通道。 */

    let acceptedStore = loadAccepted()
    let acceptedWriteTimer = 0
    let lastShownKey = ''
    let lastShownAt = 0

    function loadAccepted() {
      try {
        const raw = localStorage.getItem(LS_ACCEPTED)
        if (!raw) return {}
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
        const out = {}
        for (const entry of Object.entries(parsed)) {
          const stat = entry[1]
          if (stat === null || typeof stat !== 'object') continue
          out[entry[0]] = {
            shown: Number(stat.shown) || 0,
            accepted: Number(stat.accepted) || 0,
            layer: typeof stat.layer === 'string' ? stat.layer : '',
            last: Number(stat.last) || 0,
          }
        }
        return out
      } catch (error) {
        void error
        return {}
      }
    }

    function capAccepted(store, cap) {
      const keys = Object.keys(store)
      if (keys.length <= cap) return
      const ranked = keys.map((key) => ({ key, accepted: Number(store[key].accepted) || 0, last: Number(store[key].last) || 0 }))
      ranked.sort((a, b) => (a.accepted - b.accepted) || (a.last - b.last))
      for (let i = 0; i < ranked.length - cap; i++) delete store[ranked[i].key]
    }

    function saveAcceptedSoon() {
      if (acceptedWriteTimer) return
      acceptedWriteTimer = setTimeout(() => {
        acceptedWriteTimer = 0
        try { localStorage.setItem(LS_ACCEPTED, JSON.stringify(acceptedStore)) } catch (error) { void error }
      }, WRITE_THROTTLE_MS)
    }

    function markShown(key, layer) {
      if (typeof key !== 'string' || key.trim() === '') return
      const now = Date.now()
      if (key === lastShownKey && now - lastShownAt < 3000) return /* 同一位置重复重算不重复计数 */
      lastShownKey = key
      lastShownAt = now
      const norm = normalizeText(key)
      const stat = acceptedStore[norm]
      if (stat === undefined) {
        if (Object.keys(acceptedStore).length >= ACCEPTED_CAP) capAccepted(acceptedStore, ACCEPTED_CAP)
        acceptedStore[norm] = { shown: 1, accepted: 0, layer, last: now }
      } else {
        stat.shown += 1
        stat.last = now
      }
      indexDirty = true /* shown≥8 沉底与接受冒泡都要重排 */
      saveAcceptedSoon()
    }

    function markAccepted(key, layer) {
      if (typeof key !== 'string' || key.trim() === '') return
      const norm = normalizeText(key)
      const now = Date.now()
      const stat = acceptedStore[norm]
      if (stat === undefined) {
        if (Object.keys(acceptedStore).length >= ACCEPTED_CAP) capAccepted(acceptedStore, ACCEPTED_CAP)
        acceptedStore[norm] = { shown: 1, accepted: 1, layer, last: now }
      } else {
        stat.accepted += 1
        stat.last = now
      }
      indexDirty = true
      saveAcceptedSoon()
    }

    /* ---- learned store (localStorage): 上限 500 条, 按 count+时间淘汰 ---- */

    let learnedStore = loadLearned()
    let learnedWriteTimer = 0

    function capLearned(store, cap) {
      const keys = Object.keys(store)
      if (keys.length <= cap) return
      const ranked = keys.map((key) => ({ key, count: Number(store[key].count) || 0, last: Number(store[key].last) || 0 }))
      ranked.sort((a, b) => (a.count - b.count) || (a.last - b.last))
      for (let i = 0; i < ranked.length - cap; i++) delete store[ranked[i].key]
    }

    function loadLearned() {
      try {
        const raw = localStorage.getItem(LS_LEARNED)
        if (!raw) return {}
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
        const out = {}
        for (const entry of Object.entries(parsed)) {
          const text = entry[0]
          const meta = entry[1]
          if (typeof text !== 'string' || text === '' || meta === null || typeof meta !== 'object') continue
          const count = Number(meta.count)
          const last = Number(meta.last)
          if (!Number.isFinite(count) || count <= 0) continue
          out[text] = { count: Math.min(count, 1000000), last: Number.isFinite(last) ? last : 0 }
        }
        capLearned(out, LEARNED_CAP)
        return out
      } catch (error) {
        void error
        return {}
      }
    }

    function flushLearnedWrite() {
      if (learnedWriteTimer === 0) return
      clearTimeout(learnedWriteTimer)
      learnedWriteTimer = 0
    }

    function scheduleLearnedWrite() {
      /* 节流: 每 2 秒最多写一次 localStorage */
      if (learnedWriteTimer) return
      learnedWriteTimer = setTimeout(() => {
        learnedWriteTimer = 0
        try { localStorage.setItem(LS_LEARNED, JSON.stringify(learnedStore)) } catch (error) { void error }
      }, WRITE_THROTTLE_MS)
    }

    function learnFromText(message) {
      if (typeof message !== 'string' || message.trim() === '') return false
      const tokens = inlineTokenizeForLearning(message)
      if (tokens.length === 0) return false
      /* 会话级捕获(仅内存): 方向层与模型预测的上下文来源 */
      sessionSendCount += 1
      sessionTexts.push(message.length > 200 ? message.slice(-200) : message)
      if (sessionTexts.length > 5) sessionTexts.shift()
      for (const token of tokens) sessionTokens.add(normalizeText(token))
      const now = Date.now()
      for (const token of tokens) {
        const meta = learnedStore[token]
        if (meta === undefined || meta === null || typeof meta !== 'object') {
          learnedStore[token] = { count: 1, last: now }
        } else {
          meta.count = (Number(meta.count) || 0) + 1
          meta.last = now
        }
      }
      capLearned(learnedStore, LEARNED_CAP)
      indexDirty = true
      scheduleLearnedWrite()
      return true
    }

    function readEnabled() {
      try {
        return localStorage.getItem(LS_ENABLED) !== '0'
      } catch (error) {
        void error
        return true
      }
    }

    /* ---- builtin dictionary fetch (same-origin, best effort) ---- */

    let dictsFetchStarted = false
    function fetchDicts() {
      if (dictsFetchStarted) return
      dictsFetchStarted = true
      try {
        fetch(API_BASE + '/dicts').then((resp) => {
          if (!resp.ok) throw new Error('HTTP ' + resp.status)
          return resp.json()
        }).then((body) => {
          if (body === null || typeof body !== 'object' || body.ok !== true) throw new Error('bad payload envelope')
          const data = body.data
          if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new Error('bad data field')
          builtinDicts = {
            version: typeof data.version === 'number' ? data.version : 1,
            nouns: Array.isArray(data.nouns) ? data.nouns : [],
            constraints: Array.isArray(data.constraints) ? data.constraints : [],
            commands: Array.isArray(data.commands) ? data.commands : [],
          }
          if (data.directions !== undefined && data.directions !== null && typeof data.directions === 'object') builtinDicts.directions = data.directions
          /* 社区包热度: 只初始化本地没有的条目, 本人的接受记录优先 */
          const popularity = data.popularity !== undefined && data.popularity !== null && typeof data.popularity === 'object' && !Array.isArray(data.popularity) ? data.popularity : null
          if (popularity !== null) {
            for (const entry of Object.entries(popularity)) {
              const norm = normalizeText(entry[0])
              if (norm === '' || acceptedStore[norm] !== undefined) continue
              const stat = entry[1]
              if (stat === null || typeof stat !== 'object') continue
              acceptedStore[norm] = { shown: Number(stat.shown) || 0, accepted: Number(stat.accepted) || 0, layer: 'pack', last: 0 }
            }
            indexDirty = true
          }
          window.dispatchEvent(new Event(NS + ':dicts'))
        }).catch((error) => {
          console.warn('[super-vibe-bot] builtin dictionary fetch failed, falling back to an empty one: ' + messageOf(error))
          window.dispatchEvent(new Event(NS + ':dicts'))
        })
      } catch (error) {
        console.warn('[super-vibe-bot] builtin dictionary fetch failed: ' + messageOf(error))
      }
    }
    fetchDicts()

    /* ======================================================================
       GhostLayer — the overlay seat. Renders a display:none holder (the real
       ghost is a position:fixed span parked at the caret rect) and does all
       DOM work in ONE effect; the cleanup reverts every listener/observer/
       timer it created.
       ====================================================================== */

    function GhostLayer() {
      const holderRef = useRef(null)
      useEffect(() => {
        return mountGhostLayer()
      }, [])
      return E('div', {
        ref: holderRef,
        'data-ghost-layer': '',
        'aria-hidden': 'true',
        style: { display: 'none' },
      })
    }

    function mountGhostLayer() {
      /* ---- per-mount state ---- */
      let ed = null                  /* the attached composer editor (contenteditable) */
      let ghostEl = null             /* position:fixed pale suggestion span */
      let composing = false          /* compositionstart ~ compositionend */
      let blurred = true
      let suppressEscape = false     /* set by Esc, cleared on typing */
      let inAccept = false           /* true while our own execCommand input fires */
      let recalcTimer = 0
      let rescanTimer = 0
      /* 回合结束后的三条建议: 以虚影呈现, Tab 接受 / Esc 切换 */
      let turnSuggestions = []
      let turnSuggestIndex = 0
      let turnGhostAt = -1
      let suggestTimer = 0
      let suggestWatch = 0
      let suggestSeq = 0
      let lastSuggestKey = ''
      let wasRunning = false
      let round = null               /* TAB cycling state: {list, index, start, end, inserted} */
      let lastCands = []
      let lastCaretOffset = -1       /* char offset of the caret in editor plain text */
      let lastTotal = 0              /* total plain-text length */
      let lastCaretRange = null      /* cloned collapsed Range at the caret */
      let lastHints = []             /* 词库命中 -> 作为约束喂给模型 */
      let newlinePending = false     /* Shift+Enter 之后: 在新光标处重新起预测 */
      let predictPending = false     /* 模型请求在途: 显示"思考中"指示 */
      let predictStartedAt = 0
      let llmCand = null             /* 模型预测候选: { text, at } — 词库未命中时的第二梯队 */
      let predictTimer = 0
      let predictSeq = 0
      let predictAbort = null
      const predictCache = new Map() /* prefix -> continuation text */
      let destroyed = false
      let edHandlers = null
      let mutationObserver = null
      let resizeObserver = null

      const onWindowDicts = () => {
        indexDirty = true
        scheduleRecalc()
      }

      /* ---- tiny DOM helpers ---- */

      function editorComposing() {
        if (composing) return true
        if (ed === null) return false
        try { return ed.hasAttribute('data-composer-composing') } catch (error) { void error; return false }
      }

      function findEditor() {
        const found = document.querySelector('[data-composer-input]')
        if (found === null || found === undefined) return null
        if (typeof found.isContentEditable !== 'boolean' || found.isContentEditable === false) return null
        return found
      }

      /* Editor plain-text model: the offsets below count TEXT-NODE characters
         only (no synthetic block newlines), so token matching on the tail and
         offset→Range conversion stay mutually consistent. */

      /* placeholder 是渲染在 contenteditable 内部的灰色文字, 不是用户内容:
         不排除它, "输入框为空"永远不成立, 回合建议也就永远不触发。 */
      function isPlaceholderNode(node) {
        try {
          let element = node.parentElement
          if (element === null || element === undefined) {
            element = node.parentNode !== null && node.parentNode.nodeType === 1 ? node.parentNode : null
          }
          if (element === null) return false
          return element.closest('[data-composer-placeholder], [class*="placeholder"], [class*="Placeholder"]') !== null
        } catch (error) {
          void error
          return false
        }
      }

      function collectTextNodes(root) {
        const out = []
        try {
          const walker = document.createTreeWalker(root, window.NodeFilter ? window.NodeFilter.SHOW_TEXT : 4, null, false)
          let current = walker.nextNode()
          while (current !== null) {
            if (isPlaceholderNode(current) === false) out.push(current)
            current = walker.nextNode()
          }
        } catch (error) {
          void error
        }
        return out
      }

      /* 文本模型: 文本节点之外, 还要把 <br> 和块级元素边界计成换行。
         否则换行后的光标偏移会映射回上一行 —— 表现为"换行后没预测、
         预测还停在换行前、Tab 把文字插到上一行"。 */
      function buildTextModel(editor) {
        const atoms = []
        const boundaryOf = new Map()
        let total = 0
        const boundaryList = (element) => {
          let list = boundaryOf.get(element)
          if (list === undefined) {
            list = new Array(element.childNodes.length + 1).fill(0)
            boundaryOf.set(element, list)
          }
          return list
        }
        const pushText = (node) => {
          const len = node.data.length
          if (len === 0) return
          atoms.push({ kind: 'text', node, start: total, end: total + len })
          total += len
        }
        const pushBreak = (parent, index, after) => {
          atoms.push({ kind: 'break', parent, index, after: after === undefined ? null : after, start: total, end: total + 1 })
          total += 1
        }
        const walk = (element) => {
          const list = boundaryList(element)
          const children = element.childNodes
          for (let i = 0; i < children.length; i++) {
            const child = children[i]
            if (child.nodeType === 3) {
              list[i] = total
              pushText(child)
              continue
            }
            if (child.nodeType !== 1) continue
            if (isPlaceholderNode(child)) continue
            if (child.tagName === 'BR') {
              list[i] = total
              pushBreak(element, i + 1)
              continue
            }
            let display = 'block'
            try { display = window.getComputedStyle(child).display } catch (error) { void error }
            const isBlock = display !== 'inline' && display !== 'inline-block' && display !== 'contents' && display !== 'none'
            if (!isBlock) {
              list[i] = total
              walk(child)
              continue
            }
            /* 块级子节点前先补一个换行(与上一行分隔), 边界值取换行之后,
               这样光标落在块首时映射到"新行的开头"。 */
            if (total > 0) pushBreak(element, i, { parent: child, index: 0 })
            list[i] = total
            /* Lexical 的空白行是 <p><br></p>: 只算一个换行, 否则偏移会漂移 */
            const emptyLine = child.childNodes.length === 1 && child.firstChild !== null && child.firstChild.nodeName === 'BR'
            if (emptyLine) {
              const blockList = boundaryList(child)
              blockList[0] = total
              blockList[1] = total
              continue
            }
            walk(child)
          }
          list[children.length] = total
        }
        walk(editor)
        return { atoms, boundaryOf, total }
      }

      /* 光标 -> 纯文本偏移(含换行); -1 表示不在编辑器文本模型内 */
      function caretCharOffset(model, range) {
        const container = range.startContainer
        const offset = range.startOffset
        if (container.nodeType === 3) {
          for (const atom of model.atoms) {
            if (atom.kind === 'text' && atom.node === container) {
              return atom.start + Math.min(offset, atom.node.data.length)
            }
          }
          return -1
        }
        if (container.nodeType === 1) {
          const list = model.boundaryOf.get(container)
          if (list !== undefined && offset >= 0 && offset < list.length) return list[offset]
          return model.total
        }
        return -1
      }

      /* 纯文本偏移 -> 编辑器内的折叠 Range(换行原子映射到相邻边界) */
      function rangeAtOffset(editor, model, charOffset) {
        const range = document.createRange()
        const offset = Math.max(0, Math.min(charOffset, model.total))
        for (const atom of model.atoms) {
          if (offset < atom.start || offset > atom.end) continue
          if (atom.kind === 'text') {
            range.setStart(atom.node, Math.max(0, Math.min(offset - atom.start, atom.node.data.length)))
          } else if (offset >= atom.end && atom.after !== null && atom.after !== undefined) {
            /* 正好在换行之后: 落到下一段开头, 而不是上一段末尾 */
            range.setStart(atom.after.parent, Math.min(atom.after.index, atom.after.parent.childNodes.length))
          } else {
            range.setStart(atom.parent, Math.min(atom.index, atom.parent.childNodes.length))
          }
          range.setEnd(range.startContainer, range.startOffset)
          return range
        }
        const last = model.atoms[model.atoms.length - 1]
        if (last !== undefined) {
          if (last.kind === 'text') range.setStart(last.node, last.node.data.length)
          else if (last.after !== null && last.after !== undefined) range.setStart(last.after.parent, Math.min(last.after.index, last.after.parent.childNodes.length))
          else range.setStart(last.parent, Math.min(last.index, last.parent.childNodes.length))
        } else {
          range.setStart(editor, 0)
        }
        range.setEnd(range.startContainer, range.startOffset)
        return range
      }

      /* 光标矩形: 折叠 Range 在空段落里常返回全 0(没有文本可布局),
         此时退到"光标所在块元素的内容盒首行", 保证仍能定位虚影。 */
      function caretRectOf(range) {
        try {
          const direct = range.getBoundingClientRect()
          if (direct !== null && direct !== undefined && (direct.width + direct.height > 0 || direct.top !== 0)) return direct
          const rects = typeof range.getClientRects === 'function' ? range.getClientRects() : []
          if (rects.length > 0 && rects[0] !== null && (rects[0].width + rects[0].height > 0 || rects[0].top !== 0)) return rects[0]
        } catch (error) {
          void error
        }
        try {
          let node = range.startContainer
          while (node !== null && node !== undefined && node !== ed && node.nodeType === 3) node = node.parentNode
          while (node !== null && node !== undefined && node !== ed) {
            if (node.nodeType === 1) {
              let style = null
              try { style = window.getComputedStyle(node) } catch (error) { void error }
              const display = style === null ? 'block' : style.display
              if (display !== 'inline' && display !== 'contents' && display !== 'none') {
                const box = node.getBoundingClientRect()
                if (box.width > 0 || box.height > 0) {
                  return {
                    left: box.left + (style === null ? 0 : (parseFloat(style.paddingLeft) || 0)),
                    top: box.top + (style === null ? 0 : (parseFloat(style.paddingTop) || 0)),
                    height: style === null ? 18 : (parseFloat(style.lineHeight) || Math.max(14, box.height - 8)),
                  }
                }
              }
            }
            node = node.parentNode
          }
        } catch (error) {
          void error
        }
        return editorStartRect()
      }

      /* 虚影定位优先用"实时选区"的光标矩形: 换行后的偏移落在换行原子上,
         由偏移重建的 Range 会退到上一段末尾(画到旧行)。实时 selection 才是真光标。 */
      function liveCaretRect(at) {
        /* 跟着光标: 只要实时选区落在编辑器内就用它的矩形。
           不再要求"偏移与请求时一致" —— 换行后偏移映射本就不可靠,
           这个等式会把绘制打回旧 Range, 于是画在上一行并与原文字重叠。 */
        try {
          const sel = window.getSelection()
          if (sel !== null && sel !== undefined && sel.rangeCount > 0 && ed !== null) {
            const live = sel.getRangeAt(0)
            if (live.collapsed === true && ed.contains(live.startContainer) === true) {
              const rect = caretRectOf(live)
              if (rect !== null) return ghostAnchorRect(live, rect)
            }
          }
        } catch (error) {
          void error
        }
        return lastCaretRange === null ? null : caretRectOf(lastCaretRange)
      }

      /* 光标前的文本(用 Range.toString(), 与用户所见一致):
         用来判断"预测结果是否还适用于当前光标", 彻底绕开字符偏移。 */
      function livePrefixText() {
        try {
          const sel = window.getSelection()
          if (sel === null || sel === undefined || ed === null) return null
          if (sel.rangeCount === 0) return null
          const live = sel.getRangeAt(0)
          if (live.collapsed !== true || ed.contains(live.startContainer) !== true) return null
          const range = document.createRange()
          range.setStart(ed, 0)
          range.setEnd(live.startContainer, live.startOffset)
          return range.toString()
        } catch (error) {
          void error
          return null
        }
      }

      /* 虚影的水平锚点 = 光标所在行的行尾(不是光标本身)。
         光标在行中间时不这样做, 一段不换行的虚影就会压在右侧原文上。 */
      function ghostAnchorRect(caretRange, knownCaretRect) {
        try {
          const caret = knownCaretRect === undefined ? caretRectOf(caretRange) : knownCaretRect
          if (caret === null || caret === undefined) return null
          if (ed === null) return caret
          const range = document.createRange()
          range.selectNodeContents(ed)
          const rects = range.getClientRects()
          let right = caret.left + (caret.width || 0)
          for (let i = 0; i < rects.length; i++) {
            const rect = rects[i]
            if (Math.abs(rect.top - caret.top) < 3 && rect.right > right) right = rect.right
          }
          return { left: right + 2, top: caret.top, height: caret.height || 18 }
        } catch (error) {
          void error
          return knownCaretRect === undefined ? null : knownCaretRect
        }
      }

      /* ---- ghost element ---- */

      function createGhost() {
        ghostEl = document.createElement('span')
        ghostEl.setAttribute('data-ghost-inline', '')
        ghostEl.setAttribute('aria-hidden', 'true')
        ghostEl.style.position = 'fixed'
        ghostEl.style.pointerEvents = 'none'
        ghostEl.style.zIndex = '30' /* 低于宿主弹层: 菜单/弹窗永远盖住虚影 */
        ghostEl.style.whiteSpace = 'pre'
        ghostEl.style.overflow = 'hidden'
        ghostEl.style.display = 'none'
        ghostEl.style.color = 'var(--dsw-alias-fg-muted, rgba(128,128,128,.55))'
        ghostEl.style.opacity = '0.85'
        document.body.appendChild(ghostEl)
      }

      function positionGhost(rect, insertText, tier) {
        if (ghostEl === null) return
        if (rect === null || rect === undefined) { hideNow(); return }
        try {
          const cs = window.getComputedStyle(ed, null)
          const items = ['fontFamily', 'fontSize', 'fontStyle', 'fontWeight', 'letterSpacing', 'wordSpacing']
          for (const item of items) ghostEl.style[item] = cs[item]
          const lineH = Number.isFinite(parseFloat(cs.lineHeight)) ? cs.lineHeight : (rect.height || 20) + 'px'
          ghostEl.style.lineHeight = lineH
          const shown = insertText.length > GHOST_MAX_CHARS ? insertText.slice(0, GHOST_MAX_CHARS) + '…' : insertText
          ghostEl.textContent = shown
          ghostEl.style.color = tier === 'llm' ? GHOST_COLOR_LLM : (tier === 'suggest' ? GHOST_COLOR_SUGGEST : GHOST_COLOR_LOCAL)
          ghostEl.setAttribute('data-ghost-tier', tier === 'pending' ? 'pending' : 'text')

          /* 夹在输入框内容区内: 行尾剩余空间不足就折到下一行行首,
             再不行就上移/裁剪 —— 否则整句会铺到卡片外面去。 */
          const edRect = ed.getBoundingClientRect()
          const padLeft = parseFloat(cs.paddingLeft) || 0
          const padRight = parseFloat(cs.paddingRight) || 0
          const padBottom = parseFloat(cs.paddingBottom) || 0
          const contentLeft = edRect.left + padLeft
          const contentRight = edRect.right - padRight
          const contentBottom = edRect.bottom - padBottom
          const linePx = parseFloat(lineH) || rect.height || 18
          let left = rect.left
          let top = rect.top
          const MIN_ROOM = 48
          if (left > contentRight - MIN_ROOM) {
            left = contentLeft
            top = rect.top + linePx
          }
          if (top + linePx > contentBottom) top = Math.max(edRect.top, contentBottom - linePx)
          if (left < contentLeft) left = contentLeft
          const maxWidth = Math.max(40, contentRight - left)
          ghostEl.style.left = left + 'px'
          ghostEl.style.top = top + 'px'
          ghostEl.style.maxWidth = maxWidth + 'px'
          ghostEl.style.display = 'block'
          ensureGhostStyle()
          setGhostActive(true) /* 虚影优先于 placeholder */
        } catch (error) {
          void error
          hideNow()
        }
      }

        /* "输入框为空"的判定: placeholder 已被排除, 这里再把零宽字符与空白视作空。 */
      function isEffectivelyEmpty(text) {
        return String(text === undefined || text === null ? '' : text).replace(/[\u200B-\u200D\uFEFF]/g, '').trim() === ''
      }

    /* ---- 显示优先级: 宿主弹层 > IME > 我们的虚影 > placeholder ---- */

      /* 不依赖 selection 的全文读取(失焦时也能判断空/非空) */
      function editorTextOf() {
        try {
          if (ed === null) return ''
          const nodes = collectTextNodes(ed)
          let out = ''
          for (const node of nodes) out += node.data
          return out
        } catch (error) {
          void error
          return ''
        }
      }

      /* 编辑器起始处的矩形: 失焦没有 caret rect 时用它摆放虚影 */
      function editorStartRect() {
        try {
          if (ed === null) return null
          const range = document.createRange()
          range.setStart(ed, 0)
          range.collapse(true)
          let rect = range.getBoundingClientRect()
          if (rect === null || (rect.left === 0 && rect.top === 0)) {
            const box = ed.getBoundingClientRect()
            if (box.width <= 0 || box.height <= 0) return null
            rect = { left: box.left + 10, top: box.top + 10, height: Math.max(16, box.height - 20) }
          }
          return rect
        } catch (error) {
          void error
          return null
        }
      }

      /* placeholder 与虚影共用同一位置: 虚影可见时藏起 placeholder, 消失后恢复。
         用注入样式 + 卡片属性开关实现, 不改宿主 DOM 结构。 */
      let ghostStyleEl = null

      function ensureGhostStyle() {
        if (ghostStyleEl !== null) return
        try {
          ghostStyleEl = document.createElement('style')
          ghostStyleEl.setAttribute('data-ghost-style', '')
          ghostStyleEl.textContent = [
            '[data-ghost-active="1"] [data-composer-placeholder]{visibility:hidden !important;}',
            '@keyframes ghost-thinking-pulse{0%,100%{opacity:.25}50%{opacity:.8}}',
            '[data-ghost-inline=""][data-ghost-tier="pending"]{animation:ghost-thinking-pulse 1s ease-in-out infinite;}',
          ].join('\n')
          document.head.appendChild(ghostStyleEl)
        } catch (error) {
          void error
          ghostStyleEl = null
        }
      }

      function setGhostActive(on) {
        const card = ed !== null ? ed.closest('[data-composer-card]') : null
        if (card === null) return
        try {
          if (on === true) card.setAttribute('data-ghost-active', '1')
          else card.removeAttribute('data-ghost-active')
        } catch (error) {
          void error
        }
      }

      /* 宿主交互层是否占用输入框区域(斜杠菜单/命令弹窗/审批/对话框)。
         只要存在可见的 listbox/dialog/menu(排除自身节点), 虚影让位。 */
      function hostOverlayBusy() {
        try {
          const nodes = document.querySelectorAll('[role="listbox"], [role="dialog"], [role="menu"], [role="alertdialog"]')
          for (const node of nodes) {
            if (node.getAttribute('data-ghost-inline') !== null) continue
            if (node.closest('[data-ghost-layer]') !== null) continue
            const rect = node.getBoundingClientRect()
            if (rect.width > 0 && rect.height > 0) return true
          }
          return false
        } catch (error) {
          void error
          return false
        }
      }

      /* ---- model prediction tier (词库未命中时的异步第二梯队) ---- */

      function cancelPredict() {
        if (predictTimer) { clearTimeout(predictTimer); predictTimer = 0 }
        predictPending = false
        predictSeq += 1 /* 在途结果作废 */
        if (predictAbort !== null) {
          try { predictAbort.abort() } catch (error) { void error }
          predictAbort = null
        }
      }

      function harvestTranscript() {
        return harvestTranscriptFrom(document)
      }

      function currentLlmText() {
        if (llmCand === null) return null
        const list = llmCand.list
        if (!Array.isArray(list) || list.length === 0) return null
        const index = Math.min(Math.max(llmCand.index, 0), list.length - 1)
        return typeof list[index] === 'string' ? list[index] : null
      }

      function applyLlmResult(at, seq, data) {
        if (layerOn('llm') !== true) return
        if (seq !== predictSeq) return /* 已被更新的输入作废 */
        if (destroyed || ed === null || ghostEl === null) return
        /* 新鲜度判定: 优先比较"光标前文本"(与所见一致), 偏移仅兜底 */
        const liveNow = livePrefixText()
        let lateTrim = ''
        if (liveNow !== null && pendingPrefix !== null && liveNow !== pendingPrefix) {
          if (liveNow.startsWith(pendingPrefix) === true) {
            /* 请求发出后用户又打了几个字: 若结果仍以这些字开头, 裁掉继续用 */
            lateTrim = liveNow.slice(pendingPrefix.length)
          } else {
            console.debug('[super-vibe-bot] predict dropped (caret moved)', JSON.stringify({ liveTail: liveNow.slice(-12), reqTail: pendingPrefix.slice(-12) }))
            return /* 用户已改动(删字/换行) */
          }
        }
        if (liveNow === null && (lastCaretOffset !== at || lastCaretRange === null)) return
        if (suppressEscape) return /* Esc 之后不主动弹回 */
        let incoming = Array.isArray(data.candidates) && data.candidates.length > 0
          ? data.candidates.filter((item) => typeof item === 'string' && item.trim() !== '')
          : (typeof data.text === 'string' && data.text.trim() !== '' ? [data.text] : [])
        if (lateTrim !== '') {
          incoming = incoming
            .filter((item) => item.startsWith(lateTrim) === true)
            .map((item) => item.slice(lateTrim.length))
            .filter((item) => item !== '')
        }
        if (incoming.length === 0) return
        const first = incoming[0]
        /* 词库已并入预测: 模型结果直接接管, 不再和词库候选比长短 */
        const provisional = lastCands.length > 0 ? lastCands[0].insert : null
        if (provisional !== null && provisional === first) return /* 与当前虚影相同, 无需重绘 */
        if (blurred || !readEnabled() || editorComposing()) return
        llmCand = {
          list: incoming.slice(0, 3),
          index: 0,
          at,
          base: liveNow !== null ? liveNow : (pendingPrefix !== null ? pendingPrefix : ''),
        }
        const rect = liveCaretRect(at)
        if (rect === null) { hideNow(); return } /* 画不出但候选保留, Tab 仍可接受 */
        markShown(first, 'llm')
        positionGhost(rect, first, 'llm')
      }

      /* Esc 的第二层语义: 模型候选有多个时先换下一个候选, 换完再隐藏 */
      function cycleLlmCandidate() {
        if (llmCand === null) return false
        const list = llmCand.list
        if (!Array.isArray(list) || list.length < 2) return false
        llmCand.index = (llmCand.index + 1) % list.length
        const rect = liveCaretRect(llmCand.at)
        if (rect === null) return true /* 已切换, 只是暂时画不出 */
        markShown(list[llmCand.index], 'llm')
        positionGhost(rect, list[llmCand.index], 'llm')
        return true
      }

      /* 运行时快照(排障用): 文本模型原子 / 光标 / 轮次 / 虚影 */
      function dumpState() {
        const out = {}
        try {
          out.innerHTML = ed === null ? '' : String(ed.innerHTML || '').slice(0, 500)
          const model = ed === null ? null : buildTextModel(ed)
          if (model !== null) {
            out.atoms = model.atoms.slice(0, 40).map((atom) => (
              atom.kind === 'text'
                ? 'T' + atom.start + ':' + JSON.stringify(atom.node.data.slice(0, 24))
                : 'B' + atom.start
            ))
            out.total = model.total
            out.text = modelTextSlice(model, 0, model.total).slice(0, 160)
          }
          out.caret = lastCaretOffset
          out.selectionAnchor = (() => {
            try {
              const sel = window.getSelection()
              if (sel === null || sel.rangeCount === 0) return null
              const node = sel.getRangeAt(0).startContainer
              return { nodeType: node.nodeType, name: node.nodeName, offset: sel.getRangeAt(0).startOffset }
            } catch (error) { return String(error) }
          })()
          out.round = round === null ? null : { index: round.index, len: round.list.length, start: round.start, end: round.end, inserted: String(round.inserted).slice(0, 24) }
          out.cands = lastCands.slice(0, 4).map((cand) => ({ insert: cand.insert, layer: cand.layer }))
          out.llm = llmCand === null ? null : { index: llmCand.index, at: llmCand.at, text: String(currentLlmText() || '').slice(0, 40) }
          out.turn = Array.isArray(turnSuggestions) ? turnSuggestions.length : -1
          out.newlinePending = newlinePending
          out.lastAccept = lastAccept === null ? null : Object.assign({}, lastAccept, { agoMs: Date.now() - lastAccept.at2 })
          out.ghost = ghostEl === null ? 'none' : (ghostEl.style.display + '|' + String(ghostEl.textContent || '').slice(0, 40))
        } catch (error) {
          out.error = error instanceof Error ? error.message : String(error)
        }
        return out
      }

      /* Shift+Enter 换行后: 旧的轮次/虚影都基于上一行, 必须整组丢弃,
         等 Lexical 把新段落插好(DOM 稳定)后按"新光标"重新预测。
         这样不依赖对文本块结构的推断, 换行实现怎么变都不影响。 */
      function reanchorAfterNewline() {
        round = null
        llmCand = null
        lastCands = []
        lastHints = []
        suppressEscape = false
        cancelPredict()
        hideNow()
        const again = () => {
          if (destroyed) return
          recalcNow()
        }
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(again)
        } else {
          setTimeout(again, 0)
        }
        /* Lexical 的段落插入时机不确定(可能晚于一次 rAF): 在 400ms 窗口内
           连续以"最新光标"重算, 每次都会按当前文本决定候选/预测。 */
        for (const delay of [50, 120, 250, 400]) setTimeout(again, delay)
      }

      /* Copilot 式消费: 用户继续打字且打的字与虚影开头一致时,
         逐步把虚影已经"猜到"的那几个字吃掉, 剩余部分位置与内容不变,
         直到按 Tab 接受或打偏(不一致就丢弃)。纯字符串比较, 不依赖偏移。 */
      function tryConsumeLlmGhost() {
        if (llmCand === null) return null
        const now = livePrefixText()
        if (now === null) return null
        const base = typeof llmCand.base === 'string' ? llmCand.base : ''
        if (now === base) return null
        if (now.startsWith(base) !== true) return '' /* 删字/移动光标: 放弃 */
        const typed = now.slice(base.length)
        if (typed === '') return null
        const remaining = []
        for (const item of llmCand.list) {
          if (typeof item !== 'string' || item.startsWith(typed) !== true) return ''
          remaining.push(item.slice(typed.length))
        }
        const first = remaining[0]
        if (first === undefined || first === '') return '' /* 已经全部打完 */
        llmCand = { list: remaining, index: 0, at: lastCaretOffset, base: now }
        return first
      }

      function schedulePredict(prefix, at, delay, allowEmpty) {
        if (layerOn('llm') !== true) return
        if (!readModelEnabled()) return
        const empty = typeof prefix !== 'string' || isEffectivelyEmpty(prefix)
        if (empty) {
          if (allowEmpty !== true) return
        } else if (prefix.length < PREDICT_MIN_PREFIX) return
        /* 命令层场景词库必然独占, 不浪费模型调用 */
        if (/\/[\w]*$/.test(prefix)) return
        if (predictTimer) { clearTimeout(predictTimer); predictTimer = 0 }
        if (predictAbort !== null) { try { predictAbort.abort() } catch (error) { void error } predictAbort = null }
        const seq = ++predictSeq
        predictTimer = setTimeout(() => {
          predictTimer = 0
          firePredict(prefix, at, seq)
        }, typeof delay === 'number' && delay > 0 ? delay : PREDICT_IDLE_MS)
      }

      let pendingPrefix = null

      function firePredict(prefix, at, seq) {
        predictPending = true
        predictStartedAt = Date.now()
        pendingPrefix = livePrefixText() === null ? prefix : livePrefixText()
        /* 缓存键带上下文指纹: 同样的 draft 但对话推进了, 不能复用旧预测 */
        const transcript = harvestTranscript()
        diagState.lastPredictAt = Date.now()
        diagState.lastPrefixLen = typeof prefix === 'string' ? prefix.length : 0
        diagState.lastTranscriptCount = transcript.length
        diagState.lastTranscriptChars = transcript.reduce((sum, item) => sum + item.text.length, 0)
        const fingerprint = transcript.map((item) => item.text.length).join(",")
        const cacheKey = prefix + "#" + transcript.length + ":" + fingerprint
        const cached = predictCache.get(cacheKey)
        if (cached !== undefined) { applyLlmResult(at, seq, cached); return }
        try {
          predictAbort = new AbortController()
          const controller = predictAbort
          fetch(API_BASE + '/predict', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            /* context: 真实对话历史(transcript) + 会话方向 + 新窗口先验 */
            body: JSON.stringify({
              prefix,
              context: {
                sessionId: currentSessionId(),
                route: routeForRequest(),
                fallback: readFallbackEnabled() ? 'same-provider' : 'none',
                hints: lastHints,
                transcript,
                recent: sessionTexts.slice(-3),
                fresh: sessionSendCount <= 0,
                direction: dirInfoCache,
              },
            }),
            signal: controller.signal,
          }).then((resp) => {
            if (!resp.ok) throw new Error('HTTP ' + resp.status)
            return resp.json()
          }).then((body) => {
            if (predictAbort === controller) predictAbort = null
            if (body === null || typeof body !== 'object' || body.ok !== true) return
            const data = body.data !== null && typeof body.data === 'object' ? body.data : {}
            const text = typeof data.text === 'string' ? data.text : ''
            const candidates = Array.isArray(data.candidates)
              ? data.candidates.filter((item) => typeof item === 'string' && item.trim() !== '')
              : []
            if (candidates.length === 0 && text === '') return
            const payload = { text, candidates: candidates.length > 0 ? candidates : [text] }
            predictCache.set(cacheKey, payload)
            if (predictCache.size > PREDICT_CACHE_MAX) {
              const oldest = predictCache.keys().next().value
              if (oldest !== undefined) predictCache.delete(oldest)
            }
            diagState.lastCandidates = payload.candidates.length
            diagState.lastError = ''
            console.debug('[super-vibe-bot] predict ok', JSON.stringify({ transcript: diagState.lastTranscriptCount, chars: diagState.lastTranscriptChars, cands: payload.candidates.length }))
            predictPending = false
            applyLlmResult(at, seq, payload)
            if (destroyed === false) recalcSoon()
          }).catch((error) => {
            predictPending = false
            if (destroyed === false) recalcSoon()
            if (predictAbort === controller) predictAbort = null
            if (error !== null && typeof error === 'object' && error.name === 'AbortError') return
            /* 静默降级: 模型层失败只影响第二梯队, 词库层不受影响 */
          })
        } catch (error) {
          void error
          predictAbort = null
        }
      }

      /* 所述路径统一的重复守卫: 光标前文已经以这段内容结尾就不再插入。
         这是"这样这样这样"这类重复的兜底(无论来自词库、模型还是回合建议)。 */
      let lastAccept = null

      function insertRepeated(model, at, text, path) {
        try {
          const beforeText = modelTextSlice(model, 0, at).replace(/\s+$/, '')
          const probe = String(text).replace(/\s+$/, '')
          if (probe !== '' && beforeText.endsWith(probe) === true) {
            lastAccept = { path, at, text: probe.slice(0, 24), skipped: true, at2: Date.now() }
            console.debug('[super-vibe-bot] skip repeated insert', path)
            return true /* 视为已处理: 不再插入, 也不落到宿主默认行为 */
          }
        } catch (error) {
          void error
        }
        lastAccept = { path, at, text: String(text).slice(0, 24), skipped: false, at2: Date.now() }
        return false
      }

      function acceptLlmCand(model) {
        if (llmCand === null || lastCaretOffset !== llmCand.at) { llmCand = null; return false }
        const insert = currentLlmText()
        if (insert === null) { llmCand = null; return false }
        if (insertRepeated(model, llmCand.at, insert, 'llm') === true) {
          llmCand = null
          hideNow()
          return true
        }
        const space = startsCjk(insert) ? '' : ' '
        const replacement = insert + space
        const ok = insertReplacing(model, llmCand.at, llmCand.at, replacement)
        if (!ok) { llmCand = null; return false }
        round = { list: [{ insert }], index: 0, start: llmCand.at, end: llmCand.at + replacement.length, inserted: replacement }
        markAccepted(insert, 'llm')
        llmCand = null
        suppressEscape = false
        /* 链式续写: 用户选定了一整句, 立刻基于"已接受的新文本"预测下一句 —
           短延迟, 不等 400ms 完整停顿 */
        const endOffset = round.end
        recalcSoon()
        const chainModel = buildTextModel(ed)
        const chainPrefix = modelTextSlice(chainModel, 0, endOffset)
        schedulePredict(chainPrefix, endOffset, 250)
        return true
      }

      function hideNow() {
        if (ghostEl !== null) ghostEl.style.display = 'none'
        setGhostActive(false) /* 虚影隐藏 -> placeholder 恢复 */
      }

      /* ---- recalculation ---- */

      function recalcNow() {
        if (destroyed) return
        if (ed === null || ghostEl === null) { scheduleRescan(); return }
        if (!ed.isConnected) { detach(); scheduleRescan(); return }
        if (editorComposing()) { hideNow(); return }  /* IME 组合期间隐藏虚影 */
        if (hostOverlayBusy()) { hideNow(); return }  /* 宿主菜单/弹窗打开时让位 */
        /* 空输入框 + 有回合建议: 即使输入框没聚焦也展示(这是"邀请下一步") */
        if (layerOn('suggest') === true && readEnabled() && !suppressEscape && !conversationRunning() && isEffectivelyEmpty(editorTextOf())) {
          const turnTextIdle = currentTurnText()
          if (turnTextIdle !== null) {
            const startRect = editorStartRect()
            if (startRect !== null) {
              turnGhostAt = 0
              markShown(turnTextIdle, 'suggest')
              positionGhost(startRect, turnTextIdle, 'suggest')
              return
            }
          }
        }
        const enabled = readEnabled()
        const hiddenBase = !enabled || blurred || suppressEscape
        let sel = null
        try { sel = window.getSelection() } catch (error) { void error }
        if (hiddenBase || sel === null || sel.rangeCount === 0) { hideNow(); return }
        const range = sel.getRangeAt(0)
        if (range.collapsed === false) { hideNow(); return } /* 选区非空不显示 */
        if (ed.contains(range.startContainer) === false) { hideNow(); return }
        const model = buildTextModel(ed)
        const at = caretCharOffset(model, range)
        lastTotal = model.total
        lastCaretOffset = at
        lastCaretRange = at >= 0 ? rangeAtOffset(ed, model, at) : null
        if (at < 0) { hideNow(); return }
        /* 光标矩形: 空段落可能拿不到, 拿不到只是不画虚影, 预测仍要继续 */
        const rect = ghostAnchorRect(range) /* 行尾锚点, 不压原文 */
        /* TAB 轮次存续: 刚接受过且光标未动 → 保留 round, 本轮不重复显示,
           下一次 TAB 由 round.list 换下一个候选 */
        if (round !== null) {
          const intact = at === round.end && modelTextSlice(model, round.start, round.end) === round.inserted
          if (intact) {
            /* 接受后又来了链式预测: 它已经显示在同一光标处, 不能被清掉,
               否则下一次 Tab 就无处可接受(会落到宿主默认处理)。 */
            const freshLlm = llmCand !== null && llmCand.at === at ? currentLlmText() : null
            if (freshLlm === null) { llmCand = null; hideNow() }
            return
          }
          round = null
        }
        if (hiddenBase) { hideNow(); return }
        /* 1) 已显示的模型虚影能否被新输入"吃掉"一部分 */
        const consumed = tryConsumeLlmGhost()
        if (consumed !== null && consumed !== '') {
          positionGhost(rect, consumed, 'llm')
          return
        }
        if (consumed === '') llmCand = null

        const before = modelTextSlice(model, 0, at)
        /* 方向层候选排最前 + 飞轮质量重排: 与词库重复的条目由 complete 去重
           时保留方向层的 weight 1, 接受过 personal stats 的条目跨层冒泡 */
        const cands = inlineComplete(customCandidates().concat(sessionDirectionEntries()).concat(inlineApplyQuality(getIndex(), acceptedStore)), before, before.length)
          .filter((cand) => layerOn(cand.layer) !== false)
        lastCands = cands
        if (cands.length === 0) {
          hideNow()
          lastHints = [] /* 空输入: 没有词库约束 */
          /* 回合结束后的三条建议: 空输入框时以虚影呈现, Tab 接受 / Esc 切换 */
          if (layerOn('suggest') === true && isEffectivelyEmpty(before) && !conversationRunning()) {
            const turnText = currentTurnText()
            if (turnText !== null) {
              turnGhostAt = at
              markShown(turnText, 'suggest')
              positionGhost(rect, turnText, 'suggest')
              return
            }
          }
          const kept = llmCand !== null && llmCand.at === at ? currentLlmText() : null
          if (kept !== null) {
            /* 已有模型预测且光标未动: 保留显示, 不重发请求 */
            positionGhost(rect, kept, 'llm')
            return
          }
          /* 2) 模型请求在途且暂时没有内容: 给一个"还在思考"的脉冲指示 */
          if (predictPending === true && Date.now() - predictStartedAt > 120) {
            positionGhost(rect, '···', 'pending')
            return
          }
          llmCand = null
          /* 空输入框也预测: 用户刚清空/刚聚焦, 预测"接下来会打的第一句话" */
          const emptyDraft = isEffectivelyEmpty(before) && !conversationRunning()
          /* 空输入框且没有暖色建议时才预测开场语; 有建议就让建议唱主角 */
          if (emptyDraft === false || turnSuggestions.length === 0) {
            console.debug('[super-vibe-bot] schedule predict', JSON.stringify({ at, len: before.length, tail: before.slice(-8), empty: emptyDraft, hasRect: rect !== null }))
            schedulePredict(before, at, emptyDraft ? 700 : PREDICT_IDLE_MS, emptyDraft)
          }
          return
        }
        /* 模型整句已在同一光标位置显示: 它是最终结果, 不要被词库临时值覆盖 */
        const keptLlm = llmCand !== null && llmCand.at === at ? currentLlmText() : null
        if (keptLlm !== null) {
          markShown(keptLlm, 'llm')
          positionGhost(rect, keptLlm, 'llm')
          return
        }
        llmCand = null
        /* 词库命中先即时显示(与模型层同一档颜色: 用户看到的就是"预测"),
           随后模型带着这些候选作为约束给出整句并接管虚影 */
        positionGhost(rect, cands[0].insert, 'llm')
        const shownToken = inlineLocateToken(before, before.length)
        const tokenText = shownToken === null ? '' : before.slice(shownToken.start)
        if (shownToken !== null) markShown(tokenText + cands[0].insert, cands[0].layer)
        lastHints = cands.slice(0, 3).map((entry) => tokenText + entry.insert)
        schedulePredict(before, at, 250) /* 短停顿即请求模型, 词库候选作为正向约束 */
      }

      function modelTextSlice(model, start, end) {
        let out = ''
        for (const atom of model.atoms) {
          if (atom.end <= start) continue
          if (atom.start >= end) break
          if (atom.kind === 'break') { out += '\n'; continue }
          const from = Math.max(0, start - atom.start)
          const to = Math.min(atom.node.data.length, end - atom.start)
          out += atom.node.data.slice(from, to)
        }
        return out
      }

      function scheduleRecalc() {
        /* 同一输入位置 60ms 防抖: 还在节流窗口内的输入合并重算 */
        if (recalcTimer) return
        recalcTimer = setTimeout(() => {
          recalcTimer = 0
          recalcNow()
        }, RECALC_DEBOUNCE_MS)
      }

      function recalcSoon() {
        if (recalcTimer) { clearTimeout(recalcTimer); recalcTimer = 0 }
        recalcNow()
      }

      function scheduleRescan() {
        if (rescanTimer) return
        rescanTimer = setTimeout(() => {
          rescanTimer = 0
          rescanNow()
        }, RESCAN_THROTTLE_MS)
      }

      function rescanNow() {
        if (destroyed) return
        const found = findEditor()
        if (found === ed) return
        if (found === null) { detach(); return }
        attach(found)
      }

      /* ---- attaching / detaching the composer ---- */

      function attach(nextEd) {
        detach()
        ed = nextEd
        blurred = true
        createGhost()
        edHandlers = {
          input: onEdInput,
          keydown: onEdKeydown,
          keyup: onEdKeyup,
          click: onEdClick,
          compositionstart: onCompositionStart,
          compositionend: onCompositionEnd,
          blur: onEdBlur,
          focus: onEdFocus,
        }
        ed.addEventListener('input', edHandlers.input, false)
        ed.addEventListener('keydown', edHandlers.keydown, true) /* capture */
        ed.addEventListener('keyup', edHandlers.keyup, false)
        ed.addEventListener('click', edHandlers.click, false)
        ed.addEventListener('compositionstart', edHandlers.compositionstart, false)
        ed.addEventListener('compositionend', edHandlers.compositionend, false)
        ed.addEventListener('blur', edHandlers.blur, false)
        ed.addEventListener('focus', edHandlers.focus, false)
        if (resizeObserver !== null) {
          try { resizeObserver.observe(ed) } catch (error) { void error }
        }
        recalcSoon()
      }

      function detach() {
        if (ed !== null && edHandlers !== null) {
          const current = ed
          const handlers = edHandlers
          try { current.removeEventListener('input', handlers.input, false) } catch (e) { void e }
          try { current.removeEventListener('keydown', handlers.keydown, true) } catch (e) { void e }
          try { current.removeEventListener('keyup', handlers.keyup, false) } catch (e) { void e }
          try { current.removeEventListener('click', handlers.click, false) } catch (e) { void e }
          try { current.removeEventListener('compositionstart', handlers.compositionstart, false) } catch (e) { void e }
          try { current.removeEventListener('compositionend', handlers.compositionend, false) } catch (e) { void e }
          try { current.removeEventListener('blur', handlers.blur, false) } catch (e) { void e }
          try { current.removeEventListener('focus', handlers.focus, false) } catch (e) { void e }
        }
        setGhostActive(false) /* 先恢复 placeholder, 再断开 editor(此时 ed 仍可定位卡片) */
        edHandlers = null
        if (resizeObserver !== null) {
          try { resizeObserver.disconnect() } catch (e) { void e }
        }
        ed = null
        cancelPredict()
        llmCand = null
        clearTurnSuggestions()
        suggestManualRef = null
        dumpStateRef = null
        if (ghostEl !== null && ghostEl.parentNode !== null) ghostEl.parentNode.removeChild(ghostEl)
        ghostEl = null
        round = null
        lastCands = []
        lastCaretOffset = -1
        lastCaretRange = null
      }

      /* ---- per-editor event handlers ---- */

      function onEdInput() {
        if (inAccept) return /* 我们自己的 insertText 不清轮次 */
        if (newlinePending === true) {
          newlinePending = false
          clearTurnSuggestions()
          reanchorAfterNewline()
          return
        }
        /* 只有真实内容才取消回合建议: 空格/换行/零宽字符仍视作空,
           否则"按两个空格"就会把暖色建议顶掉, 换成蓝色预测。 */
        if (isEffectivelyEmpty(editorFullText()) === false) clearTurnSuggestions()
        round = null
        llmCand = null
        suppressEscape = false
        cancelPredict() /* 用户继续打字, 在途预测作废, 稍后按新前缀重发 */
        scheduleRecalc()
      }

      function onEdKeyup(ev) {
        if (ev !== undefined && ev !== null && typeof ev.key === 'string' && (ev.key === 'Escape' || ev.key === 'Shift' || ev.key === 'Meta' || ev.key === 'Control' || ev.key === 'Alt')) return
        recalcSoon()
      }

      function onEdClick() {
        recalcSoon()
      }

      function onCompositionStart() {
        composing = true   /* IME 组合开始：隐藏虚影 */
        hideNow()
      }

      function onCompositionEnd() {
        composing = false
        recalcSoon()
      }

      function onEdBlur() {
        blurred = true
        round = null
        llmCand = null
        cancelPredict()
        recalcSoon() /* 空输入时仍要展示回合建议, 非空才隐藏 */
      }

      function onEdFocus() {
        blurred = false
        recalcSoon()
      }

      /* ---- keyboard: TAB accept / next / cycle, ESC, ArrowRight ---- */

      function startsCjk(text) {
        if (text === '') return false
        const code = text.charCodeAt(0)
        return (code >= 0x3000 && code <= 0x303f) /* CJK punctuation */
          || (code >= 0x3400 && code <= 0x4dbf)
          || (code >= 0x4e00 && code <= 0x9fff)
          || (code >= 0xff00 && code <= 0xffef)   /* fullwidth forms */
      }

      /* React/富文本兼容的插入路径: 选中 [start,end) 再 insertText 替换。 */
      function insertReplacing(model, start, end, text) {
        try {
          const range = start === end ? rangeAtOffset(ed, model, start) : rangeFromSpan(ed, model, start, end)
          if (range === null) return false
          ed.focus()
          const sel = window.getSelection()
          sel.removeAllRanges()
          sel.addRange(range)
          inAccept = true
          let ok = false
          try { ok = document.execCommand('insertText', false, text) } finally {
            setTimeout(() => { inAccept = false }, 0)
          }
          return ok
        } catch (error) {
          inAccept = false
          void error
          return false
        }
      }

      function rangeFromSpan(editor, model, start, end) {
        const startRange = rangeAtOffset(editor, model, start)
        const endRange = rangeAtOffset(editor, model, end)
        const range = document.createRange()
        range.setStart(startRange.startContainer, startRange.startOffset)
        range.setEnd(endRange.startContainer, endRange.startOffset)
        return range
      }

      function acceptAt(model, list, index, startOffset, endOffset, prior) {
        const cand = list[index]
        if (cand === undefined) return false
        const insert = String(cand.insert)
        /* 防重复: 光标前文已经以这段内容结尾(典型: 连续 Tab 把同一段插了多次) */
        const headTrimmed = insert.replace(/\s+$/, '')
        if (headTrimmed !== '') {
          const beforeText = modelTextSlice(model, 0, startOffset)
          const tail = beforeText.replace(/\s+$/, '')
          if (tail.endsWith(headTrimmed) === true) return false
        }
        const space = startsCjk(insert) ? '' : ' '   /* 中文候选后不加空格, ASCII 词候选后加一个空格 */
        const replacement = insert + space
        const ok = insertReplacing(model, startOffset, endOffset, replacement)
        if (!ok) return false
        /* 接受即信号: 飞轮重排的燃料。完整候选文本 = 已输入 token + insert */
        const tokenPart = endOffset > startOffset ? modelTextSlice(model, startOffset, endOffset) : ''
        markAccepted(tokenPart + insert, cand.layer)
        /* round 里保存每个候选"替换整段插入区"时的完整文本(full) —— 切换候选时
           直接用它替换 [start,end]。只存 insert(相对原 token 的剩余部分)会让
           第二次 Tab 拼出错乱内容。 */
        /* 追加(在光标处插入)时区间是空的: full 只能是 insert 本身;
           只有"替换已有 token"的场景才需要把 token 拼回去。
           拼错会让第二次 Tab 把 token 再插一遍(重复文字)。 */
        const regionBase = endOffset > startOffset ? tokenPart : ''
        round = {
          list: list.map((entry) => {
            const piece = String(entry.insert)
            const gap = startsCjk(piece) ? '' : ' '
            return {
              insert: piece,
              full: regionBase + piece + gap,
              layer: entry.layer === undefined ? 'custom' : entry.layer,
            }
          }),
          index,
          start: startOffset,
          end: startOffset + replacement.length,
          inserted: replacement,
        }
        void prior
        suppressEscape = false
        recalcSoon()
        /* 接受后继续预测下一段: 与整句链式续写一致, 让虚影不断档 */
        try {
          const nextModel = buildTextModel(ed)
          const nextPrefix = modelTextSlice(nextModel, 0, round.end)
          schedulePredict(nextPrefix, round.end, 250)
        } catch (error) {
          void error
        }
        return true
      }

      function roundIntactNow(model) {
        if (round === null) return false
        try {
          const at = lastCaretOffset
          if (at !== round.end) return false
          return modelTextSlice(model, round.start, round.end) === round.inserted
        } catch (error) {
          void error
          return false
        }
      }

      /* 用完整文本替换当前轮次区间, 并把轮次推进到下一条 */
      function replaceRoundWith(model, text, nextIndex) {
        if (round === null) return false
        const start = round.start
        const end = round.end
        const list = round.list
        const ok = insertReplacing(model, start, end, text)
        if (!ok) { round = null; return false }
        round = { list, index: nextIndex, start, end: start + text.length, inserted: text }
        const entry = list[nextIndex]
        if (entry !== undefined) markAccepted(String(entry.insert), entry.layer === undefined ? 'custom' : entry.layer)
        recalcSoon()
        return true
      }

      /**
       * One TAB step over the round state:
       *   round intact  -> 用下一条的完整文本替换当前插入区(循环)
       *   否则            -> 用当前光标处的候选开始新一轮
       */
      function applyTabCycle() {
        if (ed === null) { round = null; return }
        const model = buildTextModel(ed)
        const intact = roundIntactNow(model)
        if (intact && round !== null && round.list.length > 0) {
          const next = (round.index + 1) % round.list.length
          const entry = round.list[next]
          if (entry === undefined) { round = null; return }
          const text = typeof entry.full === 'string' && entry.full !== '' ? entry.full : String(entry.insert)
          replaceRoundWith(model, text, next)
          return
        }
        recalcSoon()
        if (lastCands.length === 0) { round = null; return }
        if (lastCaretOffset < 0) return
        const fresh = buildTextModel(ed)
        acceptAt(fresh, lastCands, 0, lastCaretOffset, lastCaretOffset, null)
      }

      function onEdKeydown(ev) {
        if (ed === null) return
        if (typeof ev.key !== 'string') return
        if (ev.isComposing === true || editorComposing()) return
        /* Enter / Shift+Enter 都可能是换行(不同版本绑定不同): 一律打标记。
           若它是"发送", 文本会被清空, 重锚定同样安全。 */
        if (ev.key === 'Enter') newlinePending = true
        if (keyMatches(ev, keyConfig.dismiss)) {
          recalcSoon()
          if (ghostEl !== null && ghostEl.style.display !== 'none') {
            /* 回合建议有多条: Esc = 换下一条 */
            if (turnGhostAt >= 0 && cycleTurnSuggestion()) { ev.preventDefault(); return }
            /* 模型候选有多个: Esc = 换下一个; 最后一个之后才隐藏 */
            if (cycleLlmCandidate()) { ev.preventDefault(); return }
            suppressEscape = true
            round = null
            llmCand = null
            hideNow()
            ev.preventDefault()  /* 虚影可见时 Escape 只消虚影, 不冒泡给宿主 */
          }
          return
        }
        if (keyMatches(ev, keyConfig.accept)) {
          recalcNow() /* 同步刷新候选状态 */
          const model = buildTextModel(ed)
          /* 决策顺序 = 屏幕上正在显示什么。之前先判"轮次存续", 导致接受后
             新出现的预测被跳过、Tab 落到宿主默认处理(焦点被切走)。 */
          const turnTextTab = turnGhostAt >= 0 ? currentTurnText() : null
          const visibleLlmTab = llmCand !== null && llmCand.at === lastCaretOffset ? currentLlmText() : null
          console.debug('[super-vibe-bot] tab', JSON.stringify({
            caret: lastCaretOffset,
            turn: turnTextTab === null ? null : turnTextTab.slice(0, 20),
            llm: visibleLlmTab === null ? null : visibleLlmTab.slice(0, 20),
            local: lastCands.length,
            round: round === null ? null : { index: round.index, len: round.list.length, end: round.end },
          }))
          if (turnTextTab !== null) {
            ev.preventDefault()
            ev.stopPropagation()
            acceptTurnSuggestion(model)
            return
          }
          if (visibleLlmTab !== null) {
            ev.preventDefault()
            ev.stopPropagation()
            acceptLlmCand(model)
            return
          }
          /* 先处理"轮次切换": 接受后继续 Tab 应该替换成下一条, 而不是再追加一次 */
          if (roundIntactNow(model) && round !== null && round.list.length >= 2) {
            ev.preventDefault()
            ev.stopPropagation()
            applyTabCycle()
            return
          }
          if (lastCands.length > 0 && lastCaretOffset >= 0) {
            ev.preventDefault()
            ev.stopPropagation()
            acceptAt(model, lastCands, 0, lastCaretOffset, lastCaretOffset, null)
            return
          }
          return /* 屏幕上没有任何可接受内容: Tab 放行给宿主 */
        }
        if (ev.key === 'ArrowRight') {
          if (ev.shiftKey || ev.ctrlKey || ev.metaKey || ev.altKey) return
          if (lastCaretOffset !== lastTotal || lastTotal <= 0) return
          if (lastCands.length === 0 && (llmCand === null || llmCand.at !== lastCaretOffset)) return
          ev.preventDefault()
          /* caret 在文本末尾且有候选: 接受当前候选 */
          const model = buildTextModel(ed)
          if (lastCaretOffset >= 0) {
            const prior = roundIntactNow(model) ? round : null
            const visibleLlm = llmCand !== null && llmCand.at === lastCaretOffset ? currentLlmText() : null
            const llmReady = visibleLlm !== null
            const llmLonger = llmReady /* 统一档: 模型结果优先 */
            if (lastCands.length !== 0 && !llmLonger) acceptAt(model, lastCands, 0, lastCaretOffset, lastCaretOffset, prior)
            else if (llmReady) acceptLlmCand(model)
          }
          return
        }
        /* 其它键放行 */
      }

      /* ---- learning: Enter (doc keydown capture, pre-clear) + send-button mousedown ---- */

      function editorFullText() {
        try {
          if (ed === null) return ''
          const nodes = collectTextNodes(ed)
          let out = ''
          for (const node of nodes) out += node.data
          return out
        } catch (error) {
          void error
          return ''
        }
      }

      function onDocumentKeydownCapture(ev) {
        if (destroyed || ed === null) return
        if (ev.key !== 'Enter' || ev.shiftKey || ev.ctrlKey || ev.metaKey || ev.altKey) return
        if (ev.isComposing === true || editorComposing()) return
        if (ev.target !== ed) return
        /* Enter 场景在 keydown 同步读 —— 清空竞态之前 */
        learnFromText(editorFullText())
        round = null
      }

      function onDocumentMousedownCapture(ev) {
        if (destroyed || ed === null) return
        let target = ev.target
        if (target === null || typeof target !== 'object') return
        if (typeof target.closest !== 'function') return
        try {
          const card = target.closest('[data-composer-card]')
          if (card === null || ed.closest('[data-composer-card]') !== card) return
          const sendHit = target.closest('button[type="submit"], [aria-label*="发送"], [aria-label*="send" i]')
          if (sendHit === null || !card.contains(sendHit)) return
        } catch (error) { void error; return }
        /* click/mousedown 场景在捕获阶段读 —— 清空竞态之前 */
        learnFromText(editorFullText())
        round = null
      }

      function onDocumentSelectionChange() {
        if (destroyed || ed === null) return
        let active = null
        try { active = document.activeElement } catch (error) { void error }
        if (active !== ed) return
        scheduleRecalc()
      }

      function onDocumentScrollCapture() {
        if (destroyed || ed === null) return
        scheduleRecalc() /* fixed 定位: 视口坐标随滚动重算 */
      }

      function onWindowResize() {
        if (destroyed) return
        scheduleRecalc()
      }

      /* ---- 回合结束后的三条建议(虚影呈现, 不用 chip) ---- */

      function currentTurnText() {
        if (!Array.isArray(turnSuggestions) || turnSuggestions.length === 0) return null
        const index = Math.min(Math.max(turnSuggestIndex, 0), turnSuggestions.length - 1)
        const text = turnSuggestions[index]
        return typeof text === 'string' && text.trim() !== '' ? text : null
      }

      function clearTurnSuggestions() {
        turnSuggestions = []
        turnSuggestIndex = 0
        turnGhostAt = -1
      }

      function acceptTurnSuggestion(model) {
        const text = currentTurnText()
        if (text === null || turnGhostAt < 0) return false
        const at = turnGhostAt
        if (insertRepeated(model, at, text, 'turn') === true) {
          clearTurnSuggestions()
          hideNow()
          return true
        }
        const ok = insertReplacing(model, at, at, text)
        if (!ok) return false
        /* 接受后仍可 Tab 切换到下一条: 用 round 承载整组建议 */
        round = {
          list: turnSuggestions.map((item) => ({ insert: item })),
          index: Math.min(Math.max(turnSuggestIndex, 0), turnSuggestions.length - 1),
          start: at,
          end: at + text.length,
          inserted: text,
        }
        markAccepted(text, 'suggest')
        clearTurnSuggestions()
        suppressEscape = false
        recalcSoon()
        return true
      }

      function cycleTurnSuggestion() {
        if (!Array.isArray(turnSuggestions) || turnSuggestions.length < 2) return false
        turnSuggestIndex = (turnSuggestIndex + 1) % turnSuggestions.length
        recalcSoon()
        return true
      }

      function scheduleSuggest() {
        if (suggestTimer) { clearTimeout(suggestTimer); suggestTimer = 0 }
        suggestTimer = setTimeout(() => {
          suggestTimer = 0
          fireSuggest()
        }, 800)
      }

      function fireSuggest() {
        if (layerOn('suggest') !== true) return
        if (destroyed || ed === null) return
        if (!readModelEnabled()) return
        if (conversationRunning()) return
        const transcript = harvestTranscript()
        if (transcript.length < 2) return
        const key = transcript.map((item) => item.text.length).join(',')
        if (key === lastSuggestKey) return
        lastSuggestKey = key
        suggestDiag.lastRequestAt = Date.now()
        const seq = ++suggestSeq
        console.debug('[super-vibe-bot] suggest request', JSON.stringify({ transcript: transcript.length }))
        try {
          fetch(API_BASE + '/suggest', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              context: {
                transcript,
                sessionId: currentSessionId(),
                route: routeForRequest(),
                fallback: readFallbackEnabled() ? 'same-provider' : 'none',
              },
            }),
          }).then((resp) => {
            if (!resp.ok) throw new Error('HTTP ' + resp.status)
            return resp.json()
          }).then((body) => {
            if (seq !== suggestSeq || destroyed) return
            if (body === null || typeof body !== 'object' || body.ok !== true) return
            const data = body.data !== null && typeof body.data === 'object' ? body.data : {}
            const list = Array.isArray(data.suggestions)
              ? data.suggestions.filter((item) => typeof item === 'string' && item.trim() !== '')
              : []
            suggestDiag.lastOk = true
            suggestDiag.lastCount = list.length
            suggestDiag.lastError = ''
            console.debug('[super-vibe-bot] suggest ok', JSON.stringify({ count: list.length }))
            if (list.length === 0) { clearTurnSuggestions(); return }
            turnSuggestions = list.slice(0, 3)
            turnSuggestIndex = 0
            recalcSoon() /* 直接以虚影显示, 不做 chip */
          }).catch((error) => {
            suggestDiag.lastOk = false
            suggestDiag.lastError = error instanceof Error ? error.message : String(error)
            console.debug('[super-vibe-bot] suggest failed', suggestDiag.lastError)
          })
        } catch (error) {
          void error
        }
      }
      suggestManualRef = () => {
        lastSuggestKey = ''
        fireSuggest()
      }
      dumpStateRef = dumpState


      /* ---- wiring ---- */

      function arm() {
        document.addEventListener('keydown', onDocumentKeydownCapture, true)
        document.addEventListener('mousedown', onDocumentMousedownCapture, true)
        document.addEventListener('selectionchange', onDocumentSelectionChange, false)
        document.addEventListener('scroll', onDocumentScrollCapture, true)
        window.addEventListener('resize', onWindowResize, false)
        window.addEventListener(NS + ':dicts', onWindowDicts, false)

        try {
          mutationObserver = new MutationObserver(() => { scheduleRescan() })
          mutationObserver.observe(document.documentElement, { childList: true, subtree: true })
        } catch (error) {
          mutationObserver = null
        }
        try {
          if (typeof ResizeObserver === 'function') {
            resizeObserver = new ResizeObserver(() => {
              if (destroyed) return
              scheduleRecalc()
            })
          }
        } catch (error) {
          resizeObserver = null
        }

        rescanNow()
        /* 回合结束检测: 不看宿主的 running 属性(不同版本落点不同),
           而是看对话内容的签名是否连续两个周期稳定 —— 流式输出时会一直变,
           停下来就稳定, 此时触发一次建议。 */
        let lastSig = ''
        let stableSig = ''
        suggestWatch = setInterval(() => {
          if (destroyed) return
          const running = conversationRunning()
          const transcript = harvestTranscript()
          if (transcript.length === 0) return
          const tail = transcript[transcript.length - 1]
          const sig = String(transcript.length) + ':' + String(tail.text.length)
          if (running) { lastSig = sig; stableSig = ''; return }
          if (sig !== lastSig) { lastSig = sig; return }
          if (sig !== stableSig) {
            stableSig = sig
            suggestDiag.lastTrigger = sig
            scheduleSuggest()
          }
        }, 1200)
      }

      function disarm() {
        destroyed = true
        cancelPredict()
        document.removeEventListener('keydown', onDocumentKeydownCapture, true)
        document.removeEventListener('mousedown', onDocumentMousedownCapture, true)
        document.removeEventListener('selectionchange', onDocumentSelectionChange, false)
        document.removeEventListener('scroll', onDocumentScrollCapture, true)
        window.removeEventListener('resize', onWindowResize, false)
        window.removeEventListener(NS + ':dicts', onWindowDicts, false)
        if (mutationObserver !== null) { try { mutationObserver.disconnect() } catch (e) { void e } mutationObserver = null }
        if (recalcTimer) { clearTimeout(recalcTimer); recalcTimer = 0 }
        if (rescanTimer) { clearTimeout(rescanTimer); rescanTimer = 0 }
        if (suggestTimer) { clearTimeout(suggestTimer); suggestTimer = 0 }
        if (suggestWatch) { clearInterval(suggestWatch); suggestWatch = 0 }
        /* pending 节流写入立刻落地, 学习与飞轮数据不丢 */
        flushLearnedWrite()
        try { localStorage.setItem(LS_LEARNED, JSON.stringify(learnedStore)) } catch (e) { void e }
        if (acceptedWriteTimer) { clearTimeout(acceptedWriteTimer); acceptedWriteTimer = 0 }
        try { localStorage.setItem(LS_ACCEPTED, JSON.stringify(acceptedStore)) } catch (e) { void e }
      }

      arm()
      return () => {
        disarm()
        detach()
      }
    }

    /* ======================================================================
       Mount: one overlay seat through ui-slots (same inject pattern as
       dsh-ide-git's conversation.input.left pill).
       ====================================================================== */

    function apply(ctx) {
      /* 宿主快捷键服务: 只读, 用于设置页里的冲突检测 */
      try {
        ctx.inject(['shortcuts'], (shortcutCtx) => {
          let service = null
          try { service = shortcutCtx.shortcuts } catch (error) { void error }
          if ((service === null || service === undefined) && typeof shortcutCtx.get === 'function') {
            try { service = shortcutCtx.get('shortcuts') } catch (error) { void error }
          }
          if (service !== null && service !== undefined && typeof service.describeBinding === 'function') shortcutsRef = service
        })
      } catch (error) {
        void error
      }
      ctx.inject(['slots'], (slotCtx) => {
        const slots = slotCtx.get('slots')
        if (slots === undefined || slots === null || typeof slots.inject !== 'function'
          || typeof slots.register !== 'function') return
        /* effect() lives on the injected slotCtx scope (see dsh-ide-git). */
        const offOverlay = () => slots.inject('conversation.input.overlay', () => slots.register(
          { name: 'conversation.input.overlay', id: 'ghost-text', order: 50, locale: NS },
          GhostLayer,
        ))
        /* 设置卡片: 挂到插件详情页(plugins.bundle.config, key = 包名) */
        const offCard = () => slots.inject('plugins.bundle.config', () => slots.register(
          { name: 'plugins.bundle.config', key: SETTINGS_KEY, locale: NS },
          GhostSettingsCard,
        ))
        if (typeof slotCtx.effect === 'function') {
          slotCtx.effect(() => {
            const offA = offOverlay()
            const offB = offCard()
            return () => {
              try { offA() } catch (error) { void error }
              try { offB() } catch (error) { void error }
            }
          }, 'super-vibe-bot: slots')
        } else {
          try { offOverlay() } catch (error) { console.warn('[super-vibe-bot] overlay seat registration failed: ' + messageOf(error)) }
          try { offCard() } catch (error) { console.warn('[super-vibe-bot] settings card registration failed: ' + messageOf(error)) }
        }
      })
    }

    /* ---- 个人词包导出/导入 (数据飞轮的个人层/社区层最小通道) ----
       控制台入口: window.__superVibeBot.exportPack() 下载 ghost-pack.json;
       importPack(fileOrJson) 合并 popularity/learned(计数取 max, 去重)。
       共享完整词库请把 pack 文件放进插件包的 packs/ 目录(服务端自动加载)。 */

    function exportPack() {
      try {
        const pack = {
          schemaVersion: 1,
          generator: NS,
          exportedAt: new Date().toISOString(),
          dicts: builtinDicts,
          popularity: acceptedStore,
          learned: learnedStore,
        }
        const blob = new Blob([JSON.stringify(pack, null, 2)], { type: 'application/json' })
        const url = URL.createObjectURL(blob)
        const link = document.createElement('a')
        link.href = url
        link.download = 'ghost-pack.json'
        document.body.appendChild(link)
        link.click()
        link.remove()
        setTimeout(() => { try { URL.revokeObjectURL(url) } catch (error) { void error } }, 2000)
        return true
      } catch (error) {
        void error
        return false
      }
    }

    async function importPack(source) {
      try {
        const text = typeof source === 'string' ? source : (source !== undefined && source !== null && typeof source.text === 'function' ? await source.text() : '')
        const pack = JSON.parse(text)
        if (pack === null || typeof pack !== 'object' || Array.isArray(pack)) return false
        const incomingPop = pack.popularity !== undefined && pack.popularity !== null && typeof pack.popularity === 'object' && !Array.isArray(pack.popularity) ? pack.popularity : {}
        for (const entry of Object.entries(incomingPop)) {
          const key = normalizeText(entry[0])
          if (key === '') continue
          const incoming = entry[1]
          if (incoming === null || typeof incoming !== 'object') continue
          const shown = Number(incoming.shown) || 0
          const accepted = Number(incoming.accepted) || 0
          const stat = acceptedStore[key]
          if (stat === undefined) acceptedStore[key] = { shown, accepted, layer: 'pack', last: 0 }
          else {
            stat.shown = Math.max(stat.shown, shown)
            stat.accepted = Math.max(stat.accepted, accepted)
          }
        }
        const incomingLearned = pack.learned !== undefined && pack.learned !== null && typeof pack.learned === 'object' && !Array.isArray(pack.learned) ? pack.learned : {}
        for (const entry of Object.entries(incomingLearned)) {
          const key = entry[0]
          const incoming = entry[1]
          if (typeof key !== 'string' || key === '' || incoming === null || typeof incoming !== 'object') continue
          const count = Number(incoming.count) || 0
          const last = Number(incoming.last) || 0
          const stat = learnedStore[key]
          if (stat === undefined) learnedStore[key] = { count, last }
          else {
            stat.count = Math.max(stat.count, count)
            stat.last = Math.max(stat.last, last)
          }
        }
        capAccepted(acceptedStore, ACCEPTED_CAP)
        capLearned(learnedStore, LEARNED_CAP)
        indexDirty = true
        saveAcceptedSoon()
        scheduleLearnedWrite()
        window.dispatchEvent(new Event(NS + ':dicts'))
        return true
      } catch (error) {
        void error
        return false
      }
    }

    /* 热更新会让本模块被再次执行: 必须允许重复定义,
       否则 configurable:false 的第二次 defineProperty 会抛 TypeError,
       整个 factory 失败、插件不挂载(表现: 什么都不显示, 服务端零请求)。 */
    const bridgeDescriptor = {
      configurable: true,
      get: () => ({
        exportPack,
        importPack,
        version: NS,
        diag: () => Object.assign({}, diagState, { harvest: harvestTranscriptFrom(typeof document === 'undefined' ? null : document) }),
        /* 手动触发一次建议(排查用): 会打印请求/返回日志 */
        suggestNow: () => {
          if (typeof suggestManualRef !== 'function') return 'not-mounted'
          try { suggestManualRef(); return true } catch (error) { return String(error) }
        },
        suggestDiag: () => Object.assign({}, suggestDiag),
        /* 运行时快照: 复现问题后调用它, 把结果发出来即可定位 */
        dump: () => (typeof dumpStateRef === 'function' ? dumpStateRef() : 'not-mounted'),
      }),
    }
    try {
      Object.defineProperty(window, '__superVibeBot', bridgeDescriptor)
    } catch (error) {
      void error
    }

    /* ======================================================================
       设置卡片 (plugins.bundle.config 插槽): 快捷键绑定 / 冲突检测 / 词库与来源
       ====================================================================== */

    const KEY_CHOICES = [
      { value: 'Tab', label: 'Tab' },
      { value: 'Ctrl+Space', label: 'Ctrl + 空格' },
      { value: 'ArrowRight', label: '→ (行尾)' },
      { value: 'Ctrl+Enter', label: 'Ctrl + Enter' },
    ]
    const DISMISS_CHOICES = [
      { value: 'Escape', label: 'Esc' },
      { value: 'Shift+Escape', label: 'Shift + Esc' },
    ]

    function loadKeyConfig() {
      const fallback = { accept: 'Tab', dismiss: 'Escape' }
      try {
        const raw = localStorage.getItem(LS_KEYS)
        if (!raw) return fallback
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object') return fallback
        const out = { accept: fallback.accept, dismiss: fallback.dismiss }
        if (KEY_CHOICES.some((item) => item.value === parsed.accept)) out.accept = parsed.accept
        if (DISMISS_CHOICES.some((item) => item.value === parsed.dismiss)) out.dismiss = parsed.dismiss
        return out
      } catch (error) {
        void error
        return fallback
      }
    }

    let keyConfig = loadKeyConfig()
    /* 宿主快捷键服务(可选): 用于冲突检测; 由 apply() 注入 */
    let shortcutsRef = null

    function saveKeyConfig(next) {
      keyConfig = next
      try { localStorage.setItem(LS_KEYS, JSON.stringify(next)) } catch (error) { void error }
    }

    /* 每种词条一个开关。默认值按实测接受率决定: 个人词库/约束/模型开,
       暖色回合建议(0.8%)、方向轨迹(0%)、斜杠指令(0%) 默认关。 */
    const LAYER_DEFS = [
      { key: 'learned', label: '个人词库', hint: '你自己说过、被沉淀下来的词' },
      { key: 'constraints', label: '约束短语', hint: '提示词条款（如“先给方案再动手”）' },
      { key: 'nouns', label: '名词术语', hint: '串口调试、LVGL 这类专业名词' },
      { key: 'custom', label: '外部导入', hint: '设置页导入的词库文件' },
      { key: 'direction', label: '方向轨迹', hint: '技术栈的“下一站”建议' },
      { key: 'commands', label: '斜杠指令', hint: '/plan、/gcc 这类命令' },
      { key: 'llm', label: '模型整句预测', hint: '蓝色整句（消耗 token）' },
      { key: 'suggest', label: '回合建议', hint: '暖色下一步（消耗 token）' },
    ]
    const LAYER_DEFAULTS = { learned: true, constraints: true, nouns: true, custom: true, direction: false, commands: false, llm: true, suggest: false }

    /* 设置页选定的 provider/model; 未选则留空走服务端默认路由 */
    function loadRouteConfig() {
      try {
        const raw = localStorage.getItem(LS_ROUTE)
        if (!raw) return { provider: '', model: '' }
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object') return { provider: '', model: '' }
        return {
          provider: typeof parsed.provider === 'string' ? parsed.provider : '',
          model: typeof parsed.model === 'string' ? parsed.model : '',
        }
      } catch (error) {
        void error
        return { provider: '', model: '' }
      }
    }

    function saveRouteConfig(next) {
      try { localStorage.setItem(LS_ROUTE, JSON.stringify(next)) } catch (error) { void error }
    }

    /* 是否允许"同 provider 内换模型重试"。默认关闭: 用户不点头, 绝不多花一分钱。
       跨 provider 回退在服务端已被永久禁止, 这里只是同 provider 内的模型替换。 */
    function readFallbackEnabled() {
      try { return localStorage.getItem(LS_FALLBACK) === '1' } catch (error) { void error; return false }
    }

    function writeFallbackEnabled(on) {
      try { localStorage.setItem(LS_FALLBACK, on ? '1' : '0') } catch (error) { void error }
    }

    function loadLayerConfig() {
      const out = Object.assign({}, LAYER_DEFAULTS)
      try {
        const raw = localStorage.getItem(LS_LAYERS)
        if (raw !== null && raw !== '') {
          const parsed = JSON.parse(raw)
          if (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed) === false) {
            for (const def of LAYER_DEFS) {
              if (typeof parsed[def.key] === 'boolean') out[def.key] = parsed[def.key]
            }
          }
        }
      } catch (error) {
        void error
      }
      return out
    }

    let layerConfig = loadLayerConfig()

    function layerOn(key) {
      return layerConfig[key] !== false
    }

    function saveLayerConfig(next) {
      layerConfig = Object.assign({}, LAYER_DEFAULTS, next)
      try { localStorage.setItem(LS_LAYERS, JSON.stringify(layerConfig)) } catch (error) { void error }
      window.dispatchEvent(new Event(NS + ':dicts'))
    }

    function readModelEnabled() {
      try { return localStorage.getItem(LS_MODEL) !== '0' } catch (error) { void error; return true }
    }

    function writeModelEnabled(on) {
      try { localStorage.setItem(LS_MODEL, on ? '1' : '0') } catch (error) { void error }
    }

    /* 键位字符串 -> 事件匹配 */
    function keyMatches(ev, spec) {
      if (typeof spec !== 'string' || typeof ev.key !== 'string') return false
      const parts = spec.split('+')
      const key = parts[parts.length - 1]
      const needCtrl = parts.includes('Ctrl')
      const needShift = parts.includes('Shift')
      const needAlt = parts.includes('Alt')
      if (needCtrl !== (ev.ctrlKey === true)) return false
      if (needShift !== (ev.shiftKey === true)) return false
      if (needAlt !== (ev.altKey === true)) return false
      if (key === 'Space') return ev.key === ' ' || ev.key === 'Spacebar'
      return ev.key === key
    }

    /* 宿主的 binding 形状是 { code: 'Tab', modifiers: ['primary'|'shift'|'alt'] },
       'primary' 在 Windows 上即 Ctrl。把我们的键位字符串翻译成它。 */
    function specToBinding(spec) {
      const parts = String(spec).split('+')
      const key = parts[parts.length - 1]
      const modifiers = []
      if (parts.includes('Ctrl')) modifiers.push('primary')
      if (parts.includes('Shift')) modifiers.push('shift')
      if (parts.includes('Alt')) modifiers.push('alt')
      return { code: key === 'Ctrl' ? 'Tab' : key, modifiers }
    }

    /* 把内部的 inspect 方式收敛成"我用了哪些键"的可读描述 */
    function describeKeys(shortcuts, spec) {
      if (shortcuts === null || shortcuts === undefined || typeof shortcuts.describeBinding !== 'function') return null
      try {
        const result = shortcuts.describeBinding(specToBinding(spec))
        if (result === null || typeof result !== 'object') return null
        return {
          keys: Array.isArray(result.keys) ? result.keys : [],
          issue: typeof result.issue === 'string' ? result.issue : null,
          conflicts: Array.isArray(result.conflicts) ? result.conflicts : [],
        }
      } catch (error) {
        void error
        return null
      }
    }

    /* 设置卡片里的人话名字: provider id 对用户没意义, 但排查时还要能对上。 */
    const PROVIDER_LABEL = {
      'deepseek-official': 'DeepSeek 官方 API',
      'deepseek-account': 'DeepSeek 账号',
      'opencode-go': 'OpenCode Go 套餐',
      'deepseek-modlens': 'DeepSeek (modlens)',
      'modlens-deepseek-account': 'DeepSeek 账号 (modlens)',
      'modlens-opencode-go': 'OpenCode Go (modlens)',
    }
    const providerLabel = (id) => (typeof PROVIDER_LABEL[id] === 'string' ? PROVIDER_LABEL[id] : String(id))

    /* 设置卡片的主题修正(一次性样式表): 原生 <select> 的弹层默认按浅色渲染,
       深色主题下就是白底 + 继承来的浅色文字 —— 加 color-scheme 让 UA 按深色画。
       option 背景/文字一律走主题 token, 不写死任何颜色。 */
    let settingsStyleEl = null
    function ensureSettingsStyle() {
      if (typeof document === 'undefined' || document.head === null) return
      if (settingsStyleEl !== null && settingsStyleEl.isConnected === true) return
      try {
        const el = document.createElement('style')
        el.setAttribute('data-ghost-settings-style', '')
        el.textContent = [
          '[data-ghost-settings]{color:var(--dsw-alias-label-primary)}',
          '[data-ghost-settings] select,[data-ghost-settings] button,[data-ghost-settings] input{color-scheme:light}',
          'body[data-ds-dark-theme] [data-ghost-settings] select,body[data-ds-dark-theme] [data-ghost-settings] button,body[data-ds-dark-theme] [data-ghost-settings] input{color-scheme:dark}',
          '[data-ghost-settings] select option{background-color:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary)}',
          '[data-ghost-settings] select:focus-visible,[data-ghost-settings] button:focus-visible,[data-ghost-settings] input:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}',
        ].join('\n')
        document.head.appendChild(el)
        settingsStyleEl = el
      } catch (error) { void error }
    }

    function GhostSettingsCard(props) {
      const React2 = React
      const [tick, setTick] = React2.useState(0)
      const [query, setQuery] = React2.useState('')
      const [layer, setLayer] = React2.useState('all')
      const [routeSel, setRouteSel] = React2.useState(loadRouteConfig())
      const [catalog, setCatalog] = React2.useState({ providers: [], models: {} })
      const [testState, setTestState] = React2.useState('')
      const [metrics, setMetrics] = React2.useState({ events: [], totals: null })
      const fileRef = React2.useRef(null)
      const [, force] = React2.useState(0)

      React2.useEffect(() => {
        const bump = () => setTick((value) => value + 1)
        window.addEventListener(NS + ':dicts', bump)
        window.addEventListener('storage', bump)
        const timer = setInterval(bump, 2000)
        return () => {
          window.removeEventListener(NS + ':dicts', bump)
          window.removeEventListener('storage', bump)
          clearInterval(timer)
        }
      }, [])

      /* 拉取宿主可用的 provider/model 目录(设置页的模型选择用) */
      React2.useEffect(() => {
        let alive = true
        fetch(API_BASE + '/providers').then((resp) => resp.json()).then((body) => {
          if (alive !== true) return
          if (body === null || typeof body !== 'object' || body.ok !== true) return
          const data = body.data !== null && typeof body.data === 'object' ? body.data : {}
          setCatalog({
            providers: Array.isArray(data.providers) ? data.providers : [],
            models: data.models !== null && typeof data.models === 'object' ? data.models : {},
          })
        }).catch((error) => { void error })
        return () => { alive = false }
      }, [])

      /* 流量监控: 设置页打开期间每 2 秒拉一次(很轻, 一个 GET) */
      React2.useEffect(() => {
        let alive = true
        const pull = () => {
          fetch(API_BASE + '/metrics').then((resp) => resp.json()).then((body) => {
            if (alive !== true) return
            if (body === null || typeof body !== 'object' || body.ok !== true) return
            const data = body.data !== null && typeof body.data === 'object' ? body.data : {}
            setMetrics({
              events: Array.isArray(data.events) ? data.events : [],
              totals: data.totals !== null && typeof data.totals === 'object' ? data.totals : null,
            })
          }).catch((error) => { void error })
        }
        pull()
        const timer = setInterval(pull, 2000)
        return () => { alive = false; clearInterval(timer) }
      }, [])

      const rowStyle = { display: 'flex', alignItems: 'center', gap: '10px', padding: '6px 0', borderBottom: '1px solid var(--dsw-alias-border-l2)' }
      const muted = { color: 'var(--dsw-alias-label-tertiary)', fontSize: '12px' }
      const badge = { display: 'inline-block', padding: '1px 6px', borderRadius: '4px', fontSize: '11px', background: 'var(--dsw-alias-bg-module-platform)' }
      const sectionTitle = { margin: '14px 0 6px', fontWeight: 600, fontSize: '13px' }
      /* 原生控件一律用主题 token; 背景必须是实色 —— 半透明背景会让下拉弹层
         落到浏览器默认的浅色底上, 深色主题里就成了白底浅字。 */
      const selectStyle = { padding: '2px 6px', borderRadius: '4px', background: 'var(--dsw-alias-bg-module-platform)', color: 'var(--dsw-alias-label-primary)', border: '1px solid var(--dsw-alias-border-l2)' }

      const enabled = readEnabled()
      const modelOn = readModelEnabled()
      const shortcuts = shortcutsRef
      const acceptInfo = describeKeys(shortcuts, keyConfig.accept)
      const dismissInfo = describeKeys(shortcuts, keyConfig.dismiss)

      const dicts = builtinDicts
      const nouns = Array.isArray(dicts.nouns) ? dicts.nouns : []
      const constraints = Array.isArray(dicts.constraints) ? dicts.constraints : []
      const commands = Array.isArray(dicts.commands) ? dicts.commands : []
      const domains = dicts.directions !== undefined && dicts.directions !== null && Array.isArray(dicts.directions.domains) ? dicts.directions.domains : []
      const learnedKeys = Object.keys(learnedStore)
      const acceptedKeys = Object.keys(acceptedStore)
      /* 每层实测数据: 展示 / 接受 / 接受率(用于开关旁的决策依据) */
      const layerStats = {}
      for (const stat of Object.values(acceptedStore)) {
        if (stat === null || typeof stat !== 'object') continue
        const key = typeof stat.layer === 'string' ? stat.layer : 'unknown'
        const row = layerStats[key] || (layerStats[key] = { shown: 0, accepted: 0 })
        row.shown += Number(stat.shown) || 0
        row.accepted += Number(stat.accepted) || 0
      }

      const textOf = (entry) => (typeof entry === 'string' ? entry : (entry !== null && typeof entry === 'object' && typeof entry.text === 'string' ? entry.text : ''))
      const rows = []
      const pushRows = (list, source) => {
        for (const entry of list) {
          const text = textOf(entry)
          if (text === '') continue
          rows.push({ text, source })
        }
      }
      pushRows(nouns, '内置·名词')
      pushRows(constraints, '内置·约束')
      pushRows(commands, '内置·指令')
      for (const entry of customEntries) rows.push({ text: entry.text, source: '外部导入' })
      for (const key of learnedKeys) rows.push({ text: key, source: '个人学习' })
      const statsOf = (text) => acceptedStore[normalizeText(text)] || null
      const filter = layer === 'all' ? null : layer
      const q = query.trim().toLowerCase()
      const filtered = rows.filter((row) => {
        if (filter !== null && row.source.indexOf(filter) === -1) return false
        if (q === '') return true
        return row.text.toLowerCase().indexOf(q) !== -1
      }).slice(0, 300)

      ensureSettingsStyle()

      return E('div', { 'data-ghost-settings': '', style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
        E('div', { style: sectionTitle }, '快捷键'),
        E('div', { style: rowStyle },
          E('span', { style: { minWidth: '96px' } }, '接受补全'),
          E('select', {
            style: selectStyle,
            value: keyConfig.accept,
            onChange: (ev) => { saveKeyConfig(Object.assign({}, keyConfig, { accept: ev.target.value })); force((n) => n + 1) },
          }, KEY_CHOICES.map((choice) => E('option', { key: choice.value, value: choice.value }, choice.label))),
          acceptInfo === null
            ? E('span', { style: muted }, '宿主快捷键服务不可用, 无法检测冲突')
            : (acceptInfo.conflicts.length > 0
              ? E('span', { style: { ...muted, color: 'var(--dsw-alias-state-warn-label)' } }, '被占用: ' + acceptInfo.conflicts.join(', '))
              : E('span', { style: muted }, '未发现冲突')),
        ),
        E('div', { style: rowStyle },
          E('span', { style: { minWidth: '96px' } }, '取消/换候选'),
          E('select', {
            style: selectStyle,
            value: keyConfig.dismiss,
            onChange: (ev) => { saveKeyConfig(Object.assign({}, keyConfig, { dismiss: ev.target.value })); force((n) => n + 1) },
          }, DISMISS_CHOICES.map((choice) => E('option', { key: choice.value, value: choice.value }, choice.label))),
          dismissInfo === null
            ? E('span', { style: muted }, '—')
            : (dismissInfo.conflicts.length > 0
              ? E('span', { style: { ...muted, color: 'var(--dsw-alias-state-warn-label)' } }, '被占用: ' + dismissInfo.conflicts.join(', '))
              : E('span', { style: muted }, '未发现冲突')),
        ),
        E('div', { style: { ...muted, marginTop: '4px' } }, '说明: 输入框内的 Tab / Esc 由插件接管; 若与宿主命令冲突会在此提示, 换一个键即可。'),

        E('div', { style: sectionTitle }, '模型'),
        E('div', { style: rowStyle },
          E('span', { style: { minWidth: '96px' } }, '预测模型'),
          E('select', {
            style: selectStyle,
            value: routeSel.provider,
            onChange: (ev) => {
              const provider = ev.target.value
              const next = { provider, model: '' }
              saveRouteConfig(next)
              setRouteSel(next)
            },
          },
            E('option', { value: '' }, '自动（默认路由）'),
            catalog.providers.map((provider) => E('option', { key: provider, value: provider }, providerLabel(provider))),
          ),
          E('select', {
            style: selectStyle,
            value: routeSel.model,
            disabled: routeSel.provider === '',
            onChange: (ev) => {
              const next = { provider: routeSel.provider, model: ev.target.value }
              saveRouteConfig(next)
              setRouteSel(next)
            },
          },
            E('option', { value: '' }, routeSel.provider === '' ? '—' : '自动'),
            (catalog.models[routeSel.provider] || []).map((model) => E('option', { key: model, value: model }, model)),
          ),
          E('button', {
            type: 'button',
            style: { ...selectStyle, cursor: 'pointer' },
            onClick: () => {
              if (routeSel.provider === '' || routeSel.model === '') { setTestState('请先选 provider 与模型'); return }
              setTestState('测试中…')
              fetch(API_BASE + '/probe', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ variant: 'prepare-session', prompt: '用一句中文打个招呼', route: routeSel, sessionId: currentSessionId() }),
              }).then((resp) => resp.json()).then((body) => {
                const first = body !== null && typeof body === 'object' && body.data !== null && typeof body.data === 'object' && Array.isArray(body.data.results) ? body.data.results[0] : null
                if (first === null) { setTestState('测试失败: 无结果'); return }
                if (typeof first.error === 'string' && first.error !== '') { setTestState('失败: ' + first.error.slice(0, 80)); return }
                const text = typeof first.text === 'string' && first.text !== '' ? first.text : '(空响应)'
                setTestState('OK: ' + text.slice(0, 60))
              }).catch((error) => { setTestState('失败: ' + (error && error.message ? error.message : String(error))) })
            },
          }, '测试'),
        ),
        E('div', { style: { ...muted, marginTop: '2px' } },
          routeSel.provider === ''
            ? '当前: 自动（默认路由：优先 OpenCode Go 套餐，取其中的 flash 模型；不可用时自动回落）'
            : ('当前: ' + providerLabel(routeSel.provider) + '（' + routeSel.provider + '） / ' + (routeSel.model === '' ? '自动' : routeSel.model))),
        E('div', { style: { ...muted, marginTop: '2px' } },
          '本对话用的是 DeepSeek 官方 API / deepseek-flash；想让补全固定走同一个模型，就选这两项，然后点「测试」确认。'),
        E('div', { style: { ...muted, minHeight: '16px' } }, testState),

        E('div', { style: sectionTitle }, '词条类型（每种一个开关）'),
        LAYER_DEFS.map((def) => {
          const stat = layerStats[def.key]
          const rate = stat !== undefined && stat.shown > 0 ? Math.round((stat.accepted / stat.shown) * 100) : null
          return E('div', { key: def.key, style: rowStyle },
            E('label', { style: { display: 'flex', gap: '8px', alignItems: 'center', minWidth: '200px' } },
              E('input', {
                type: 'checkbox',
                checked: layerOn(def.key),
                onChange: (ev) => {
                  const next = Object.assign({}, layerConfig)
                  next[def.key] = ev.target.checked
                  saveLayerConfig(next)
                  force((n) => n + 1)
                },
              }),
              def.label,
            ),
            E('span', { style: { ...muted, flex: 1 } }, def.hint),
            E('span', { style: { ...muted, minWidth: '150px', textAlign: 'right' } },
              stat === undefined || stat.shown === 0
                ? '暂无数据'
                : ('展示 ' + stat.shown + ' / 接受 ' + stat.accepted + (rate === null ? '' : ' · ' + rate + '%')),
            ),
          )
        }),
        E('div', { style: { ...muted, marginTop: '4px', lineHeight: '1.6' } },
          '默认值按实测接受率设定：个人词库(36%)、约束短语(27%)、模型整句(19%) 开启；',
          E('br'),
          '回合建议(0.8%)、方向轨迹(0%)、斜杠指令(0%) 默认关闭——它们的模型调用很贵，但几乎没人接受。',
        ),

        E('div', { style: sectionTitle }, '显示优先级'),
        E('div', { style: { ...muted, lineHeight: '1.8' } },
          '1. 宿主菜单 / 弹窗（斜杠菜单、命令弹窗、审批框）—— 最高，虚影自动让位',
          E('br'),
          '2. 输入法组合态 —— 虚影隐藏，Tab 不被拦截',
          E('br'),
          '3. 输入框为空 → 回合建议（暖色）；输入框有内容 → 只有模型预测（蓝色）',
          E('br'),
          '   词库命中的候选不再单独显示，而是作为「参考约束」喂给模型，由模型统一输出',
          E('br'),
          '4. Placeholder —— 虚影出现时自动隐藏，虚影消失后恢复',
        ),

        /* 回退开关: 默认关闭。跨 provider 回退在服务端永久禁止。 */
        E('div', { style: rowStyle },
          E('label', { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
            E('input', {
              type: 'checkbox',
              checked: readFallbackEnabled(),
              onChange: (ev) => { writeFallbackEnabled(ev.target.checked); force((n) => n + 1) },
            }),
            '允许失败时自动换用同一 provider 内的其它模型',
          ),
        ),
        E('div', { style: { ...muted, marginTop: '2px', lineHeight: '1.6' } },
          '默认关闭：只调用你选定的那一个模型，失败就不显示预测，绝不会动别的官方通道。',
          E('br'),
          '跨 provider 回退已永久禁止（不会自动切到原厂账号/API 计费）。',
        ),

        E('div', { style: sectionTitle }, '开关'),
        E('div', { style: rowStyle },
          E('label', { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
            E('input', {
              type: 'checkbox',
              checked: enabled,
              onChange: (ev) => { try { localStorage.setItem(LS_ENABLED, ev.target.checked ? '1' : '0') } catch (error) { void error } window.dispatchEvent(new Event(NS + ':dicts')); force((n) => n + 1) },
            }),
            '启用幽灵补全',
          ),
        ),
        E('div', { style: rowStyle },
          E('label', { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
            E('input', {
              type: 'checkbox',
              checked: modelOn,
              onChange: (ev) => { writeModelEnabled(ev.target.checked); force((n) => n + 1) },
            }),
            '启用模型预测(整句)',
          ),
        ),

        E('div', { style: sectionTitle }, '流量监控'),
        E('div', { style: { ...muted, display: 'flex', gap: '8px', flexWrap: 'wrap' } },
          E('span', { style: badge }, '请求 ' + (metrics.totals === null ? 0 : (metrics.totals.count || 0))),
          E('span', { style: badge }, '输入 ' + (metrics.totals === null ? 0 : (metrics.totals.inputTokens || 0)) + ' tok'),
          E('span', { style: badge }, '输出 ' + (metrics.totals === null ? 0 : (metrics.totals.outputTokens || 0)) + ' tok'),
          E('span', { style: badge }, '平均 ' + (metrics.totals === null ? 0 : (metrics.totals.avgMs || 0)) + ' ms'),
        ),
        E('div', { style: { maxHeight: '190px', overflowY: 'auto', marginTop: '6px', fontSize: '12px' } },
          metrics.events.length === 0
            ? E('div', { style: muted }, '还没有请求记录 —— 在输入框里打几个字、或等一轮对话，就会出现在这里')
            : metrics.events.slice().reverse().slice(0, 14).map((event, index) => E('div', {
              key: String(event.seq === undefined ? index : event.seq),
              style: { display: 'flex', gap: '8px', alignItems: 'center', padding: '2px 0' },
            },
              E('span', { style: { ...badge, minWidth: '46px', textAlign: 'center' } }, event.kind === 'suggest' ? '建议' : '预测'),
              E('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                String(event.provider || '') + '/' + String(event.model || '')),
              E('span', { style: { width: '62px', textAlign: 'right' } }, String(event.ms || 0) + ' ms'),
              E('span', { style: { width: '92px', textAlign: 'right' } },
                String(event.inputTokens || 0) + ' / ' + String(event.outputTokens || 0) + ' tok'),
              E('span', {
                style: { width: '18px', textAlign: 'center', color: event.ok === true ? 'inherit' : 'var(--dsw-alias-state-warn-label)' },
              }, event.ok === true ? '✓' : '✗'),
            )),
        ),
        E('div', { style: { ...muted, marginTop: '2px' } },
          '只统计本插件发起的模型调用（预测 / 回合建议），保留最近 50 条；输入/输出为 token 数，耗时为服务端到完成的时间。'),
        '',
        E('div', { style: sectionTitle }, '词库概览'),
        E('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '8px', ...muted } },
          E('span', { style: badge }, '名词 ' + nouns.length),
          E('span', { style: badge }, '约束 ' + constraints.length),
          E('span', { style: badge }, '指令 ' + commands.length),
          E('span', { style: badge }, '方向轨迹 ' + domains.length + ' 个领域'),
          E('span', { style: badge }, '个人学习 ' + learnedKeys.length),
          E('span', { style: badge }, '接受统计 ' + acceptedKeys.length),
          E('span', { style: badge }, '外部导入 ' + customEntries.length),
        ),
        E('div', { style: { ...muted, marginTop: '6px' } },
          '来源: 内置词库(assets/builtin-dicts.json) · 个人学习(你发送过的消息自动沉淀) · 社区包(package/packs/*.json) · 方向层(内置轨迹的下一站建议)',
        ),

        E('div', { style: sectionTitle }, '外部词库'),
        E('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
          E('input', {
            type: 'file',
            accept: '.json,.txt,.md,.csv,application/json,text/plain',
            ref: fileRef,
            style: { display: 'none' },
            onChange: (ev) => {
              const input = ev.target
              const file = input.files && input.files[0]
              if (!file) return
              file.text().then((raw) => {
                const parsed = parseImportText(raw, file.name)
                if (parsed.length === 0) { setTestState('导入失败: 文件里没有可用词条'); return }
                const merged = customEntries.slice()
                const seen = new Set(merged.map((entry) => normalizeText(entry.text)))
                for (const item of parsed) {
                  const key = normalizeText(item.text)
                  if (seen.has(key)) continue
                  seen.add(key)
                  merged.push(item)
                }
                saveCustomEntries(merged.slice(0, 2000))
                window.dispatchEvent(new Event(NS + ':dicts'))
                setTestState('已导入 ' + parsed.length + ' 条, 当前外部词库共 ' + merged.length + ' 条')
                input.value = ''
              }).catch((error) => {
                setTestState('读取文件失败: ' + (error && error.message ? error.message : String(error)))
                input.value = ''
              })
            },
          }),
          E('button', {
            type: 'button',
            style: { ...selectStyle, cursor: 'pointer' },
            onClick: () => { if (fileRef.current) fileRef.current.click() },
          }, '导入词库文件'),
          E('button', {
            type: 'button',
            style: { ...selectStyle, cursor: 'pointer' },
            onClick: () => {
              saveCustomEntries([])
              window.dispatchEvent(new Event(NS + ':dicts'))
              setTestState('已清空外部词库')
            },
          }, '清空'),
          E('span', { style: muted }, '当前 ' + customEntries.length + ' 条'),
        ),
        E('div', { style: { ...muted, marginTop: '4px' } }, '支持 .txt / .md（每行一条，可用 # 注释）、.csv（取第一列）、.json（字符串数组 / {nouns,constraints,commands} / ghost-pack）。导入的词条与内置词库同级参与补全，可用上方搜索框查看与来源筛选。'),

        E('div', { style: sectionTitle }, '词库与预测词来源'),
        E('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
          E('input', {
            placeholder: '搜索词条…',
            value: query,
            onChange: (ev) => setQuery(ev.target.value),
            style: { ...selectStyle, minWidth: '200px', padding: '4px 8px' },
          }),
          E('select', { style: selectStyle, value: layer, onChange: (ev) => setLayer(ev.target.value) },
            E('option', { value: 'all' }, '全部来源'),
            E('option', { value: '内置·名词' }, '内置·名词'),
            E('option', { value: '内置·约束' }, '内置·约束'),
            E('option', { value: '内置·指令' }, '内置·指令'),
            E('option', { value: '个人学习' }, '个人学习'),
            E('option', { value: '外部导入' }, '外部导入'),
          ),
          E('span', { style: muted }, '匹配 ' + filtered.length + ' 条'),
        ),
        E('div', { style: { maxHeight: '260px', overflowY: 'auto', marginTop: '6px' } },
          filtered.length === 0
            ? E('div', { style: muted }, '没有匹配的词条')
            : filtered.map((row, index) => {
              const stat = statsOf(row.text)
              return E('div', { key: row.text + ':' + index, style: { display: 'flex', gap: '8px', alignItems: 'center', padding: '3px 0', fontSize: '12px' } },
                E('span', { style: { ...badge, minWidth: '74px', textAlign: 'center' } }, row.source),
                E('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, row.text),
                stat === null
                  ? E('span', { style: muted }, '—')
                  : E('span', { style: muted }, '见' + stat.shown + ' / 收' + stat.accepted),
              )
            }),
        ),
      )
    }

    return { name: NS, inject: [], apply }
  },
})
