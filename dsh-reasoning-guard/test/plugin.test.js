import test from 'node:test'
import assert from 'node:assert/strict'
import {
  apply,
  createGuardMessage,
  guardAlreadyConsumed,
  latestHumanMessageId,
  GUARD_SOURCE_KIND,
} from '../index.js'
import { normalizeConfig } from '../lib/detector.js'
import {
  FakeAgent,
  FakeHostContext,
  TRIGGERING_REASONING,
  endFrame,
  installGuard,
  reasoningFrame,
  runStream,
  setApplyGuard,
  sleep,
  startFrame,
  textFrame,
} from '../test-support/helpers.js'

const testDeps = { isAgentLoopRequest: () => true }
setApplyGuard((root, config, deps) => apply(root, config, deps ?? testDeps))

const FAST = {
  minReasoningMs: 0,
  minReasoningChars: 0,
  graceMs: 30,
  maxReasoningMs: 5000,
  patternMode: 'steer',
  cooldownMs: 0,
  maxRepeatedReasoningCycleChars: 0,
  maxRepeatedReasoningLineChars: 0,
  stallMinReasoningChars: 1000000,
  summaryPrompt: '请收束并给出当前结论。',
  continuePrompt: '继续推进任务。',
}

function cleanup(root, agent, t) {
  t.after(() => {
    root.dispose()
    agent.ctx.dispose()
  })
}

function emitStart(agent, attemptId = 'a1', turn = 1, step = 1) {
  agent.status = 'running'
  agent.emitStream(startFrame(attemptId, turn, step))
}

function emitPattern(agent, attemptId = 'a1', text = TRIGGERING_REASONING) {
  agent.emitStream(reasoningFrame(attemptId, text))
}

function structuredLogs(root) {
  const prefix = 'reasoning-guard: '
  return root.logs
    .filter(entry => typeof entry.message === 'string' && entry.message.startsWith(prefix))
    .map((entry) => {
      try {
        return JSON.parse(entry.message.slice(prefix.length))
      } catch {
        return null
      }
    })
    .filter(Boolean)
}

function streamChunk(type, extra = {}) {
  return { type, ...extra }
}

function reasoningCall(text, { hasOutput = false } = {}) {
  const chunks = [
    streamChunk('block-start', { index: 0, blockType: 'reasoning' }),
    streamChunk('reasoning-delta', { index: 0, text }),
    streamChunk('block-end', { index: 0, block: { type: 'reasoning', text } }),
  ]
  if (hasOutput) {
    chunks.push(
      streamChunk('block-start', { index: 1, blockType: 'text' }),
      streamChunk('text-delta', { index: 1, text: 'done' }),
      streamChunk('block-end', { index: 1, block: { type: 'text', text: 'done' } }),
    )
  }
  chunks.push(streamChunk('finish', { reason: { kind: 'stop' } }))
  return chunks
}

test('a pattern trigger nudges with steer and does not cancel the turn', async (t) => {
  const { root, agent } = installGuard(FAST)
  cleanup(root, agent, t)
  agent.addHumanMessage()
  emitStart(agent)
  emitPattern(agent)

  await sleep(100)
  assert.equal(agent.cancelCalls.length, 0)
  assert.equal(agent.followupCalls.length, 0)
  assert.equal(agent.steerCalls.length, 1)
  const message = agent.steerCalls[0]
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, GUARD_SOURCE_KIND)
  assert.equal(message.source.form, 'notice')
  assert.equal(message.source.final, false)
  assert.equal(message.content[0].text, FAST.continuePrompt)
  assert.equal(Object.isFrozen(message), true)

  const records = structuredLogs(root)
  const trigger = records.find(record => record.event === 'reasoning-guard.trigger')
  assert.ok(trigger)
  assert.equal(trigger.cause, 'pattern')
  assert.equal(trigger.action, 'steer')
  assert.equal(trigger.result, 'steer-queued')
  assert.equal(trigger.sessionId, 'session-1')
  assert.ok(trigger.observed.score >= 2)
  assert.equal(JSON.stringify(records).includes(TRIGGERING_REASONING), false)
})

