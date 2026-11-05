/**
 * 客户端模块冒烟测试: 用最小桩加载 src/client.js, 执行 factory(模块初始化)
 * 与 apply(插件挂载), 捕获初始化期异常 —— 这类错误 node --check 发现不了。
 */
import { readFileSync } from 'node:fs'

const source = readFileSync('src/client.js', 'utf8')

let registration = null
const listeners = new Map()

const localStorageStub = {
  _data: new Map(),
  getItem(key) { return this._data.has(key) ? this._data.get(key) : null },
  setItem(key, value) { this._data.set(key, String(value)) },
  removeItem(key) { this._data.delete(key) },
}

const elementStub = () => ({
  nodeType: 1,
  style: {},
  children: [],
  childNodes: [],
  setAttribute() {},
  removeAttribute() {},
  getAttribute() { return null },
  hasAttribute() { return false },
  addEventListener() {},
  removeEventListener() {},
  appendChild(child) { this.children.push(child) },
  removeChild() {},
  querySelector() { return null },
  querySelectorAll() { return [] },
  closest() { return null },
  contains() { return false },
  getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 } },
  getClientRects() { return [] },
  getComputedStyle() { return {} },
  focus() {},
  dispatchEvent() {},
  setSelectionRange() {},
  isConnected: true,
})

globalThis.window = {
  __ModuleLoader__: {
    load(entry) { registration = entry },
  },
  addEventListener(type, handler) { listeners.set(type, handler) },
  removeEventListener() {},
  dispatchEvent() {},
  getComputedStyle() { return { display: 'block', lineHeight: '18px', fontSize: '14px' } },
  getSelection() { return null },
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  requestAnimationFrame(callback) { setTimeout(callback, 0) },
  cancelAnimationFrame() {},
  innerWidth: 1200,
  innerHeight: 800,
  Event: class Event { constructor(type) { this.type = type } },
  NodeFilter: { SHOW_TEXT: 4 },
  localStorage: localStorageStub,
}
globalThis.document = {
  addEventListener() {},
  removeEventListener() {},
  createElement() { return elementStub() },
  createTextNode(text) { return { nodeType: 3, data: text, parentElement: null } },
  createRange() {
    return {
      setStart() {},
      setEnd() {},
      selectNodeContents() {},
      getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0 } },
      getClientRects() { return [] },
      collapsed: true,
      startContainer: null,
      startOffset: 0,
      toString() { return '' },
    }
  },
  createTreeWalker() { return { nextNode() { return null } } },
  querySelector() { return null },
  querySelectorAll() { return [] },
  head: elementStub(),
  body: elementStub(),
  documentElement: elementStub(),
  activeElement: null,
  getSelection() { return null },
}
globalThis.localStorage = localStorageStub
globalThis.HTMLTextAreaElement = class {}
globalThis.Node = { ELEMENT_NODE: 1, TEXT_NODE: 3 }
globalThis.MutationObserver = class { observe() {} disconnect() {} }
globalThis.ResizeObserver = class { observe() {} disconnect() {} }
globalThis.fetch = () => Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, data: { nouns: [], constraints: [], commands: [] } }) })

/* 最小 React 桩 */
const reactStub = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useRef: (value) => ({ current: value === undefined ? null : value }),
  useState: (value) => [value, () => {}],
  useEffect: () => {},
  useCallback: (fn) => fn,
  useMemo: (fn) => fn(),
}

/* 用 new Function 执行源码(源码是普通脚本, 依赖 window/document 全局) */
new Function(source)()

if (registration === null) {
  console.error('FAIL: ModuleLoader.load 未被调用')
  process.exit(1)
}
console.log('registration id:', registration.id)

let plugin = null
try {
  plugin = registration.factory((specifier) => {
    if (specifier === 'react') return reactStub
    throw new Error('unexpected require: ' + specifier)
  })
} catch (error) {
  console.error('FAIL: factory 抛出异常 ->', error && error.stack || error)
  process.exit(1)
}
console.log('plugin name:', plugin && plugin.name, '| has apply:', typeof (plugin && plugin.apply) === 'function')

/* 构造最小 ctx, 执行 apply */
const effects = []
const injections = []
const ctx = {
  inject(deps, callback) { injections.push({ deps, callback }) },
  effect(factory, label) { effects.push({ factory, label }) },
  get() { return undefined },
  plugin() {},
}
try {
  plugin.apply(ctx)
} catch (error) {
  console.error('FAIL: apply 抛出异常 ->', error && error.stack || error)
  process.exit(1)
}
console.log('apply ok; injections:', injections.map((item) => item.deps.join(',')).join(' | '))
/* ---- 热更新场景: 同一个模块被再次执行 ---- */
try {
  new Function(source)()
  const again = registration.factory((specifier) => {
    if (specifier === 'react') return reactStub
    throw new Error('unexpected require: ' + specifier)
  })
  again.apply({ inject() {}, effect() {}, get() { return undefined }, plugin() {} })
} catch (error) {
  console.error('FAIL: 二次加载(热更新)抛出异常 ->', error && error.stack || error)
  process.exit(1)
}
if (globalThis.window.__ghostCompletion === undefined || globalThis.window.__ghostCompletion === null) {
  console.error('FAIL: 二次加载后调试桥不存在')
  process.exit(1)
}
/* ---- 关键函数存在性: 防止区间替换误删定义(历史事故) ---- */
const mustHave = [
  'function isEffectivelyEmpty',
  'function ghostAnchorRect',
  'function liveCaretRect',
  'function livePrefixText',
  'function tryConsumeLlmGhost',
  'function caretRectOf',
  'function modelTextSlice',
  'function buildTextModel',
  'function rangeAtOffset',
  'function caretCharOffset',
  'function positionGhost',
  'function reanchorAfterNewline',
]
const missingFns = mustHave.filter((name) => !source.includes(name))
if (missingFns.length > 0) {
  console.error('FAIL: 关键函数定义丢失 ->', missingFns.join(', '))
  process.exit(1)
}
console.log('CRITICAL-FNS-OK')

console.log('HMR-RELOAD-OK')

console.log('SMOKE-OK')
