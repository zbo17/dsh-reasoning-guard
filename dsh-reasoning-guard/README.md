# Reasoning guard / 思考收束

## 中文速览

目标是**减少思考空转，让模型把思考用在真正推进任务的事情上**，而不是一到阈值就把任务终止。

- **流内结构重复**：观察 `llm/stream` 的推理文本，命中逐字周期（`reasoning-cycle`）或短语池重排（`reasoning-lines`）时，在**本次模型调用内部**截断：闭合打开的 text/reasoning block，补一个 `finish stop`，然后注入任务导向的纠正（steer 或 idle 后续跑）。不取消整个回合。
- **跨调用停滞**：每次调用结束后判断它是否“没有可见输出”或“复述了上一次调用的大部分推理材料”；连续 `maxStalledCalls` 次才反应，先 steer，`maxFires` 用尽后才升级为最终收束。
- **预算兜底**：连续无产出思考超时只 steer；每回合步数超限才最终收束（`cancel + followup`）。
- **语义犹豫信号**：保留原有词表评分，但默认 `patternMode: 'off'`；可设为 `'warn'`（只记录）或 `'steer'`（轻提示），不再直接取消回合。
- **自动消息分级**：非最终消息用 `continuePrompt`（“停止复述，执行下一步”），并带 `source.final: false`；只有最终收束用 `summaryPrompt` 且 `source.final: true`。`guardAlreadyConsumed` 只认最终收束，不会被轻推消息误判。
- **语言**：默认跟随宿主 `locale` 设置选择中文/英文默认文案，所有文案可用配置覆盖。
- **范围**：只观察主会话；`subagent` / `side` 不处理。推理不流式时结构检测无信号，预算兜底仍然有效。

## 安装

从 GitHub 安装：

```powershell
dsh plugin --profile <profile> add -w github:zbo17/dsh-reasoning-guard
```

`<profile>` 按实际环境填写（例如 `desktop` 或 `web`）。插件是纯 JavaScript，没有构建脚本；安装后在 Plugins 页面确认启用，并建议新开一个会话验证。

## 行为

### 1. 流内截断（`llm/stream`）

对每个 agent-loop 的流式模型调用：

- 只过滤 `isAgentLoopRequest(options)` 且能通过 `sessionId` 找到主会话 agent 的调用；
- 累积每次调用的推理文本和打开的 block；
- 每收到一个 `reasoning-delta` 就喂给检测器，命中后：
  - 若打开的 block 中有 `tool-call`，**放弃截断**（避免执行参数不完整的调用），只记日志，等调用结束后由其他规则处理；
  - 否则先尝试发送纠正（`breakCorrection` 默认开启；`resumeAfterBreak` 打开时改为在 `whenIdle()` 后 `followup`），再输出每个打开 block 的 `block-end`，最后输出 `{ type: 'finish', reason: { kind: 'stop' } }`，并从 wrapper 返回；
- 截断只结束本次调用，回合正常收尾，会话继续可用；不走 `error` finish，避免 UI 渲染失败和后续消息无法被领取。

### 2. 跨调用停滞

调用自然结束后把 `{ hasOutput, reasoning }` 交给停滞检测器：

- 推理长度 < `stallMinReasoningChars`：忽略，不清空已有计数；
- `hasOutput === false`（没有 text 也没有 tool-call）→ `reasoning-only`；
- 本次推理的 4-gram 与上一次调用的**包含度** ≥ `similarityThreshold` → `repeated-material`；
- 否则视为真实进展并清零计数；
- 连续 `maxStalledCalls` 次触发；先 `steer`，`maxFires` 用尽后由下一触发走最终收束。

### 3. 最终收束

- 动作仍为 `agent.cancel({ kind: 'hook', reason: 'reasoning-guard:<cause>:<n>' }, { keepInbox })` 后立即 `followup` 收束消息；
- 只用于：每回合步数预算超限，或 `maxFires` 用尽后的再次触发；
- 每个用户提示最多一次最终收束，持久化日志里的 `source.final: true` 用于跨重载去重；
- 插件加载时如果当前回合正在运行，仍然等下一个新人类提示才开始干预。

### 4. 日志

每次动作写一行 `reasoning-guard: {JSON}` 到 Host 日志，包含 `cause`（`pattern`、`time`、`steps`、`stalled`、`repeat`）、`observed`、`limits`、`action`、`result`；截断记录规则名（`reasoning-cycle` / `reasoning-lines`）和重复字符数。跳过记录用 `reasoning-guard.skip`，原因包括 `pattern-disabled`、`pending-wrap-up`、`agent-not-running`、`waiting-for-new-human-prompt`、`prompt-already-wrapped`、`cooldown`、`other-guard`、`open-tool-call`、`max-fires` 等。不记录思考原文、用户内容或工具参数。

## 配置

全部字段可选；非法值在激活时直接报错。省略字段使用默认值（英文环境使用英文默认文案）。

