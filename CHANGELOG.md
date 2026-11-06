# Changelog

本插件的版本记录：每个版本解决了什么问题、新增了什么能力。
格式参考 Keep a Changelog，版本号遵循语义化（`主.次.修订`）。

## [0.7.0] — 2026-11-06 — 计费安全版

这一版只做一件事：**确保插件绝不在用户不知情时花掉别的通道的 token**。

### 修复

- **跨 provider 静默回退导致扣费**（严重）
  设置成 `opencode-go` 套餐模型后，预测仍会消耗原厂 DeepSeek 额度。
  根因：回退链 `routes = [用户选定, 默认路由, ...pickRoute.alternatives]` 会**跨 provider** 逐个重试；
  而 `opencode-go/deepseek-v4.1-flash` 的空返回率约 71%（推理 token 吃满 180 的预算、正文为空），
  失败后自动落到 `deepseek-account/deepseek-v4-pro`（原厂计费），界面上毫无提示。
  实测证据：50 条请求里有 9 条 `deepseek-account/deepseek-v4-pro`，消耗 763 输入 / 336 输出 token。

### 新增

- 设置页「**允许失败时自动换用同一 provider 内的其它模型**」开关，**默认关闭**。
  关闭时只调用用户选定的那一个模型；失败就不显示预测，不产生任何额外调用。
- `tests/fallback.test.mjs` 5 条回归，其中一条直接断言「原厂模型不得混入路由列表」。

### 变更

- 新增 `fallbackPolicyOf()`：只接受 `same-provider`，其余取值一律视作 `none`。
- 新增 `buildAttemptRoutes()`：预测与回合建议共用同一套路由策略，跨 provider 回退的代码路径已删除。
- 文档补 **C7**（扣费根因与证据）与经验第 15 条「花用户的钱必须是显式授权」。

### 已知副作用

- 零回退后，`deepseek-v4.1-flash` 的空返回会表现为「这一次没有虚影」——用可用性换费用安全。
  想提升命中率：把默认模型换成实测更稳的 `claude-haiku-5-5`，或调大 `PREDICT_MAX_TOKENS`（180 偏小）。

## [0.6.0] — 2026-11-05 — 首个发布版本

### 能力

- **三层补全**：词库补全（内置 208 名词 / 389 约束 / 38 指令 + 个人学习 + 外部导入 + 社区包）、
  模型整句预测（词库候选作为正向约束喂给模型）、回合建议（一轮对话后给出 3 条用户视角的下一步）。
- **设置页**：快捷键绑定与占用检测、模型选择与连通性测试、词库浏览与来源筛选、外部词库导入
  （`.txt/.md/.csv/.json`）、流量监控（耗时 + token）、显示优先级说明、各项开关。
- **数据飞轮**：接受信号统计驱动跨层级重排、个人词包导出/导入、`packs/` 社区词包。
- **观测工具**：`/api/health`、`/api/metrics`、`/api/providers`、`/api/probe`、`window.__ghostCompletion.dump()`。

### 修复（首发前积累的 43 项，详见 `docs/ISSUES-AND-IMPROVEMENTS.md`）

- 插件接入：`slots.effect` 用错作用域导致静默不挂载；cordis 服务必须 `inject`；调试桥 `configurable:false`
  导致热更新二次加载崩溃；区间替换误删函数定义导致 `ReferenceError`。
- 输入框：宿主是 **Lexical contenteditable** 而非 textarea；placeholder 渲染在编辑器内部导致「空判定」失效；
  换行未计入文本模型导致偏移漂移、虚影画在上一行；虚影压住右侧原文（改行尾锚点）。
- 模型链路：`deepseek-official` 模型清单为空导致「请求成功但无文本」；opencode-go 需要 `x-opencode-session`；
  单飞锁 + 高延迟把所有请求挡成 `busy`；改为新请求取消在途、硬预算 6s、默认模型按实测延迟排序。
- 预测质量：模型复述用户原话（提示词 + 6 字重合硬闸）；只补一个字（要求整句 + 词库短补全也触发模型）；
  「动作句」而非问句（提示词 + `questionizeToAction` 机械改写）。
- 交互状态机：第二次 TAB 焦点被切走；短补全二次 TAB 重复插入；打空格顶掉回合建议；
  接受后虚影断档；失焦不显示回合建议。

### 测试

- 60 项：引擎 36 / 文本模型 8 / 视角改写 6 / 词包 4 / 回退策略 5 / 客户端冒烟 1（含热更新二次加载与关键函数存在性检查）。
