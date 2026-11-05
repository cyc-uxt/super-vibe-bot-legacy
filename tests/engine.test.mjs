/**
 * dsh-ghost-completion — engine tests (node:test, no DOM).
 *
 * Covers the contract the browser half relies on:
 *   tokenizeForLearning (mixed CJK/ASCII, slash instructions, oversize runs)
 *   buildIndex          (learned-wins dedupe, assets-shaped entries)
 *   complete            (ASCII/CJK prefix, case-insensitive, anchored fuzzy,
 *                        slash-command exclusivity, empty prefix [],
 *                        fully-typed removal, ordering + caps)
 *   detectDirection / directionCandidates (direction layer)
 *
 * Dictionaries are constructed inline — the assets file is NOT required.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeText, tokenizeForLearning, buildIndex, complete, locateToken, detectDirection, directionCandidates, applyQuality, parseExternalWordlist } from '../src/engine.js'

test('normalizeText: lower-cases and tolerates non-strings', () => {
  assert.equal(normalizeText('Hello 世界'), 'hello 世界')
  assert.equal(normalizeText(undefined), '')
  assert.equal(normalizeText(null), '')
})

test('tokenizeForLearning: mixed CJK/ASCII and slash instruction words', () => {
  const tokens = tokenizeForLearning('运行 /serial 看看 log 输出')
  assert.ok(tokens.includes('/serial')) /* 斜杠与词一体化捕获 */
  assert.ok(tokens.includes('运行'), 'CJK run collected')
  assert.ok(tokens.includes('log'))
  assert.ok(!tokens.includes('/'), 'bare slash dropped')
})

test('tokenizeForLearning: 2-gram split aids short-CJK retention', () => {
  const tokens = tokenizeForLearning('测试驱动')
  assert.ok(tokens.includes('测试驱动'), 'length-4 run kept whole')
  assert.ok(tokens.includes('测试') && tokens.includes('试驱') && tokens.includes('驱动'), '2-grams collected')
})

test('tokenizeForLearning: oversize CJK runs dropped whole, no 2-gram', () => {
  assert.deepEqual(tokenizeForLearning('一二三四五六七八九十一二三四五六七'), [])
})

test('tokenizeForLearning: same-token dedupe within one call', () => {
  const tokens = tokenizeForLearning('测试测试')
  const seen = new Set(tokens)
  assert.equal(seen.size, tokens.length)
})

test('buildIndex: learned wins dedupe, builtin layers keep order', () => {
  const builtin = { nouns: ['review notes'], constraints: ['keep it short'], commands: ['/plan'] }
  const index = buildIndex(builtin, { review: { count: 2, last: 9 } })
  assert.equal(index[0].layer, 'learned')
  assert.ok(index.some((c) => c.text === 'review notes'))
  assert.ok(index.some((c) => c.text === 'keep it short'))
  assert.ok(index.some((c) => c.text === '/plan'))
})

test('buildIndex: accepts assets-shaped { text, hint } entries', () => {
  const index = buildIndex({ nouns: [{ text: '串口调试', hint: 'serial' }] }, {})
  assert.equal(index[0].text, '串口调试')
  assert.equal(index[0].layer, 'nouns')
})

test('locateToken: CJK tail and ASCII tail', () => {
  assert.deepEqual(locateToken('你好世界', 4), { token: '你好世界', start: 0, commandOnly: false })
  assert.deepEqual(locateToken('run se', 6), { token: 'se', start: 4, commandOnly: false })
  assert.equal(locateToken('   ', 3), null)
})

test('complete: ASCII prefix hit returns the untyped remainder', () => {
  const index = buildIndex({ nouns: ['serial monitor'] }, {})
  const cands = complete(index, 'ser', 3)
  assert.equal(cands[0].insert, 'ial monitor')
})

