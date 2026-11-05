# 内置词库来源说明

- 三层来源概览：名词层为嵌入式/工具链/AI-DSH 本地领域词；约束层收录网络热门提示词实践的祈使句（10 个子类）；指令层逐条对应 DSH 内置斜杠命令。
- 本次为扩容轮（v1 → v2）：保留全部既有条目，只增不改。抓取结果：prompts.chat `prompts.csv` ✅、Prompt-Engineering-Guide `prompts-advanced-usage.md` ✅、`prompts-reliability.md` ✅；`PROMPTS.md` 两次抓取失败（fetch failed / 超时），已跳过，未从中取材。

## 抓取源清单
1. https://raw.githubusercontent.com/f/prompts.chat/main/prompts.csv —— awesome-chatgpt-prompts 全量 CSV（CC0，143k star）。从中提炼 role 类高频模式与分批/逐题交互、表格输出等祈使句（详见 role / iterate / format 各节）。
2. https://raw.githubusercontent.com/dair-ai/Prompt-Engineering-Guide/main/guides/prompts-advanced-usage.md —— 零样本/few-shot/CoT/自洽性/生成知识/APE；「Let's think step by step.」与 APE 变体即出自此篇。
3. https://raw.githubusercontent.com/dair-ai/Prompt-Engineering-Guide/main/guides/prompts-reliability.md —— 事实性（提供 ground truth 作上下文、不知道就答 ?）与示例分布/顺序偏差；context 类的代表出处。
4. https://raw.githubusercontent.com/f/prompts.chat/main/PROMPTS.md —— ❌ 两次抓取失败（fetch failed、超时），跳过。

## language（语言/格式）
- 代表条目：`### Instruction ###`、`### Example ###`、`Desired format:`、`Use ### to separate sections.`、`Put instructions at the beginning.`（既有）；新增 `Write the output in YAML.`、`Quote the original text first.`
- 来源：dair-ai/Prompt-Engineering-Guide `guides/prompts-intro.md` 与 `prompts-basic-usage.md`；OpenAI 最佳实践：
  https://github.com/dair-ai/Prompt-Engineering-Guide/blob/main/guides/prompts-intro.md
  https://promptingguide.ai/introduction/tips

## conciseness（简洁度）
- 代表条目：`Keep the answer short.`、`Make sure your answer is exact and to the point.`、`Use 2-3 sentences to explain it to a high school student.`（既有）；新增 `Keep it under 10 lines.`、`Prefer short sentences.`
- 来源：`prompts-basic-usage.md`（简洁度与受众）；OpenAI 最佳实践"指令要简明"：
  https://github.com/dair-ai/Prompt-Engineering-Guide/blob/main/guides/prompts-basic-usage.md
  https://help.openai.com/en/articles/6654000-best-practices-for-prompt-engineering-with-the-openai-api

## reasoning（思考方式）
- 代表条目：`Let's think step by step.`（零样本 CoT）、`Solve by breaking the problem into steps.`（既有）；新增 `Work this out step by step to be sure.`（APE 论文原句 "Let's work this out in a step by step way to be sure we have the right answer." 的长度合规压缩版）、`Rule out the obviously wrong options.`
- 来源：prompts-advanced-usage.md 的 Zero-Shot CoT 与 APE 章节；OpenAI 六策略"分步推理"：
  https://github.com/dair-ai/Prompt-Engineering-Guide/blob/main/guides/prompts-advanced-usage.md
  https://promptingguide.ai/techniques/cot

## boundary（边界约束）
- 代表条目：`Respond "Unsure about answer" if not sure.`、`Don't make up facts.`（既有）；新增 `Don't touch unrelated configs.`、`List risks before risky operations.`
- 来源：`prompts-basic-usage.md` 原句；`prompts-reliability.md` 事实性章节（不确定即答 ?）；OpenAI 最佳实践：
  https://github.com/dair-ai/Prompt-Engineering-Guide/blob/main/guides/prompts-reliability.md

## role（角色设定）
- 既有代表条目：`Act as a senior firmware engineer.`、`Act as a code reviewer.`
- 本次从 prompts.csv 的角色型提示词提炼 11 组高频模式（中英各一条，共 20 条新目），例：
  - `Act as a Linux terminal.` / 「你是 Linux 终端模拟器」——出自 CSV "Linux Terminal"（只回终端输出、不解释）
  - `Act as an interviewer, one question at a time.` / 「像面试官一样逐题提问我」——出自 CSV "Job Interviewer"（逐题问答、等待回答）
  - `Act as a product manager writing PRDs.` / 「你是产品经理，帮我写 PRD」——出自 CSV "Product Manager"
  - `Act as a software development mentor.` / 「你是编程导师，带初学者」——出自 CSV "Knowledgeable Software Development Mentor"
  - 另含：data scientist、cyber security specialist、unit test expert、git expert、translator and improver、JavaScript console、senior architect
- 来源：prompts.chat（CC0）：
  https://raw.githubusercontent.com/f/prompts.chat/main/prompts.csv
  https://github.com/f/prompts.chat