test('patternMode off records nothing actionable and patternMode warn does not steer', async (t) => {
  const off = installGuard({ ...FAST, patternMode: 'off' })
  cleanup(off.root, off.agent, t)
  off.agent.addHumanMessage()
  emitStart(off.agent)
  emitPattern(off.agent)
  await sleep(80)
  assert.equal(off.agent.steerCalls.length, 0)

  const warn = installGuard({ ...FAST, patternMode: 'warn' })
  cleanup(warn.root, warn.agent, t)
  warn.agent.addHumanMessage()
  emitStart(warn.agent)
  emitPattern(warn.agent)
  await sleep(80)
  assert.equal(warn.agent.steerCalls.length, 0)
  const record = structuredLogs(warn.root).find(entry => entry.event === 'reasoning-guard.trigger')
  assert.equal(record.action, 'warn')
  assert.equal(record.result, 'logged')
})

test('a time-budget trigger steers instead of cancelling', async (t) => {
  const { root, agent } = installGuard({
    ...FAST,
    maxReasoningMs: 30,
    minReasoningChars: 100000,
  })
  cleanup(root, agent, t)
  agent.addHumanMessage()
  emitStart(agent)
  agent.emitStream(reasoningFrame('a1', '持续思考中'))

  await sleep(120)
  assert.equal(agent.cancelCalls.length, 0)
  assert.equal(agent.followupCalls.length, 0)
  assert.equal(agent.steerCalls.length, 1)
  assert.equal(agent.steerCalls[0].source.final, false)
  const trigger = structuredLogs(root).find(record => record.event === 'reasoning-guard.trigger')
  assert.equal(trigger.cause, 'time')
  assert.equal(trigger.action, 'steer')
})

test('final text before the grace period prevents a pattern nudge', async (t) => {
  const { root, agent } = installGuard({ ...FAST, graceMs: 60 })
  cleanup(root, agent, t)
  agent.addHumanMessage()
  emitStart(agent)
  emitPattern(agent)
  agent.emitStream(textFrame('a1'))

  await sleep(160)
  assert.equal(agent.steerCalls.length, 0)
  assert.equal(agent.cancelCalls.length, 0)
})

test('the per-turn step budget ends with a final wrap-up', async (t) => {
  const { root, agent } = installGuard({ ...FAST, maxStepsPerTurn: 3 })
  cleanup(root, agent, t)
  agent.addHumanMessage()

  for (let step = 1; step <= 3; step += 1) {
    emitStart(agent, `a${step}`, 1, step)
    agent.emitStream(endFrame(`a${step}`))
  }
  await sleep(30)
  assert.equal(agent.cancelCalls.length, 0)

  emitStart(agent, 'a4', 1, 4)
  await sleep(80)
  assert.equal(agent.cancelCalls.length, 1)
  assert.match(agent.cancelCalls[0].cause.reason, /^reasoning-guard:steps:/)
  assert.equal(agent.followupCalls.length, 1)
  const message = agent.followupCalls[0]
  assert.equal(message.source.final, true)
  assert.equal(message.content[0].text, FAST.summaryPrompt)
  assert.equal(message.source.summary, '检测到多步工具循环，已要求模型收束')
  const trigger = structuredLogs(root).find(record => record.event === 'reasoning-guard.trigger')
  assert.equal(trigger.cause, 'steps')
  assert.equal(trigger.action, 'cancel+wrap-up')
  assert.equal(trigger.result, 'wrap-up-queued')
  assert.equal(trigger.observed.steps, 4)
  assert.equal(trigger.limits.maxStepsPerTurn, 3)
})