test('complete: CJK prefix hit and space-separated new token', () => {
  const index = buildIndex({ nouns: ['测试驱动开发', '测试报告'] }, {})
  /* 中文 token = 光标前连续中文段, 空格起新段 */
  const cands = complete(index, '请给出 测试', 7)
  assert.ok(cands.length > 0)
  assert.ok(cands.some((c) => c.insert === '驱动开发'))
})

test('complete: case-insensitive prefix', () => {
  const index = buildIndex({ nouns: ['Serial Debug'] }, {})
  const cands = complete(index, 'SER', 3)
  assert.equal(cands[0].insert, 'ial Debug')
})

test('complete: anchored fuzzy ranks after exact prefix', () => {
  const index = buildIndex({ nouns: ['exact', 'e xample text'] }, {})
  const cands = complete(index, 'ex', 2)
  assert.equal(cands[0].insert, 'act') /* 完全前缀优先于模糊 */
  assert.ok(cands.some((c) => c.insert === 'ample text'))
})

test('complete: fuzzy is a greedy subsequence, not contiguous', () => {
  const index = buildIndex({ nouns: ['great extent'] }, {})
  const cands = complete(index, 'gte', 3)
  assert.ok(cands.length > 0)
  assert.equal(cands[0].insert, 'xtent')
})

test('complete: slash token searches commands exclusively', () => {
  const index = buildIndex({ nouns: [], constraints: [], commands: ['/plan', '/gcc'] }, {})
  const cands = complete(index, '/', 1)
  assert.ok(cands.some((c) => c.insert === 'plan'))
  assert.ok(cands.some((c) => c.insert === 'gcc'))
  /* 非斜杠 token 不把 "/" 开头的候选塞进来 */
  const plain = complete(index, 'pl', 2)
  assert.deepEqual(plain, [])
})

test('complete: empty or whitespace-only prefix answers []', () => {
  const index = buildIndex({ nouns: ['anything'] }, {})
  assert.deepEqual(complete(index, '', 0), [])
  assert.deepEqual(complete(index, '   ', 3), [])
  assert.deepEqual(complete(index, 'ab ', 3), [])
})

test('complete: fully-typed candidates are dropped, longer sibling stays', () => {
  const index = buildIndex({ nouns: ['hello', 'hello world'] }, {})
  const cands = complete(index, 'hello', 5)
  assert.equal(cands[0].insert, ' world')
  assert.ok(!cands.some((c) => c.insert === ''))
})

test('complete: learned outranks plain tiers on equal prefix', () => {
  const builtin = { nouns: ['review notes'], constraints: [], commands: [] }
  const index = buildIndex(builtin, { review: { count: 2, last: 9 } })
  const cands = complete(index, 're', 2)
  assert.equal(cands[0].layer, 'learned')
  assert.ok(cands.some((c) => c.insert === 'view notes'))
})

test('complete: count descending beats shorter text inside a tier', () => {
  const index = buildIndex({}, { yyy: { count: 9, last: 1 }, 'y long': { count: 1, last: 2 } })
  const cands = complete(index, 'y', 1)
  assert.equal(cands[0].insert, 'yy') /* count 9 排最前, 即使 'y long' 的 insert 更短 */
})

test('complete: same tier/count, shorter text first', () => {
  const builtin = { nouns: ['nn', 'nn zzz', 'nn long tail'] }
  const index = buildIndex(builtin, {})
  const cands = complete(index, 'n', 1)
  assert.equal(cands[0].insert, 'n')
  assert.ok(cands.some((c) => c.insert === 'n zzz'))
  assert.ok(cands.some((c) => c.insert === 'n long tail'))
})

test('complete: per-layer cap of 5', () => {
  const nouns = ['n1x', 'n2x', 'n3x', 'n4x', 'n5x', 'n6x', 'n7x']
  const index = buildIndex({ nouns }, {})
  const cands = complete(index, 'n', 1)
  const nounCount = cands.filter((c) => c.layer === 'nouns').length
  assert.ok(nounCount <= 5)
})

