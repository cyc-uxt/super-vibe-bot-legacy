/**
 * 候选视角改写测试: 蓝色/暖色提示必须是"下一步动作", 不是问句。
 * 直接测服务端导出的 _internals.questionizeToAction。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { _internals } from '../src/index.js'

const { questionizeToAction } = _internals

test('问句从句 + 动作句: 取动作句', () => {
  assert.equal(
    questionizeToAction('是卡在中断里还是死在初始化阶段，把 LED 翻转挪到主循环单独跑一遍看'),
    '把 LED 翻转挪到主循环单独跑一遍看',
  )
})

test('名词开头的疑问从句也识别(到底/成没成)', () => {
  assert.equal(
    questionizeToAction('串口初始化到底成没成功，改用调试器挂上去看程序停在哪条指令'),
    '改用调试器挂上去看程序停在哪条指令',
  )
})

test('纯问句: 加动作词但保留语义(不能被改成否定)', () => {
  assert.equal(questionizeToAction('是不是卡在 delay 里'), '先确认一下是不是卡在 delay 里')
  assert.equal(questionizeToAction('为什么串口没有输出'), '先确认一下为什么串口没有输出')
})

test('已是动作句: 原样保留', () => {
  const text = '把 delay 注释掉重新烧录，看串口是否恢复'
  assert.equal(questionizeToAction(text), text)
})

test('陈述句: 原样保留', () => {
  const text = '这段代码在中断里跑了十毫秒'
  assert.equal(questionizeToAction(text), text)
})

test('未识别的疑问尾巴(head 含 没有)也取动作句', () => {
  assert.equal(
    questionizeToAction('中断里那行 delay 删干净没有，把它注释掉换标志位到主循环里翻转灯'),
    '把它注释掉换标志位到主循环里翻转灯',
  )
})