test('one final wrap-up per human prompt, with duplicates blocked while queued', async (t) => {
  const { root, agent } = installGuard({ ...FAST, maxStepsPerTurn: 1 })
  cleanup(root, agent, t)
  agent.addHumanMessage()

  emitStart(agent, 'a1', 1, 1)
  agent.emitStream(endFrame('a1'))
  emitStart(agent, 'a2', 1, 2)
  await sleep(80)
  assert.equal(agent.cancelCalls.length, 1)
  assert.equal(agent.followupCalls.length, 1)

  agent.emitStream(endFrame('a2'))
  emitStart(agent, 'a3', 1, 3)
  await sleep(60)
  assert.equal(agent.cancelCalls.length, 1)
  assert.equal(agent.followupCalls.length, 1)

  const message = agent.followupCalls[0]
  agent.addGuardMessage(message)
  agent.emitClaimed(message)
  agent.emitStream(endFrame('a3'))
  emitStart(agent, 'a4', 1, 4)
  await sleep(60)
  assert.equal(agent.cancelCalls.length, 1)

  agent.addHumanMessage()
  agent.emitStream(endFrame('a4'))
  emitStart(agent, 'a5', 2, 1)
  agent.emitStream(endFrame('a5'))
  emitStart(agent, 'a6', 2, 2)
  await sleep(80)
  assert.equal(agent.cancelCalls.length, 2)
  assert.equal(agent.followupCalls.length, 2)
})

test('retrying the same step does not consume step budget', async (t) => {
  const { root, agent } = installGuard({ ...FAST, maxStepsPerTurn: 2 })
  cleanup(root, agent, t)
  agent.addHumanMessage()

  emitStart(agent, 'a1', 1, 1)
  agent.emitStream(endFrame('a1'))
  emitStart(agent, 'a1-retry', 1, 1)
  agent.emitStream(endFrame('a1-retry'))
  emitStart(agent, 'a2', 1, 2)
  agent.emitStream(endFrame('a2'))
  await sleep(30)
  assert.equal(agent.cancelCalls.length, 0)

  emitStart(agent, 'a3', 1, 3)
  await sleep(80)
  assert.equal(agent.cancelCalls.length, 1)
  assert.match(agent.cancelCalls[0].cause.reason, /^reasoning-guard:steps:/)
})

test('a new turn resets the step budget', async (t) => {
  const { root, agent } = installGuard({ ...FAST, maxStepsPerTurn: 2 })
  cleanup(root, agent, t)
  agent.addHumanMessage()

  for (let step = 1; step <= 2; step += 1) {
    emitStart(agent, `t1a${step}`, 1, step)
    agent.emitStream(endFrame(`t1a${step}`))
  }
  await sleep(20)
  assert.equal(agent.cancelCalls.length, 0)

  agent.addHumanMessage()
  for (let step = 1; step <= 2; step += 1) {
    emitStart(agent, `t2a${step}`, 2, step)
    agent.emitStream(endFrame(`t2a${step}`))
  }
  await sleep(20)
  assert.equal(agent.cancelCalls.length, 0)

  emitStart(agent, 't2a3', 2, 3)
  await sleep(80)
  assert.equal(agent.cancelCalls.length, 1)
  assert.match(agent.cancelCalls[0].cause.reason, /^reasoning-guard:steps:/)
})

test('maxStepsPerTurn: 0 disables the step budget', async (t) => {
  const { root, agent } = installGuard({ ...FAST, maxStepsPerTurn: 0 })
  cleanup(root, agent, t)
  agent.addHumanMessage()

  for (let step = 1; step <= 20; step += 1) {
    emitStart(agent, `a${step}`, 1, step)
    agent.emitStream(endFrame(`a${step}`))
  }
  await sleep(50)
  assert.equal(agent.cancelCalls.length, 0)
})

test('subagent and side sessions are not watched', async (t) => {
  for (const origin of ['subagent', 'side']) {
    const { root, agent } = installGuard(FAST, { origin })
    cleanup(root, agent, t)
    emitStart(agent)
    emitPattern(agent)
    await sleep(80)
    assert.equal(agent.steerCalls.length, 0)
    assert.equal(agent.cancelCalls.length, 0)
  }
})