test('complete: total cap of 8 across layers, tier order respected', () => {
  const index = buildIndex(
    {
      nouns: ['nx1', 'nx2', 'nx3', 'nx4', 'nx5', 'nx6', 'nx7', 'nx8', 'nx9'],
      constraints: ['nx c1', 'nx c2', 'nx c3', 'nx c4', 'nx c5', 'nx c6'],
      commands: [],
    },
    {},
  )
  const cands = complete(index, 'nx', 2)
  assert.ok(cands.length <= 8)
  const firstConstraint = cands.findIndex((c) => c.layer === 'constraints')
  const firstNoun = cands.findIndex((c) => c.layer === 'nouns')
  assert.ok(firstConstraint !== -1 && firstNoun !== -1)
  assert.ok(firstConstraint < firstNoun, 'constraints tier ranks above nouns')
})

/* ============================== direction layer ============================== */

test('detectDirection: picks the mcu domain from CJK tokens and finds the furthest matched stage', () => {
  const directions = {
    domains: [
      { id: 'x', name: 'X', signals: ['前端'], stages: [] },
      {
        id: 'mcu', name: '嵌入式/MCU 开发',
        signals: ['mcu', '串口', '固件', '外设'],
        stages: [
          { keywords: ['时钟', '点灯'], suggest: ['S0'] },
          { keywords: ['串口', 'i2c', '传感器'], suggest: ['S1'] },
          { keywords: ['屏幕', 'lvgl'], suggest: ['S2'] },
          { keywords: ['freertos'], suggest: ['S3'] },
        ],
      },
    ],
  }
  const direction = detectDirection(directions, ['串口调试', '烧录固件', '屏幕'])
  assert.equal(direction.name, '嵌入式/MCU 开发')
  assert.equal(direction.stageIndex, 2) /* 串口(S1) 与 屏幕(S2) 都命中, 取最远 */
  assert.equal(direction.nextStage.suggest[0], 'S3')
})

test('detectDirection: no signal overlap answers null', () => {
  const directions = { domains: [{ id: 'mcu', signals: ['串口'], stages: [] }] }
  assert.equal(detectDirection(directions, ['部署', 'nginx']), null)
  assert.equal(detectDirection(null, ['串口']), null)
})

test('directionCandidates: new window answers the opening priors', () => {
  const directions = { openingHints: ['你是一个资深嵌入式工程师', '以下是相关背景：'], domains: [] }
  const cands = directionCandidates(directions, new Set(), 0)
  assert.equal(cands.length, 2)
  assert.equal(cands[0].layer, 'direction')
  assert.equal(cands[0].weight, 1)
  assert.deepEqual(directionCandidates(directions, new Set(), undefined), cands)
})

test('directionCandidates: mid-session answers the NEXT-stage suggestions', () => {
  const directions = {
    domains: [
      {
        id: 'mcu', name: 'MCU', signals: ['串口'],
        stages: [
          { keywords: ['串口'], suggest: ['A'] },
          { keywords: ['屏幕', 'lvgl'], suggest: ['接入 LVGL 构建界面', 'B2'] },
        ],
      },
    ],
  }
  const cands = directionCandidates(directions, ['串口调试'], 3)
  assert.deepEqual(cands.map((c) => c.text), ['接入 LVGL 构建界面', 'B2'])
  assert.equal(cands[0].layer, 'direction')
})

test('directionCandidates: mid-session without any direction answers []', () => {
  const directions = { openingHints: [], domains: [{ id: 'mcu', signals: ['串口'], stages: [] }] }
  assert.deepEqual(directionCandidates(directions, ['部署'], 2), [])
})

/* ============================== data flywheel (applyQuality) ============================== */

test('applyQuality: annotates accepted/shown from the stats table, input untouched', () => {
  const index = buildIndex({ nouns: ['用中文回答', '保持安静'] }, {})
  const stats = { '用中文回答': { shown: 5, accepted: 3, layer: 'constraints', last: 1 } }
  const annotated = applyQuality(index, stats)
  assert.equal(annotated[0]._accepted, 3)
  assert.equal(annotated[0]._shown, 5)
  assert.equal(annotated[1]._accepted, 0)
  assert.equal(index[0]._accepted, undefined, 'input array not mutated')
})