## positive（正向指令）
- 代表条目：`Show an example first.`、`Include verification steps.`（既有）；新增 `Give a rollback plan.`、`Include a config example.`
- 来源：OpenAI 最佳实践"正向写法：说要做 X，而非不要做 Y"，示例驱动（few-shot）：
  https://platform.openai.com/docs/guides/prompt-engineering

## context（给上下文）——本次新增子类
- 代表条目：「以下是相关背景：」、`Context:`、「这是我当前的配置」、`Here is the error log:`、`Datasheet section attached.`、「场景是嵌入式开发」
- 依据：`prompts-reliability.md` 事实性章节 —— 把 ground truth（资料/日志/配置）作为上下文放入提示词可显著减少编造；`prompts-advanced-usage.md` 生成知识章节的 `Input:`/`Knowledge:` 前缀结构同理：
  https://github.com/dair-ai/Prompt-Engineering-Guide/blob/main/guides/prompts-reliability.md
  https://github.com/dair-ai/Prompt-Engineering-Guide/blob/main/guides/prompts-advanced-usage.md

## format（输出结构）——本次新增子类
- 代表条目：「输出为 JSON」、「用对比表」、`Output as a table.`、「每步给出命令」、`Three columns only.`、`Output as a diff.`
- 依据：`Desired format:`（既有，prompts-basic-usage）的推广；prompts.csv 中 "Teacher of React.js" 的 "Give me in response TABLE format ... three columns"、"Technology Transferer" 的 "in the following format: ..."：
  https://raw.githubusercontent.com/f/prompts.chat/main/prompts.csv

## iterate（迭代修正）——本次新增子类
- 代表条目：「分批输出，先给第一部分」、「不确定的地方标注出来」、`Wait for my confirmation each step.`、`Outline first; expand after I confirm.`、`Give two alternatives.`
- 依据：prompts.csv "Job Interviewer"（"Do not write all the conversation at once ... wait for my answers"）、"Gomoku player"（轮流走子）等交互式提示词的通用分步/确认模式：
  https://raw.githubusercontent.com/f/prompts.chat/main/prompts.csv

## style（语气风格）——本次新增子类
- 代表条目：「语气专业克制」、「避免营销腔」、`Explanation in plain language.`、`Like a peer discussion.`、`Serious technical style.`
- 依据：prompts.chat "Spoken English Teacher"（limiting the reply、语气克制）、"Philosophy Teacher"/"Math Teacher"（easy-to-understand manner）等语气类措辞；OpenAI 受众定位策略：
  https://raw.githubusercontent.com/f/prompts.chat/main/prompts.csv
  https://platform.openai.com/docs/guides/prompt-engineering

## nouns / commands
- 名词层 v2：在既有嵌入式领域（时钟树、DMA、Bootloader、FreeRTOS 等）基础上扩容两组方向：
  - 嵌入式补充（60 条）：RTOS 任务调度、看门狗喂狗、窗口看门狗、传感器融合、PID 调参、I2C 扫描、SPI 时序/模式、UART 帧格式、CAN 报文/滤波器、Modbus 帧格式/功能码、固件签名、A/B 分区、Bootloader 跳转、中断嵌套、NVIC 配置、抢占优先级、堆栈水位、环形缓冲区、卡尔曼滤波、Flash 磨损均衡、上电自检等；
  - AI/DSH 使用（40 条）：上下文窗口、系统提示词、Few-shot 示例、温度参数、Token 限制、会话分叉、子代理、质量门禁、思维链、零样本提示、RAG 检索增强、推理强度、修订台账、幽灵补全等。
  - 专有名词保留英文（NOR Flash、NVIC、SPI、RAG 等），与既有风格一致。
- 指令层：全部 38 条斜杠命令与 DSH 内置命令拼写逐字一致，本轮未新增。

## 质量约定
- 只收用户第一人称祈使句；中文条目 ≤40 字符；英文条目 ≤12 词；三层之间无重复 text；全部既有条目原样保留（构建脚本逐条核对通过：旧 nouns 108/108、旧 constraints 128/128、旧 commands 38/38）。

## 数据飞轮（v0.4 起的数据来源）

词库的「准确性」不再只来自静态收录，还有三条会自我强化的数据流：

1. 个人接受信号（本机 localStorage `dsh-ghost-completion.accepted.v1`）：每次虚影展示记 shown，TAB/→ 接受记 accepted。accepted>0 的候选跨层级冒泡到前排；展示 ≥8 次却从未被接受的条目沉底（不删除）。
2. 个人词包：控制台 `window.__ghostCompletion.exportPack()` 导出 ghost-pack.json（含 dicts/directions/popularity/learned）；`importPack(file)` 合并导入（计数取 max）。换机、备份、好友分享的通道。
3. 社区词包（GitHub/群文件分发的 ghost-pack.json）：放进插件包 `packs/` 目录即自动加载，包内条目作为附加候选、popularity 参与排序（本地已有记录的条目以本人数据优先）。模板 schema 与导出格式同构（schemaVersion 1）。

模型预测层的「集体智能」由基础模型承担（每个用户共享同一模型的数据红利）；词库层与方向层的飞轮由上述三层承载。
