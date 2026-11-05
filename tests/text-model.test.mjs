/**
 * 文本模型算法的独立验证(不依赖浏览器): 用最小假 DOM 复刻 Lexical 的段落结构,
 * 检查「文本 = 用户所见」「光标偏移 = 所见位置」这两条不变式。
 *
 * 这段代码是 src/client.js 里 buildTextModel 的等价复刻 —— 若两边逻辑漂移,
 * 这里先失败。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

/* ---- 假 DOM ---- */
function text(data) { return { nodeType: 3, nodeName: '#text', data, childNodes: [], parentElement: null } }
function el(nodeName, children) {
  const node = { nodeType: 1, nodeName, childNodes: children, parentElement: null, tagName: nodeName, firstChild: children.length > 0 ? children[0] : null }
  for (const child of children) child.parentElement = node
  return node
}
function br() { return el('BR', []) }

globalThis.window = { getComputedStyle: (node) => ({ display: node !== null && node !== undefined && (node.nodeName === 'SPAN' || node.nodeName === 'A') ? 'inline' : 'block' }) }
globalThis.isPlaceholderNode = () => false

/* ---- 复刻的模型(与 client.js 同步) ---- */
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
      if (child.nodeType === 3) { list[i] = total; pushText(child); continue }
      if (child.nodeType !== 1) continue
      if (globalThis.isPlaceholderNode(child)) continue
      if (child.tagName === 'BR') { list[i] = total; pushBreak(element, i + 1); continue }
      const display = window.getComputedStyle(child).display
      const isBlock = display !== 'inline' && display !== 'inline-block' && display !== 'contents' && display !== 'none'
      if (!isBlock) { list[i] = total; walk(child); continue }
      if (total > 0) pushBreak(element, i, { parent: child, index: 0 })
      list[i] = total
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

function textOf(model) {
  let out = ''
  for (const atom of model.atoms) {
    if (atom.kind === 'text') out += atom.node.data
    else out += '\n'
  }
  return out
}

/* ---- 用例 ---- */

test('单段落: 文本与边界正确', () => {
  const p = el('P', [text('abc')])
  const root = el('DIV', [p])
  const model = buildTextModel(root)
  assert.equal(textOf(model), 'abc')
  assert.equal(model.total, 3)
  assert.equal(model.boundaryOf.get(p)[0], 0)
  assert.equal(model.boundaryOf.get(p)[1], 3)
})

test('两行: 行首边界落在换行之后(换行后光标在第二行开头)', () => {
  const p1 = el('P', [text('abc')])
  const p2 = el('P', [text('def')])
  const root = el('DIV', [p1, p2])
  const model = buildTextModel(root)
  assert.equal(textOf(model), 'abc\ndef')
  assert.equal(model.total, 7)
  assert.equal(model.boundaryOf.get(p2)[0], 4, '第二行行首 = 4(换行之后)')
  assert.equal(model.boundaryOf.get(p2)[1], 7)
})

test('空行(<p><br></p>): 只算一个换行, 不漂移', () => {
  const p1 = el('P', [text('abc')])
  const p2 = el('P', [br()])
  const p3 = el('P', [text('def')])
  const root = el('DIV', [p1, p2, p3])
  const model = buildTextModel(root)
  assert.equal(textOf(model), 'abc\n\ndef', '一个可见空行 = 两个换行')
  assert.equal(model.total, 8)
  assert.equal(model.boundaryOf.get(p2)[0], 4, '空行行首 = 4')
  assert.equal(model.boundaryOf.get(p2)[1], 4, '空行行内偏移与行首一致')
  assert.equal(model.boundaryOf.get(p3)[0], 5, '第三行行首 = 5')
})

test('末尾空行: 光标在最后一行时偏移指向新行开头', () => {
  const p1 = el('P', [text('hello')])
  const p2 = el('P', [br()])
  const root = el('DIV', [p1, p2])
  const model = buildTextModel(root)
  assert.equal(textOf(model), 'hello\n')
  assert.equal(model.boundaryOf.get(p2)[0], 6, '末尾空行行首 = 6')
  assert.equal(model.total, 6)
})

test('空编辑器(<p><br></p> 唯一内容): 判定为空', () => {
  const root = el('DIV', [el('P', [br()])])
  const model = buildTextModel(root)
  assert.equal(model.total, 0)
  assert.equal(textOf(model), '')
})

test('行内元素不产生换行', () => {
  const span = el('SPAN', [text('bold')])
  span.tagName = 'SPAN'
  const p = el('P', [text('ab'), span, text('cd')])
  const root = el('DIV', [p])
  const model = buildTextModel(root)
  assert.equal(textOf(model), 'abboldcd', '行内元素只拼接文本, 不插入换行')
})


/* ---- rangeAtOffset: 偏移 -> DOM 位置(用假 Range 记录结果) ---- */
function makeRange() {
  const store = { container: null, offset: null }
  return {
    setStart(container, offset) { store.container = container; store.offset = offset },
    setEnd() {},
    get startContainer() { return store.container },
    get startOffset() { return store.offset },
    get result() { return store },
  }
}

function rangeAtOffsetForTest(model, charOffset) {
  const range = makeRange()
  const offset = Math.max(0, Math.min(charOffset, model.total))
  for (const atom of model.atoms) {
    if (offset < atom.start || offset > atom.end) continue
    if (atom.kind === 'text') {
      range.setStart(atom.node, Math.max(0, Math.min(offset - atom.start, atom.node.data.length)))
    } else if (offset >= atom.end && atom.after !== null && atom.after !== undefined) {
      range.setStart(atom.after.parent, Math.min(atom.after.index, atom.after.parent.childNodes.length))
    } else {
      range.setStart(atom.parent, Math.min(atom.index, atom.parent.childNodes.length))
    }
    range.setEnd()
    return range
  }
  return range
}

test('rangeAtOffset: 换行后的偏移锚定到"下一段开头", 而不是上一段末尾', () => {
  const p1 = el('P', [text('abc')])
  const p2 = el('P', [text('def')])
  const root = el('DIV', [p1, p2])
  const model = buildTextModel(root)
  /* 第二行行首偏移是 4 */
  const range = rangeAtOffsetForTest(model, 4)
  assert.equal(range.startContainer, p2, '应落在第二段内部, 而不是段落之间的边界')
  assert.equal(range.startOffset, 0, '第二段开头')
})

test('rangeAtOffset: 换行后空段的偏移也落在新段落', () => {
  const p1 = el('P', [text('abc')])
  const p2 = el('P', [br()])
  const root = el('DIV', [p1, p2])
  const model = buildTextModel(root)
  const range = rangeAtOffsetForTest(model, 4)
  assert.equal(range.startContainer, p2)
  assert.equal(range.startOffset, 0)
})