test('existing live agents are attached at startup', async (t) => {
  const agent = new FakeAgent()
  const root = new FakeHostContext({
    agents: {
      list: () => [agent],
      get: (sessionId) => (sessionId === agent.id ? agent : undefined),
    },
  })
  apply(root, FAST, testDeps)
  t.after(() => {
    root.dispose()
    agent.ctx.dispose()
  })

  agent.addHumanMessage()
  emitStart(agent)
  emitPattern(agent)
  await sleep(100)
  assert.equal(agent.steerCalls.length, 1)
})

test('a plugin loaded during a running turn waits for a new human prompt', async (t) => {
  const agent = new FakeAgent({ status: 'running' })
  agent.addHumanMessage('h-1')
  const root = new FakeHostContext({
    agents: {
      list: () => [agent],
      get: (sessionId) => (sessionId === agent.id ? agent : undefined),
    },
  })
  apply(root, FAST, testDeps)
  t.after(() => {
    root.dispose()
    agent.ctx.dispose()
  })

  emitStart(agent)
  emitPattern(agent)
  await sleep(100)
  assert.equal(agent.steerCalls.length, 0)
  const skip = structuredLogs(root).find(record => record.event === 'reasoning-guard.skip')
  assert.ok(skip)
  assert.equal(skip.cause, 'pattern')
  assert.equal(skip.reason, 'waiting-for-new-human-prompt')

  agent.addHumanMessage('h-2')
  agent.emitStream(endFrame('a1'))
  emitStart(agent, 'a2', 2)
  emitPattern(agent, 'a2')
  await sleep(100)
  assert.equal(agent.steerCalls.length, 1)
})

test('disposing the plugin removes agent listeners', async (t) => {
  const { root, agent } = installGuard(FAST)
  t.after(() => agent.ctx.dispose())
  agent.addHumanMessage()
  emitStart(agent)
  emitPattern(agent)
  await sleep(100)
  assert.equal(agent.steerCalls.length, 1)

  root.dispose()
  emitStart(agent, 'a2', 2)
  emitPattern(agent, 'a2')
  await sleep(80)
  assert.equal(agent.steerCalls.length, 1)
})

test('guard markers distinguish nudges from final wrap-ups', () => {
  const agent = new FakeAgent()
  assert.equal(guardAlreadyConsumed(agent), false)
  assert.equal(latestHumanMessageId(agent), null)

  agent.addHumanMessage('h-1')
  assert.equal(guardAlreadyConsumed(agent), false)
  assert.equal(latestHumanMessageId(agent), 'h-1')
  agent.events.push({ type: 'user/message', data: { source: { kind: 'runtime' } } })
  assert.equal(guardAlreadyConsumed(agent), false)
  assert.equal(latestHumanMessageId(agent), 'h-1')

  const config = normalizeConfig(FAST)
  const nudge = createGuardMessage(config, 'stalled', { final: false })
  agent.addGuardMessage(nudge)
  assert.equal(guardAlreadyConsumed(agent), false)

  const finalMessage = createGuardMessage(config, 'steps', { final: true })
  agent.addGuardMessage(finalMessage)
  assert.equal(guardAlreadyConsumed(agent), true)
  assert.equal(latestHumanMessageId(agent), 'h-1')

  agent.addHumanMessage('h-2')
  assert.equal(guardAlreadyConsumed(agent), false)
  assert.equal(latestHumanMessageId(agent), 'h-2')
})