test('applyQuality: accepted candidate outranks a higher tier (flywheel crosses tiers)', () => {
  const index = applyQuality(
    buildIndex({ nouns: ['用中文回答'], constraints: ['用中文回答问题'] }, {}),
    { '用中文回答': { shown: 9, accepted: 4, last: 1 } },
  )
  const cands = complete(index, '用中', 2)
  assert.equal(cands[0].layer, 'nouns') /* 接受过 4 次的名词越过约束层排第一 */
})

test('applyQuality: repeatedly shown but never accepted sinks to the tail', () => {
  const index = applyQuality(
    buildIndex({ nouns: ['冷门词', '常用词'] }, {}),
    { '冷门词': { shown: 12, accepted: 0, last: 1 } },
  )
  const cands = complete(index, '常', 1)
  assert.ok(cands.length > 0)
  /* 冷门词不再抢前排 — token '常' 本就不会命中它, 但 cold 条目 boost 为负 */
  assert.equal(cands[0].insert, '用词')
})

test('applyQuality: missing or malformed stats stay neutral', () => {
  const index = buildIndex({ nouns: ['alpha', 'beta'] }, {})
  const annotated = applyQuality(index, null)
  assert.equal(annotated.length, 2)
  assert.equal(annotated[0]._accepted, 0)
  const cands = complete(applyQuality(index, { 'alpha': { shown: 'bad', accepted: 'bad' } }), 'alp', 3)
  assert.equal(cands[0].insert, 'ha')
})

/* ============================== external wordlist import ============================== */

test('parseExternalWordlist: txt lines, comments and blank lines', () => {
  const raw = ['# 我的提示词', '', '用中文回答', '- 先给结论', '// 注释行', '不要修改任何文件'].join('\n')
  const list = parseExternalWordlist(raw, 'mine.txt')
  assert.deepEqual(list.map((item) => item.text), ['用中文回答', '先给结论', '不要修改任何文件'])
  assert.equal(list[0].layer, 'custom')
  assert.ok(list[0].source.startsWith('import:mine.txt'))
})

test('parseExternalWordlist: csv keeps the first column', () => {
  const raw = ['用中文回答,language', '先给结论,conciseness'].join('\n')
  const list = parseExternalWordlist(raw, 'mine.csv')
  assert.deepEqual(list.map((item) => item.text), ['用中文回答', '先给结论'])
})

test('parseExternalWordlist: json string array', () => {
  const list = parseExternalWordlist('["用中文回答","用表格输出","用表格输出"]', 'mine.json')
  assert.deepEqual(list.map((item) => item.text), ['用中文回答', '用表格输出'])
})

test('parseExternalWordlist: json layered dicts keep their layer', () => {
  const raw = JSON.stringify({ nouns: ['串口调试'], constraints: ['不要修改任何文件'], commands: ['/plan'] })
  const list = parseExternalWordlist(raw, 'mine.json')
  assert.equal(list.length, 3)
  assert.equal(list[0].layer, 'nouns')
  assert.equal(list[1].layer, 'constraints')
  assert.equal(list[2].layer, 'commands')
})

test('parseExternalWordlist: ghost-pack shape reads dicts', () => {
  const raw = JSON.stringify({ schemaVersion: 1, dicts: { nouns: [{ text: '烧录固件' }] }, popularity: { x: { shown: 1, accepted: 1 } } })
  const list = parseExternalWordlist(raw, 'ghost-pack.json')
  assert.deepEqual(list.map((item) => item.text), ['烧录固件'])
})

test('parseExternalWordlist: empty or whitespace input answers []', () => {
  assert.deepEqual(parseExternalWordlist('', 'a.txt'), [])
  assert.deepEqual(parseExternalWordlist('   \n  \n', 'a.txt'), [])
})
