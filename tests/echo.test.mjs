/**
 * 回显守卫测试: 模型最常见的失败是「把用户已打完的话再重复一遍」。
 * 历史 bug: 6 字重合闸门对短草稿(<6 字)不生效, 蓝色虚影会把原文再显示一次。
 * 现在改为归一化比较(去空白/标点/符号) + 双向前缀判定。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { _internals } from '../src/index.js'

const { parseCandidates, normalizeForCompare } = _internals

test('normalizeForCompare: 去空白/标点/符号并小写', () => {
  assert.equal(normalizeForCompare('我想做 一个「小工具」。'), '我想做一个小工具')
  assert.equal(normalizeForCompare('Hello, World!'), 'helloworld')
  assert.equal(normalizeForCompare(null), '')
})

test('回显草稿(完全相同) -> 丢弃', () => {
  const draft = '我想做一个自动整理截图的小工具'
  const raw = draft + '\n先看看有没有现成的开源方案。'
  const out = parseCandidates(raw, draft)
  assert.deepEqual(out, ['先看看有没有现成的开源方案。'])
})

test('回显草稿(只改标点/空格) -> 丢弃', () => {
  const draft = '我想做一个自动整理截图的小工具。'
  const raw = '我想做 一个自动整理截图的小工具，再看看有没有开源的。'
  const out = parseCandidates(raw, draft)
  assert.equal(out.length, 0, '归一化后仍是回显, 必须丢弃')
})

test('短草稿(<6 字)回显: 剥掉草稿前缀, 保留续写', () => {
  const draft = '做个'
  const raw = '做个自动整理截图的小工具'
  /* 剥掉「做个」后显示「自动整理截图的小工具」, 追加后不会重复 */
  assert.deepEqual(parseCandidates(raw, draft), ['自动整理截图的小工具'])
})

test('短草稿回显且无续写 -> 丢弃', () => {
  const draft = '做个'
  assert.deepEqual(parseCandidates('做个', draft), [])
})

test('候选比草稿短且是草稿前缀(截断) -> 丢弃', () => {
  const draft = '先确认中断有没有进去'
  const raw = '先确认中断'
  assert.deepEqual(parseCandidates(raw, draft), [])
})

test('正常续写 -> 保留', () => {
  const draft = '我想做一个自动整理截图的小工具'
  const raw = '先看看有没有现成的开源项目，别从零写。\n把需求拆成三步，每步给验收标准。'
  const out = parseCandidates(raw, draft)
  assert.equal(out.length, 2)
  assert.ok(out[0].includes('开源'))
})

test('与草稿有连续 6 字重合的中段复述 -> 丢弃', () => {
  const draft = '定时器中断里加了 delay 导致整机卡住'
  const raw = '把定时器中断里加了 delay 这段先注释掉，看是否恢复'
  assert.deepEqual(parseCandidates(raw, draft), [])
})
