/**
 * 回退策略测试: 「不许私自花用户的钱」是产品契约, 必须有回归。
 *   - 默认(无 context.fallback): 只返回 1 个路由(用户选定 or 默认), 不扩任何备选
 *   - 'same-provider': 仅在同 provider 内追加模型, 绝不出现其它 provider
 *   - 非法值: 视同 none
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { _internals } from '../src/index.js'

const { fallbackPolicyOf, buildAttemptRoutes } = _internals

const fakeLlm = {
  async listModels(provider) {
    if (provider === 'opencode-go') return ['claude-haiku-5-5', 'qwen3.8-flash', 'deepseek-v4.1-flash']
    if (provider === 'deepseek-account') return ['deepseek-v4-pro', 'deepseek-flash']
    return []
  },
}

const picked = {
  provider: 'opencode-go',
  model: 'claude-haiku-5-5',
  alternatives: [{ provider: 'deepseek-account', model: 'deepseek-v4-pro' }],
}

test('fallbackPolicyOf: 默认 none, 只认 same-provider', () => {
  assert.equal(fallbackPolicyOf(null), 'none')
  assert.equal(fallbackPolicyOf({}), 'none')
  assert.equal(fallbackPolicyOf({ fallback: 'cross-provider' }), 'none')
  assert.equal(fallbackPolicyOf({ fallback: 'same-provider' }), 'same-provider')
})

test('默认策略: 只返回用户选定的那一个路由(不回退)', async () => {
  const routes = await buildAttemptRoutes(fakeLlm, picked, { provider: 'opencode-go', model: 'deepseek-v4.1-flash' }, null)
  assert.deepEqual(routes, [{ provider: 'opencode-go', model: 'deepseek-v4.1-flash' }])
})

test('默认策略(未选路由): 只返回默认路由本身', async () => {
  const routes = await buildAttemptRoutes(fakeLlm, picked, null, { fallback: 'none' })
  assert.deepEqual(routes, [{ provider: 'opencode-go', model: 'claude-haiku-5-5' }])
})

test('same-provider 开启: 只在同一 provider 内追加模型, 绝不跨 provider', async () => {
  const routes = await buildAttemptRoutes(fakeLlm, picked, { provider: 'opencode-go', model: 'deepseek-v4.1-flash' }, { fallback: 'same-provider' })
  assert.ok(routes.length >= 2)
  for (const route of routes) assert.equal(route.provider, 'opencode-go', '不允许出现其它 provider')
  assert.equal(routes[0].model, 'deepseek-v4.1-flash')
  const models = routes.map((route) => route.model)
  assert.equal(new Set(models).size, models.length, '不重复同一个模型')
  assert.ok(!models.includes('deepseek-v4-pro'), '原厂模型不得混入')
})

test('same-provider 开启但只列同一模型: 不产生重复路由', async () => {
  const single = { provider: 'deepseek-account', model: 'deepseek-v4-pro', alternatives: [] }
  const routes = await buildAttemptRoutes({ async listModels() { return ['deepseek-v4-pro'] } }, single, null, { fallback: 'same-provider' })
  assert.deepEqual(routes, [{ provider: 'deepseek-account', model: 'deepseek-v4-pro' }])
})