| 字段 | 默认 | 含义 |
|---|---|---|
| `maxReasoningMs` | `120000` | 单个连续推理段的时间上限；到点只 steer |
| `maxStepsPerTurn` | `32` | 每回合最大不同 step 数；超限最终收束；`0` 关闭 |
| `minReasoningMs` | `8000` | 语义模式的最小推理时间 |
| `minReasoningChars` | `400` | 语义模式的最小推理字符数 |
| `windowChars` | `1000` | 语义模式保留的推理窗口 |
| `proximityChars` | `120` | 反转/风险信号的配对距离 |
| `scoreThreshold` | `2` | 语义触发分数 |
| `graceMs` | `700` | 语义候选等待时间；期间出现最终输出/工具调用会取消 |
| `patternMode` | `off` | `off` / `warn` / `steer`；`steer` 走轻提示与 `maxFires` |
| `maxStalledCalls` | `3` | 连续停滞调用次数 |
| `stallMinReasoningChars` | `2048` | 参与跨调用判定的最小推理长度 |
| `similarityThreshold` | `0.8` | 跨调用包含度阈值；`0` 关闭复述判定 |
| `maxRepeatedReasoningCycleChars` | `512` | 逐字周期上限；`0` 关闭 |
| `minRepeatedReasoningCycleChars` | `512` | 周期规则最小重复跨度 |
| `maxRepeatedReasoningLineChars` | `2048` | 重复行质量阈值；`0` 关闭 |
| `minRepeatedReasoningLineCoverage` | `0.6` | 重复行覆盖率 |
| `minRepeatedReasoningLineConcentration` | `4` | 行词汇集中度护栏；抵挡“同一段代码贴两遍” |
| `maxFires` | `4` | 每个用户提示内结构性干预上限；用尽后升级为最终收束 |
| `cooldownMs` | `2000` | 连续注入冷却；也用于检查其他守护最近的通知 |
| `breakCorrection` | `true` | 截断时发送任务导向纠正 |
| `resumeAfterBreak` | `false` | 截断时改为等 `whenIdle()` 后 followup 纠正（与 immediate steer 二选一） |
| `continuePrompt` | 见下 | 非最终提示正文 |
| `summaryPrompt` | 见下 | 最终收束正文 |
| `noticeSummaryPattern/Time/Steps/Stalled/Repeat` | 内置 | 各原因的一行折叠摘要 |
| `patterns` | 内置 | 语义词表（`reversal` / `risk` / `contrast`） |
| `keepInbox` | `true` | 最终收束取消时保留排队输入 |

默认 `continuePrompt`：

```text
【继续推进】检测到你的思考在重复或停滞，但没有产生新的进展。

停止复述已经说过的推理，直接执行任务的下一步：调用需要的工具，或给出可执行的产出。不要提前收尾，也不要只给结论。
```

默认 `summaryPrompt` 仍是“当前结论与置信度 / 已排除方向 / 未验证假设或风险 / 下一步”的收束模板，只在最后一级使用。

## 与循环守护（dsh-loop-guard）共存

两个插件都在时，推理侧可能被重复处理。推荐二选一：

- **推荐**：让思考收束负责推理侧（`reasoning-cycle`、`reasoning-lines`、跨调用停滞与任务推进），循环守护保留可见输出侧；在 profile 配置中把循环守护的 `maxRepeatedReasoningCycleChars` 与 `maxRepeatedReasoningLineChars` 设为 `0`。
- 或让思考收束先只负责跨调用停滞与 steer，推理侧截断暂时留给循环守护。

思考收束在注入前会检查最近 30 条用户消息中是否有 `loop-guard` / `reasoning-guard` 的近期通知，并在冷却期内跳过重复 steer；但待处理队列中的消息不一定已进入持久化日志，所以配置层面的职责划分仍然是最可靠的。

## 结构性算法的来源

`lib/structural.js` 的逐字周期、短语池集中度和跨调用包含度算法改编自 [dsh-loop-guard](https://github.com/MrWeiCodes/dsh-loop-guard)（MIT）；许可文本见 `LICENSE-LOOP-GUARD`。

## 从 v1 升级

- 默认行为变化：语义信号默认关闭（`patternMode: 'off'`），时间预算到点改为 steer，步数预算默认 32，时间预算默认 120 秒。
- v1 生成的旧收束消息没有 `source.final` 字段，仍按“最终收束”识别；如果当前用户提示已经有旧的收束消息，v2 会等下一个新的人类提示才开始新的干预预算。
- 新消息带 `source.final: false`（轻推/纠错）或 `true`（最终收束），用于区分去重。

## 开发

```powershell
node --test
```

测试覆盖：语义评分与 warm-up、配置校验与语言默认值、时间/步数预算、轻推与最终收束的区分、按原因去重、流内周期截断与 block 协议、tool-call 打开时放弃截断、跨调用停滞与 `maxFires` 升级、`whenIdle` 续跑、与其他守护的冷却去重、短语池集中度护栏以及真实周期的反例样本。

用插件运行时同一套检测器离线回放会话：

```powershell
node tools/analyze-session.mjs <session.jsonl | session.v4.jsonl.zstd> [--json]
```
