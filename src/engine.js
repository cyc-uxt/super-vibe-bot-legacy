/**
 * dsh-ghost-completion — pure completion engine (Node, no DOM).
 *
 * This module is deliberately free of browser/DOM dependencies so the Node
 * test suite (tests/engine.test.mjs) can exercise the exact matching rules the
 * browser half (src/client.js, where the same algorithms are inlined because
 * the DSH client graph may not resolve sibling files from there) relies on.
 *
 * Three builtin dictionary layers, matched against the token in front of the
 * caret:
 *   commands     — slash instructions ("/build-cmake …"), searched EXCLUSIVELY
 *                  when the typed token is a bare "/"
 *   constraints  — prompt-writing constraint phrases
 *   nouns        — general work-domain nouns
 * plus a fourth pseudo-layer "learned" built from the user's own sent
 * messages; learned entries always outrank the builtin layers.
 */

/* The CJK ideograph ranges used everywhere below: U+3007 (ideographic zero),
   U+3400-U+4DBF (Extension A) and U+4E00-U+9FFF (URO). */
const CJK_SEGMENT_RE = /[\u3007\u3400-\u4dbf\u4e00-\u9fff]+/g
const CJK_TAIL_RE = /[\u3007\u3400-\u4dbf\u4e00-\u9fff]+$/
const ASCII_TOKEN_RE = /[\w/]+$/

export const LAYERS = ['learned', 'commands', 'constraints', 'nouns']

const LAYER_WEIGHT = { learned: 0, commands: 1, constraints: 2, nouns: 3 }

/** Case folding: lower-casing is the only normalization matching needs. */
export function normalizeText(s) {
  return String(s === undefined || s === null ? '' : s).toLowerCase()
}

/**
 * Tokenize a sent message for the learning store.
 *
 *  - CJK runs: a whole run of length 2..12 is kept; runs of length 3..8 are
 *    additionally split into overlapping 2-grams so frequent short phrases
 *    settle into the learned layer too. Runs longer than 12 chars (raw text
 *    blobs, not phrases) are ignored; lone CJK characters are noise, ignored.
 *  - ASCII words: /[\w/]+/ — a leading "/" is preserved so slash instructions
 *    the user actually typed can be learned. A lone "/" is not a token.
 *
 * Returns the tokens in first-occurrence order, 同条去重.
 */
