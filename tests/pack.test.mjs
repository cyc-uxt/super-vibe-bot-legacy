/**
 * dsh-ghost-completion — community pack merge tests (node:test, no network).
 *
 * mergePacks 是社区词包(数据飞轮社区层)的纯函数核心:
 *   包内条目追加且与内置词库去重(内置优先)
 *   内置 directions 永远压过包内 directions
 *   popularity 跨包合并取 max
 * _internals 只暴露纯函数, 不触碰文件系统与网络。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { _internals } from '../src/index.js'

const { mergePacks, textOf } = _internals

test('textOf: accepts plain strings and { text, hint } entries', () => {
  assert.equal(textOf('串口调试'), '串口调试')
  assert.equal(textOf({ text: '烧录固件', hint: 'flash' }), '烧录固件')
  assert.equal(textOf({ hint: 'no text' }), '')
  assert.equal(textOf(null), '')
})

test('mergePacks: pack entries appended, builtin wins dedupe, layers kept', () => {
  const base = {
    version: 3,
    nouns: [{ text: '串口调试', hint: 'builtin' }, '示波器'],
    constraints: ['用中文回答'],
    commands: ['/plan'],
    directions: { openingHints: ['内置先验'], domains: [] },
  }
  const pack = {
    schemaVersion: 1,
    dicts: {
      nouns: ['串口调试', '逻辑分析仪'],
      constraints: ['用中文回答', '不要修改任何文件'],
      commands: ['/plan', '/gcc'],
    },
    popularity: { '串口调试': { shown: 30, accepted: 8 }, '逻辑分析仪': { shown: 4, accepted: 1 } },
  }
  const merged = mergePacks(base, [{ name: 'community.json', pack }])
  assert.deepEqual(merged.nouns.map(textOf), ['串口调试', '示波器', '逻辑分析仪'])
  assert.deepEqual(merged.constraints, ['用中文回答', '不要修改任何文件'])
  assert.deepEqual(merged.commands, ['/plan', '/gcc'])
  assert.equal(merged.directions.openingHints[0], '内置先验')
  assert.equal(merged.popularity['串口调试'].accepted, 8)
  assert.equal(merged.popularity['逻辑分析仪'].shown, 4)
  assert.equal(merged.popularity['用中文回答'], undefined)
})

test('mergePacks: builtin directions beat pack directions; popularity takes max across packs', () => {
  const base = {
    version: 3,
    nouns: [],
    constraints: [],
    commands: [],
    directions: { openingHints: ['builtin'], domains: [{ id: 'mcu', stages: [] }] },
  }
  const packs = [
    { name: 'a.json', pack: { directions: { openingHints: ['from-a'], domains: [] }, popularity: { 'x-phrase': { shown: 5, accepted: 2 } } } },
    { name: 'b.json', pack: { popularity: { 'X-PHRASE': { shown: 9, accepted: 1 }, 'y-phrase': { shown: 1, accepted: 0 } } } },
  ]
  const merged = mergePacks(base, packs)
  assert.equal(merged.directions.openingHints[0], 'builtin')
  /* key 统一小写(与客户端 normalizeText 一致), 跨包计数取 max */
  assert.equal(merged.popularity['x-phrase'].shown, 9)
  assert.equal(merged.popularity['x-phrase'].accepted, 2)
  assert.equal(merged.popularity['y-phrase'].shown, 1)
})

test('mergePacks: no packs returns base unchanged', () => {
  const base = { version: 3, nouns: ['串口调试'], constraints: [], commands: [] }
  assert.equal(mergePacks(base, []), base)
})