test('cause-specific notice summaries are configurable', () => {
  const config = normalizeConfig({
    ...FAST,
    noticeSummaryPattern: 'Hesitation signal detected',
    noticeSummaryTime: 'Reasoning budget exceeded',
    noticeSummarySteps: 'Step budget exceeded',
    noticeSummaryStalled: 'Reasoning stalled',
    noticeSummaryRepeat: 'Reasoning repeated',
  })
  assert.equal(createGuardMessage(config, 'pattern', { final: false }).source.summary, 'Hesitation signal detected')
  assert.equal(createGuardMessage(config, 'time', { final: false }).source.summary, 'Reasoning budget exceeded')
  assert.equal(createGuardMessage(config, 'steps', { final: true }).source.summary, 'Step budget exceeded')
  assert.equal(createGuardMessage(config, 'stalled', { final: false }).source.summary, 'Reasoning stalled')
  assert.equal(createGuardMessage(config, 'repeat', { final: false }).source.summary, 'Reasoning repeated')
  assert.equal(createGuardMessage(config, 'steps', { final: true }).content[0].text, FAST.summaryPrompt)
  assert.equal(createGuardMessage(config, 'steps', { final: false }).content[0].text, FAST.continuePrompt)
})

test('a repetitive reasoning stream is cut inside the call and steered back to the task', async (t) => {
  const template = '思考下一步该做什么。'
  const repeated = template.repeat(8)
  const config = {
    ...FAST,
    patternMode: 'off',
    maxRepeatedReasoningCycleChars: 64,
    minRepeatedReasoningCycleChars: 64,
    maxRepeatedReasoningLineChars: 0,
    maxFires: 5,
    breakCorrection: true,
  }
  const { root, agent } = installGuard(config)
  cleanup(root, agent, t)
  agent.addHumanMessage()
  agent.status = 'running'
  const chunks = [
    streamChunk('block-start', { index: 0, blockType: 'reasoning' }),
    streamChunk('reasoning-delta', { index: 0, text: repeated }),
  ]
  const output = await runStream(root, { sessionId: agent.id }, chunks)
  await sleep(50)

  assert.equal(agent.steerCalls.length, 1)
  assert.equal(agent.cancelCalls.length, 0)
  const message = agent.steerCalls[0]
  assert.equal(message.source.final, false)
  assert.equal(message.content[0].text, FAST.continuePrompt)
  assert.deepEqual(output.at(-2), {
    type: 'block-end',
    index: 0,
    block: { type: 'reasoning', text: repeated },
  })
  assert.deepEqual(output.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  const trigger = structuredLogs(root).find(
    record => record.event === 'reasoning-guard.trigger' && record.result === 'stream-cut',
  )
  assert.equal(trigger.cause, 'repeat')
  assert.equal(trigger.action, 'break+steer')
  assert.equal(trigger.result, 'stream-cut')
  assert.ok(trigger.observed.repeatedChars >= 64)
  assert.equal(trigger.observed.rule, 'reasoning-cycle')
})

test('a non-agent-loop stream is passed through untouched', async (t) => {
  const { root, agent } = installGuard({
    ...FAST,
    patternMode: 'off',
    maxRepeatedReasoningCycleChars: 64,
    minRepeatedReasoningCycleChars: 64,
  }, { deps: { isAgentLoopRequest: () => false } })
  cleanup(root, agent, t)
  agent.addHumanMessage()
  agent.status = 'running'
  const chunks = [
    streamChunk('block-start', { index: 0, blockType: 'reasoning' }),
    streamChunk('reasoning-delta', { index: 0, text: '思考下一步该做什么。'.repeat(8) }),
  ]
  const output = await runStream(root, { sessionId: agent.id }, chunks)
  assert.deepEqual(output, chunks)
  assert.equal(agent.steerCalls.length, 0)
})

test('an open tool-call block prevents an unsafe mid-stream cut', async (t) => {
  const config = {
    ...FAST,
    patternMode: 'off',
    maxRepeatedReasoningCycleChars: 64,
    minRepeatedReasoningCycleChars: 64,
    stallMinReasoningChars: 100000,
  }
  const { root, agent } = installGuard(config)
  cleanup(root, agent, t)
  agent.addHumanMessage()
  agent.status = 'running'
  const chunks = [
    streamChunk('block-start', { index: 0, blockType: 'reasoning' }),
    streamChunk('block-start', { index: 1, blockType: 'tool-call' }),
    streamChunk('reasoning-delta', { index: 0, text: '思考下一步该做什么。'.repeat(8) }),
  ]
  const output = await runStream(root, { sessionId: agent.id }, chunks)
  assert.deepEqual(output, chunks)
  assert.equal(agent.steerCalls.length, 0)
  const skip = structuredLogs(root).find(record => record.event === 'reasoning-guard.skip')
  assert.equal(skip.reason, 'open-tool-call')
})

test('consecutive reasoning-only calls stall and trigger a steer', async (t) => {
  const config = {
    ...FAST,
    patternMode: 'off',
    maxRepeatedReasoningCycleChars: 0,
    maxRepeatedReasoningLineChars: 0,
    stallMinReasoningChars: 20,
    maxStalledCalls: 2,
    maxFires: 5,
  }
  const { root, agent } = installGuard(config)
  cleanup(root, agent, t)
  agent.addHumanMessage()
  agent.status = 'running'

  await runStream(root, { sessionId: agent.id }, reasoningCall('第一轮思考内容足够长，没有任何可见输出，只是继续推演。'))
  await sleep(10)
  assert.equal(agent.steerCalls.length, 0)

  await runStream(root, { sessionId: agent.id }, reasoningCall('第二轮思考内容足够长，但仍然没有任何可见输出，只是继续推演。'))
  await sleep(20)
  assert.equal(agent.steerCalls.length, 1)
  const message = agent.steerCalls[0]
  assert.equal(message.source.final, false)
  assert.equal(message.content[0].text, FAST.continuePrompt)
  const trigger = structuredLogs(root).find(record => record.event === 'reasoning-guard.trigger')
  assert.equal(trigger.cause, 'stalled')
  assert.equal(trigger.action, 'steer')
  assert.equal(trigger.observed.stalledReason, 'reasoning-only')
})

test('maxFires escalates a stalled run to the final wrap-up', async (t) => {
  const config = {
    ...FAST,
    patternMode: 'off',
    maxRepeatedReasoningCycleChars: 0,
    maxRepeatedReasoningLineChars: 0,
    stallMinReasoningChars: 20,
    maxStalledCalls: 1,
    maxFires: 1,
  }
  const { root, agent } = installGuard(config)
  cleanup(root, agent, t)
  agent.addHumanMessage()
  agent.status = 'running'

  await runStream(root, { sessionId: agent.id }, reasoningCall('第一轮思考内容足够长，没有任何可见输出，只是继续推演。'))
  await sleep(20)
  assert.equal(agent.steerCalls.length, 1)
  assert.equal(agent.cancelCalls.length, 0)

  await runStream(root, { sessionId: agent.id }, reasoningCall('第二轮思考内容足够长，仍然没有任何可见输出，只是继续推演。'))
  await sleep(20)
  assert.equal(agent.steerCalls.length, 1)
  assert.equal(agent.cancelCalls.length, 1)
  assert.equal(agent.followupCalls.length, 1)
  assert.equal(agent.followupCalls[0].source.final, true)
  assert.equal(agent.followupCalls[0].content[0].text, FAST.summaryPrompt)
})

test('an in-call cut after maxFires still cuts but stops adding corrections', async (t) => {
  const config = {
    ...FAST,
    patternMode: 'off',
    maxRepeatedReasoningCycleChars: 64,
    minRepeatedReasoningCycleChars: 64,
    maxRepeatedReasoningLineChars: 0,
    stallMinReasoningChars: 20,
    maxStalledCalls: 1,
    maxFires: 1,
  }
  const { root, agent } = installGuard(config)
  cleanup(root, agent, t)
  agent.addHumanMessage()
  agent.status = 'running'

  await runStream(root, { sessionId: agent.id }, reasoningCall('第一轮思考内容足够长，没有任何可见输出，只是继续推演。'))
  await sleep(20)
  assert.equal(agent.steerCalls.length, 1)

  const chunks = [
    streamChunk('block-start', { index: 0, blockType: 'reasoning' }),
    streamChunk('reasoning-delta', { index: 0, text: '思考下一步该做什么。'.repeat(8) }),
  ]
  const output = await runStream(root, { sessionId: agent.id }, chunks)
  await sleep(20)
  assert.equal(output.at(-1).type, 'finish')
  assert.equal(agent.steerCalls.length, 1)
  assert.equal(agent.cancelCalls.length, 0)
  const cut = structuredLogs(root).find(
    record => record.event === 'reasoning-guard.trigger' && record.result === 'stream-cut',
  )
  assert.equal(cut.action, 'break')
})

test('resumeAfterBreak waits for idle and follows up with the continuation prompt', async (t) => {
  const template = '思考下一步该做什么。'
  const config = {
    ...FAST,
    patternMode: 'off',
    maxRepeatedReasoningCycleChars: 64,
    minRepeatedReasoningCycleChars: 64,
    maxRepeatedReasoningLineChars: 0,
    breakCorrection: true,
    resumeAfterBreak: true,
  }
  const { root, agent } = installGuard(config)
  cleanup(root, agent, t)
  agent.addHumanMessage()
  agent.status = 'running'
  const chunks = [
    streamChunk('block-start', { index: 0, blockType: 'reasoning' }),
    streamChunk('reasoning-delta', { index: 0, text: template.repeat(8) }),
  ]
  await runStream(root, { sessionId: agent.id }, chunks)
  await sleep(20)
  assert.equal(agent.whenIdleCalls, 1)
  assert.equal(agent.steerCalls.length, 0)
  assert.equal(agent.followupCalls.length, 1)
  assert.equal(agent.followupCalls[0].content[0].text, FAST.continuePrompt)
  assert.equal(agent.followupCalls[0].source.final, false)
})

test('a recent loop-guard notice suppresses a duplicate steer but still cuts the stream', async (t) => {
  const template = '思考下一步该做什么。'
  const config = {
    ...FAST,
    patternMode: 'off',
    maxRepeatedReasoningCycleChars: 64,
    minRepeatedReasoningCycleChars: 64,
    maxRepeatedReasoningLineChars: 0,
    cooldownMs: 10000,
  }
  const { root, agent } = installGuard(config)
  cleanup(root, agent, t)
  agent.addHumanMessage()
  agent.status = 'running'
  agent.events.push({
    type: 'user/message',
    time: Date.now(),
    data: { id: 'loop-guard-nudge', source: { kind: 'loop-guard', form: 'notice', summary: 'stalled' } },
  })
  const chunks = [
    streamChunk('block-start', { index: 0, blockType: 'reasoning' }),
    streamChunk('reasoning-delta', { index: 0, text: template.repeat(8) }),
  ]
  const output = await runStream(root, { sessionId: agent.id }, chunks)
  assert.equal(output.at(-1).type, 'finish')
  assert.equal(agent.steerCalls.length, 0)
  const skip = structuredLogs(root).find(record => record.event === 'reasoning-guard.skip' && record.reason === 'other-guard')
  assert.ok(skip)
})

test('a pending loop-guard notice in the inbox suppresses a duplicate steer', async (t) => {
  const template = '思考下一步该做什么。'
  const config = {
    ...FAST,
    patternMode: 'off',
    maxRepeatedReasoningCycleChars: 64,
    minRepeatedReasoningCycleChars: 64,
    maxRepeatedReasoningLineChars: 0,
    cooldownMs: 10000,
  }
  const { root, agent } = installGuard(config)
  cleanup(root, agent, t)
  agent.addHumanMessage()
  agent.status = 'running'
  agent.inbox = {
    nextTurn: [],
    nextStep: [{ id: 'pending-loop-guard', source: { kind: 'loop-guard', form: 'notice', summary: 'stalled' } }],
  }
  const chunks = [
    streamChunk('block-start', { index: 0, blockType: 'reasoning' }),
    streamChunk('reasoning-delta', { index: 0, text: template.repeat(8) }),
  ]
  const output = await runStream(root, { sessionId: agent.id }, chunks)
  assert.equal(output.at(-1).type, 'finish')
  assert.equal(agent.steerCalls.length, 0)
})