export function tokenizeForLearning(text) {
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

/**
 * Merge the builtin dictionary { nouns, constraints, commands } with a learned
 * store { text: { count, last } } into one candidate list.
 *
 *  - Builtin entries may be plain strings or objects shaped { text, ... }
 *    (the shipped assets/builtin-dicts.json uses annotated objects; only
 *    .text is indexed).
 *  - Dedupe is by normalizeText(text); the learned layer wins, so a builtin
 *    entry the user already has history for appears exactly once, as learned.
 *  - Returns [{ text, layer, weight, count, last }]; final ranking happens in
 *    complete().
 */
export function buildIndex(builtin, learned) {
  const out = []
  const seen = new Set()
  const learnObj = learned !== undefined && learned !== null && typeof learned === 'object' && !Array.isArray(learned)
    ? learned
    : {}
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
  const base = builtin !== undefined && builtin !== null && typeof builtin === 'object' && !Array.isArray(builtin)
    ? builtin
    : {}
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

/** Longest common (already folded) prefix length of a and b. */
function commonPrefixLength(a, b) {
  const limit = Math.min(a.length, b.length)
  let i = 0
  while (i < limit && a[i] === b[i]) i++
  return i
}

/**
 * Locate the completion token in front of the caret.
 *
 *  - ASCII token: the trailing /[\w/]+/ run. When that run STARTS with "/"
 *    (i.e. the caret sits directly after a freshly typed slash whose slash is
 *    the token's first character), only the commands layer is searched.
 *  - CJK token: the consecutive ideograph run in front of the caret.
 *  - Anything else (empty caret, trailing whitespace, punctuation) -> null.
 *
 * Returns { token, start, commandOnly } — start indexes into `value`.
 */
export function locateToken(value, caret) {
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

/**
 * Match one candidate ({ text, layer, ... }) against a located token.
 * Returns { insert, kind } with kind 0 = 完全前缀(大小写不敏感),
 * kind 1 = anchored subsequence ("fuzzy"), or null when no match.
 *
 * insert is the candidate tail with the typed portion stripped: for a prefix
 * match the candidate text minus the common run with the typed token; for
 * fuzzy the candidate text after the greedy subsequence match (accepting
 * reproduces a continuation, not necessarily the exact candidate — fuzzy
 * candidates rank below exact prefixes and exist for per-layer depth).
 */
function matchCandidate(cand, token, commandOnly) {
  const normToken = normalizeText(token)
  const normCand = normalizeText(cand.text)
  if (normCand === '' || normToken === '') return null
  if (commandOnly && cand.layer !== 'commands') return null
  /* Off command mode the slash must be TYPED to open a command: a plain word
     like "serial" never grows into "/serial" and vice versa. */
  if (!commandOnly && normCand.charAt(0) === '/' && normToken.charAt(0) !== '/') return null
  /* Exact prefix (case-insensitive) — the honest path. */
  const lcp = commonPrefixLength(normToken, normCand)
  if (lcp === normToken.length) {
    const insert = cand.text.slice(lcp)
    return insert === '' ? null : { insert, kind: 0 }
  }
  /* Fuzzy tier: anchored greedy subsequence FROM the candidate start. The
     candidate's first character must equal the token's first character, so a
     one-character token degrades to plain prefix matching and never floods. */
  if (normCand.charCodeAt(0) !== normToken.charCodeAt(0)) return null
  let pos = 1
  for (let i = 1; i < normToken.length; i++) {
    const found = normCand.indexOf(normToken[i], pos)
    if (found === -1) return null
    pos = found + 1
  }
  if (pos >= normCand.length) return null /* greedy match consumed it all */
  return { insert: cand.text.slice(pos), kind: 1 }
}

/**
 * qualityBoost(result) — the flywheel's sort key, applied BETWEEN exactness
 * (kind) and the static tier weight:
 *
 *   accepted > 0   -> 1000 + accepted   (个人接受热度可以跨越层级冒泡)
 *   shown >= 8 且从未被接受 -> -1000     (反复展示却从不被选的条目沉底, 不删除)
 *   其他            -> 0
 */
function qualityBoost(result) {
  const accepted = result === undefined || result === null ? 0 : Number(result._accepted) || 0
  if (accepted > 0) return 1000 + Math.min(accepted, 100)
  const shown = result === undefined || result === null ? 0 : Number(result._shown) || 0
  return shown >= 8 ? -1000 : 0
}

/**
 * applyQuality(index, stats) — annotate candidates with personal acceptance
 * statistics so complete() can rank by the flywheel.
 *
 * index  candidates as produced by buildIndex()
 * stats  { [normalizedText]: { shown, accepted, layer, last } } — the accepted
 *        store from the browser (localStorage), passed through unchanged
 *
 * Returns a NEW candidate array with _accepted/_shown attached; the input is
 * never mutated.
 */
export function applyQuality(index, stats) {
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

/**
 * complete(index, text, caret) — the main entry.
 *
 * index   candidates as produced by buildIndex()
 * text    the textarea content (or any string)
 * caret   caret offset; defaults to the end of text
 *
 * Returns the sorted候选 list [{ insert, layer }] ready for ghost display and
 * TAB cycling:
 *   - the token in front of the caret drives matching; an empty/whitespace
 *     prefix answers []
 *   - exact prefix matches rank above fuzzy subsequence guesses
 *   - order inside a tier: 个人学习命中 > 层级(commands > constraints > nouns)
 *     > learned count(降序) > text 更短 > 字典序
 *   - per layer at most 5 candidates, at most 8 in total
 *   - candidates whose insert would be empty (already fully typed) are
 *     dropped — fully-typed candidates never ghost.
 */
export function complete(index, text, caret) {
  const value = typeof text === 'string' ? text : ''
  let at = caret === undefined || caret === null ? value.length : Number(caret)
  if (!Number.isFinite(at)) at = value.length
  at = Math.max(0, Math.min(Math.floor(at), value.length))
  const token = locateToken(value, at)
  if (token === null) return []
  const candList = Array.isArray(index) ? index : []
  const results = []
  const seenKey = new Set()
  for (const cand of candList) {
    if (cand === undefined || cand === null || typeof cand !== 'object' || typeof cand.text !== 'string' || cand.text === '') continue
    const m = matchCandidate(cand, token.token, token.commandOnly === true)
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
      /* 数据飞轮: applyQuality() 注入的个人接受/展示统计 */
      _accepted: cand._accepted === undefined ? 0 : Number(cand._accepted) || 0,
      _shown: cand._shown === undefined ? 0 : Number(cand._shown) || 0,
    })
  }
  /* sort: kind(完全前缀 > 子序列模糊)；个人接受热度(飞轮) > 层级；count；更短；字典序 */
  results.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind - b.kind
    const boostA = qualityBoost(a)
    const boostB = qualityBoost(b)
    if (boostA !== boostB) return boostB - boostA
    if (a.weight !== b.weight) return a.weight - b.weight
    if (a.count !== b.count) return b.count - a.count
    if (a.text.length !== b.text.length) return a.text.length - b.text.length
    return a.text < b.text ? -1 : (a.text > b.text ? 1 : 0)
  })
  /* caps: ≤5 per layer, ≤8 in total, taken in the sorted order TAB cycles */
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

/**
 * detectDirection(directions, tokens) — session-aware direction detection.
 *
 * directions  the `directions` object from builtin-dicts.json
 *             ({ openingHints, domains: [{ id, name, signals, stages }] })
 * tokens      iterable of the session's tokens (user-typed words/phrases,
 *             lowercase not required — matching normalizes both sides)
 *
 * The domain with the most signal hits wins. Inside it, the FURTHEST stage
 * whose keywords hit any token marks progress; `nextStage` is the trajectory's
 * next station (the "下一站" the user is likely heading to). Returns null when
 * nothing matches.
 */
export function detectDirection(directions, tokens) {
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

/**
 * directionCandidates(directions, tokens, sendCount) — the per-session extra
 * candidate rows the direction layer contributes on top of the static tiers.
 *
 *   sendCount <= 0  (新窗口)  -> the opening priors: role-setting / background
 *                               constraints users typically open with
 *   otherwise                -> the detected trajectory's NEXT-stage suggestions
 *                               ("写完外设代码 → 你大概率想要屏幕/LVGL")
 *
 * Returns [{ text, layer: 'direction', weight }] — weight 1 = commands tier,
 * so these outrank constraints/nouns but never learned hits. Empty when no
 * direction applies.
 */
/**
 * parseExternalWordlist(raw, fileName) — 解析用户自己整理的提示词文件。
 *
 * 支持:
 *   .txt / .md   每行一条, # 与 // 开头为注释
 *   .csv         取第一列
 *   .json        字符串数组 / {nouns,constraints,commands} / ghost-pack({dicts:{...}})
 *
 * 返回 [{ text, layer, source }]; 同文件内按 normalizeText 去重, 空行与超长行丢弃。
 * (浏览器半有一份行为一致的内联实现, 这里供测试与打包)
 */
export function parseExternalWordlist(raw, fileName) {
  const out = []
  const seen = new Set()
  const source = 'import:' + String(fileName === undefined || fileName === null ? 'file' : fileName).slice(0, 40)
  const push = (text, layer) => {
    if (typeof text !== 'string') return
    const value = text.trim().replace(/^[-*•]\s*/, '')
    if (value === '' || value.length > 120) return
    const key = normalizeText(value)
    if (seen.has(key)) return
    seen.add(key)
    out.push({ text: value, layer: typeof layer === 'string' && layer !== '' ? layer : 'custom', source })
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
        const dicts = parsed.dicts !== null && parsed.dicts !== undefined && typeof parsed.dicts === 'object' ? parsed.dicts : parsed
        for (const layer of ['nouns', 'constraints', 'commands']) {
          if (!Array.isArray(dicts[layer])) continue
          for (const item of dicts[layer]) {
            push(typeof item === 'string' ? item : (item !== null && typeof item === 'object' && typeof item.text === 'string' ? item.text : ''), layer)
          }
        }
        if (Array.isArray(parsed.entries)) {
          for (const item of parsed.entries) push(typeof item === 'string' ? item : (item !== null && typeof item === 'object' && typeof item.text === 'string' ? item.text : ''))
        }
        if (out.length > 0) return out
      }
    } catch (error) {
      void error /* 不是合法 JSON: 退化成逐行 */
    }
  }
  for (const line of trimmed.split(/\r?\n/)) {
    const text = line.trim()
    if (text === '' || text.startsWith('#') || text.startsWith('//')) continue
    push(text.split(',')[0])
  }
  return out
}

export function directionCandidates(directions, tokens, sendCount) {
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
  const direction = detectDirection(directions, tokens)
  if (direction === null) return []
  const stage = direction.nextStage !== null && direction.nextStage !== undefined ? direction.nextStage : direction.stage
  if (stage !== null && stage !== undefined && Array.isArray(stage.suggest)) pushAll(stage.suggest)
  return out
}
