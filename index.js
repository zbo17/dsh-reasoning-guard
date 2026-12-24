import { randomUUID } from 'node:crypto'
import { normalizeConfig, ReasoningDetector } from './lib/detector.js'
import { readLanguage } from './lib/language.js'
import { ReasoningLoopBreaker, StallDetector } from './lib/structural.js'

export const name = 'reasoning-guard'

/** Source marker carried by every automatic message this plugin injects. */
export const GUARD_SOURCE_KIND = 'reasoning-guard'

/** Source kind of an ordinary human prompt admitted by DSH. */
const HUMAN_SOURCE_KIND = 'user'

/** Other guards whose recent notice should suppress a duplicate nudge. */
const OTHER_GUARD_SOURCE_KINDS = new Set([GUARD_SOURCE_KIND, 'loop-guard'])

/** Bound for the one-line context summary shown by clients. */
const NOTICE_SUMMARY_MAX_CHARS = 120

/**
 * The running host resolves bundled packages from the DSH installation. Tests
 * run under plain Node without that graph, so a missing helper simply disables
 * the stream-level guard and leaves the existing turn-level guard in place.
 */
let runtimeIsAgentLoopRequest
try {
  const llm = await import('@deepseek-ai/dsh-llm')
  runtimeIsAgentLoopRequest = llm.isAgentLoopRequest
} catch {
  runtimeIsAgentLoopRequest = undefined
}

function errorText(error) {
  try {
    return error instanceof Error ? error.message : String(error)
  } catch {
    return 'unknown error'
  }
}

function writeLog(ctx, level, record) {
  try {
    const logger = ctx.logger
    if (logger === undefined || logger === null) return
    const method = typeof logger[level] === 'function' ? logger[level] : logger.info
    if (typeof method !== 'function') return
    method.call(logger, `reasoning-guard: ${JSON.stringify(record)}`)
  } catch {
    // Logging must not affect the guarded agent.
  }
}

function logWarn(ctx, message, error) {
  try {
    ctx.logger?.warn?.(`${message}: ${errorText(error)}`)
  } catch {
    // Logging must not affect the guarded agent.
  }
}

function isMainSession(agent) {
  const header = agent?.session?.header
  if (header === undefined || header === null) return false
  return header.origin !== 'subagent' && header.origin !== 'side'
}

/**
 * Whether the latest human prompt in this session already has a final wrap-up
 * attached. Nudges and breaks carry `final: false` and never count: only the
 * last-resort summary does.
 * @param agent
 */
export function guardAlreadyConsumed(agent) {
  const events = agent.session.snapshotEvents()
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'user/message') continue
    const source = event.data?.source
    if (source?.kind === GUARD_SOURCE_KIND) {
      if (source.final === false) continue
      return true
    }
    if (source?.kind === HUMAN_SOURCE_KIND) return false
  }
  return false
}

/**
 * Identity of the latest admitted human prompt. A plugin that loads while a
 * turn is already running does not interrupt that turn: it waits until a new
 * human prompt has appeared after it attached.
 * @param agent
 * @returns {string | null}
 */
export function latestHumanMessageId(agent) {
  const events = agent.session.snapshotEvents()
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'user/message') continue
    if (event.data?.source?.kind === HUMAN_SOURCE_KIND) {
      return typeof event.data.id === 'string' ? event.data.id : null
    }
  }
  return null
}

function noticeSummaryFor(config, cause) {
  if (cause === 'steps') return config.noticeSummarySteps
  if (cause === 'stalled') return config.noticeSummaryStalled
  if (cause === 'repeat') return config.noticeSummaryRepeat
  return cause === 'time'
    ? config.noticeSummaryTime
    : config.noticeSummaryPattern
}

/**
 * Build an automatic message. Non-final causes use the task-directed
 * continuation prompt; only the last-resort wrap-up uses `summaryPrompt`.
 * @param {Record<string, unknown>} config
 * @param {'pattern' | 'time' | 'steps' | 'stalled' | 'repeat'} cause
 * @param {{ final?: boolean }} [options]
 */
export function createGuardMessage(config, cause, options = {}) {
  const final = options.final === true
  const summary = noticeSummaryFor(config, cause)
  const boundedSummary = summary.length <= NOTICE_SUMMARY_MAX_CHARS
    ? summary
    : `${summary.slice(0, NOTICE_SUMMARY_MAX_CHARS - 1)}…`
  const text = final ? config.summaryPrompt : config.continuePrompt
  const block = Object.freeze({ type: 'text', text })
  const content = Object.freeze([block])
  const source = Object.freeze({
    kind: GUARD_SOURCE_KIND,
    form: 'notice',
    summary: boundedSummary,
    final,
  })
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content,
    source,
  })
}

/**
 * Install the guard's listeners.
 * @param ctx Host plugin context.
 * @param rawConfig Optional validated plugin configuration.
 * @param deps Optional host helpers (used by tests); omitted in production.
 */
export function apply(ctx, rawConfig = {}, deps = {}) {
  const config = normalizeConfig(rawConfig, { lang: readLanguage(ctx) })
  const isAgentLoopRequest = deps.isAgentLoopRequest ?? runtimeIsAgentLoopRequest
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()

  /** @type {Map<object, {
   *   agent: object,
   *   pendingSummary: null | { id: null | string },
   *   armPending: boolean,
   *   armedAfterHumanId: null | string,
   *   promptId: null | string,
   *   stepBudget: { turn: null | number, steps: Set<number> },
   *   lastSkipKey: null | string,
   *   detector: ReasoningDetector,
   *   stall: StallDetector,
   *   interventions: number,
   *   lastActionAt: number,
   *   lastActionKind: null | string,
   *   agentEffect: null | (() => void),
   *   agentCleanup: null | (() => void),
   *   closed: boolean,
   * }>} */
  const states = new Map()

  let disposed = false
  let causeSequence = 0

  function disposeAgentState(state) {
    if (state.closed) return
    state.closed = true
    states.delete(state.agent)
    try {
      state.agentEffect?.()
    } catch {
      // Agent disposal may already have run the effect cleanup.
    }
    state.agentEffect = null
    try {
      state.agentCleanup?.()
    } catch {
      // The listener cleanup is idempotent.
    }
    state.agentCleanup = null
    try {
      state.detector.dispose()
    } catch {
      // Timers may already have been cleared by the agent effect cleanup.
    }
    try {
      state.stall.reset()
    } catch {
      // Detector state cleanup is best effort.
    }
  }

  function noteSummaryMessageRemoved(state, message) {
    if (state.pendingSummary !== null
      && message?.id !== undefined
      && state.pendingSummary.id === message.id) {
      state.pendingSummary = null
    }
  }

  function notePrompt(state) {
    let current = null
    try {
      current = latestHumanMessageId(state.agent)
    } catch {
      current = null
    }
    if (current === state.promptId) return
    state.promptId = current
    state.interventions = 0
    state.lastActionAt = -Infinity
    state.lastActionKind = null
    state.stall.reset()
  }

  function checkArm(state) {
    if (!state.armPending) return true
    let current
    try {
      current = latestHumanMessageId(state.agent)
    } catch {
      return false
    }
    if (current === state.armedAfterHumanId) return false
    state.armPending = false
    return true
  }

  function recentGuardNotice(state, at) {
    if (config.cooldownMs <= 0) return false
    try {
      const inbox = state.agent.inbox
      for (const list of [inbox?.nextStep, inbox?.nextTurn]) {
        if (!Array.isArray(list)) continue
        for (const message of list) {
          const kind = message?.source?.kind
          if (kind !== undefined && OTHER_GUARD_SOURCE_KINDS.has(kind)) return true
        }
      }
    } catch {
      // An inbox without the expected shape is treated as no pending notice.
    }
    let events
    try {
      events = state.agent.session.snapshotEvents()
    } catch {
      return false
    }
    for (let index = events.length - 1, checked = 0; index >= 0 && checked < 30; index -= 1) {
      const event = events[index]
      if (event?.type !== 'user/message') continue
      checked += 1
      const source = event.data?.source
      if (source === undefined || !OTHER_GUARD_SOURCE_KINDS.has(source.kind)) continue
      if (typeof event.time !== 'number') continue
      const age = at - event.time
      if (age >= 0 && age < config.cooldownMs) return true
    }
    return false
  }

  function observedFor(cause, info) {
    if (cause === 'pattern') return { score: info.score, elapsedMs: info.elapsedMs }
    if (cause === 'time') return { elapsedMs: info.elapsedMs }
    if (cause === 'steps') return { steps: info.observedSteps }
    if (cause === 'stalled') {
      return {
        stalledReason: info.stalledReason,
        stalledCalls: info.stalledCalls,
        reasoningChars: info.reasoningChars,
      }
    }
    return {
      repeatedChars: info.repeatedChars,
      emittedChars: info.emittedChars,
      rule: info.rule,
    }
  }

  function limitsFor(cause) {
    if (cause === 'pattern') {
      return {
        scoreThreshold: config.scoreThreshold,
        proximityChars: config.proximityChars,
        minReasoningMs: config.minReasoningMs,
        minReasoningChars: config.minReasoningChars,
        patternMode: config.patternMode,
      }
    }
    if (cause === 'time') return { maxReasoningMs: config.maxReasoningMs }
    if (cause === 'steps') return { maxStepsPerTurn: config.maxStepsPerTurn }
    if (cause === 'stalled') {
      return {
        maxStalledCalls: config.maxStalledCalls,
        stallMinReasoningChars: config.stallMinReasoningChars,
        similarityThreshold: config.similarityThreshold,
      }
    }
    return {
      maxRepeatedReasoningCycleChars: config.maxRepeatedReasoningCycleChars,
      minRepeatedReasoningCycleChars: config.minRepeatedReasoningCycleChars,
      maxRepeatedReasoningLineChars: config.maxRepeatedReasoningLineChars,
      minRepeatedReasoningLineCoverage: config.minRepeatedReasoningLineCoverage,
      minRepeatedReasoningLineConcentration: config.minRepeatedReasoningLineConcentration,
    }
  }

  function baseRecord(state, cause, info) {
    return {
      event: 'reasoning-guard.trigger',
      time: new Date().toISOString(),
      sessionId: state.agent.id,
      turn: info.turn,
      step: info.step,
      attemptId: info.attemptId,
      cause,
      observed: observedFor(cause, info),
      limits: limitsFor(cause),
    }
  }

  function logSkip(state, cause, info, reason) {
    const key = `${cause}:${reason}:${info.turn ?? ''}`
    if (state.lastSkipKey === key) return
    state.lastSkipKey = key
    writeLog(ctx, 'debug', {
      event: 'reasoning-guard.skip',
      time: new Date().toISOString(),
      sessionId: state.agent.id,
      turn: info.turn,
      step: info.step,
      attemptId: info.attemptId,
      cause,
      reason,
      observed: observedFor(cause, info),
    })
  }

  function runTrigger(state, cause, info) {
    try {
      onTrigger(state, cause, info)
    } catch (error) {
      logWarn(ctx, `reasoning-guard: failed to handle a ${cause} trigger for session ${state.agent.id}`, error)
    }
  }

  function steerAllowed(state, cause, info) {
    if (state.pendingSummary !== null) {
      logSkip(state, cause, info, 'pending-wrap-up')
      return false
    }
    if (guardAlreadyConsumed(state.agent)) {
      logSkip(state, cause, info, 'prompt-already-wrapped')
      return false
    }
    if (state.agent.status !== 'running') {
      logSkip(state, cause, info, 'agent-not-running')
      return false
    }
    if (!checkArm(state)) {
      logSkip(state, cause, info, 'waiting-for-new-human-prompt')
      return false
    }
    const at = now()
    if (at - state.lastActionAt < config.cooldownMs) {
      logSkip(state, cause, info, 'cooldown')
      return false
    }
    if (recentGuardNotice(state, at)) {
      logSkip(state, cause, info, 'other-guard')
      return false
    }
    return true
  }

  function performSteer(state, cause, info) {
    if (!steerAllowed(state, cause, info)) return false
    const message = createGuardMessage(config, cause, { final: false })
    try {
      state.agent.steer(message)
    } catch (error) {
      writeLog(ctx, 'warn', {
        ...baseRecord(state, cause, info),
        action: 'steer',
        result: 'steer-failed',
        error: errorText(error),
      })
      return false
    }
    state.interventions += 1
    state.lastActionAt = now()
    state.lastActionKind = 'steer'
    writeLog(ctx, 'info', {
      ...baseRecord(state, cause, info),
      action: 'steer',
      result: 'steer-queued',
      steerId: message.id,
    })
    return true
  }

  function finalWrapUp(state, cause, info) {
    if (disposed || state.closed || states.get(state.agent) !== state) return
    notePrompt(state)
    if (state.pendingSummary !== null) {
      logSkip(state, cause, info, 'pending-wrap-up')
      return
    }
    if (state.agent.status !== 'running') {
      logSkip(state, cause, info, 'agent-not-running')
      return
    }
    if (!checkArm(state)) {
      logSkip(state, cause, info, 'waiting-for-new-human-prompt')
      return
    }
    if (guardAlreadyConsumed(state.agent)) {
      logSkip(state, cause, info, 'prompt-already-wrapped')
      return
    }

    const agent = state.agent
    const causeReason = `${GUARD_SOURCE_KIND}:${cause}:${++causeSequence}`
    const message = createGuardMessage(config, cause, { final: true })
    const record = {
      ...baseRecord(state, cause, info),
      keepInbox: config.keepInbox,
      cancelReason: causeReason,
      action: 'cancel+wrap-up',
    }
    state.pendingSummary = { id: message.id }
    try {
      agent.cancel({ kind: 'hook', reason: causeReason }, { keepInbox: config.keepInbox })
    } catch (error) {
      if (state.pendingSummary !== null && state.pendingSummary.id === message.id) {
        state.pendingSummary = null
      }
      writeLog(ctx, 'warn', {
        ...record,
        result: 'cancel-failed',
        error: errorText(error),
      })
      return
    }
    try {
      agent.followup(message)
      state.lastActionAt = now()
      state.lastActionKind = 'final'
      writeLog(ctx, 'info', {
        ...record,
        result: 'wrap-up-queued',
        wrapupId: message.id,
      })
    } catch (error) {
      if (state.pendingSummary !== null && state.pendingSummary.id === message.id) {
        state.pendingSummary = null
      }
      writeLog(ctx, 'warn', {
        ...record,
        result: 'wrap-up-queue-failed',
        wrapupId: message.id,
        error: errorText(error),
      })
    }
  }

  function steerOrEscalate(state, cause, info) {
    if (state.pendingSummary !== null) {
      logSkip(state, cause, info, 'pending-wrap-up')
      return
    }
    if (state.interventions >= config.maxFires) {
      finalWrapUp(state, cause, info)
      return
    }
    performSteer(state, cause, info)
  }

  function onTrigger(state, cause, info) {
    if (disposed || state.closed || states.get(state.agent) !== state) return
    notePrompt(state)
    if (cause === 'pattern') {
      if (config.patternMode === 'off') {
        logSkip(state, cause, info, 'pattern-disabled')
        return
      }
      if (config.patternMode === 'warn') {
        writeLog(ctx, 'info', {
          ...baseRecord(state, cause, info),
          action: 'warn',
          result: 'logged',
        })
        return
      }
      steerOrEscalate(state, cause, info)
      return
    }
    if (cause === 'time' || cause === 'stalled') {
      steerOrEscalate(state, cause, info)
      return
    }
    if (cause === 'steps') finalWrapUp(state, cause, info)
  }

  /**
   * Count distinct steps within the current turn. Retries of the same step do
   * not consume budget; a new turn resets the set. The step budget is the
   * last-resort backstop and still ends with a wrap-up.
   */
  function observeStepStart(state, frame) {
    if (!Number.isFinite(frame?.turn) || !Number.isFinite(frame?.step)) return
    notePrompt(state)
    if (config.maxStepsPerTurn === 0) return
    const budget = state.stepBudget
    if (budget.turn !== frame.turn) {
      budget.turn = frame.turn
      budget.steps.clear()
    }
    budget.steps.add(frame.step)
    if (budget.steps.size <= config.maxStepsPerTurn) return
    const info = {
      attemptId: frame.attemptId ?? '',
      turn: frame.turn,
      step: frame.step,
      elapsedMs: 0,
      observedSteps: budget.steps.size,
    }
    queueMicrotask(() => runTrigger(state, 'steps', info))
  }

  function scheduleResume(state, cause, info) {
    if (state.pendingSummary !== null) {
      logSkip(state, cause, info, 'pending-wrap-up')
      return false
    }
    if (guardAlreadyConsumed(state.agent)) {
      logSkip(state, cause, info, 'prompt-already-wrapped')
      return false
    }
    if (!checkArm(state)) {
      logSkip(state, cause, info, 'waiting-for-new-human-prompt')
      return false
    }
    if (state.interventions >= config.maxFires) {
      logSkip(state, cause, info, 'max-fires')
      return false
    }
    const at = now()
    if (at - state.lastActionAt < config.cooldownMs) {
      logSkip(state, cause, info, 'cooldown')
      return false
    }
    if (recentGuardNotice(state, at)) {
      logSkip(state, cause, info, 'other-guard')
      return false
    }
    const whenIdle = state.agent.whenIdle
    if (typeof whenIdle !== 'function') {
      logSkip(state, cause, info, 'no-when-idle')
      return false
    }
    const message = createGuardMessage(config, cause, { final: false })
    state.interventions += 1
    state.lastActionAt = at
    state.lastActionKind = 'resume'
    try {
      const idle = whenIdle.call(state.agent)
      void Promise.resolve(idle).then(() => {
        try {
          state.agent.followup(message)
        } catch (error) {
          logWarn(ctx, `reasoning-guard: could not resume session ${state.agent.id}`, error)
        }
      }).catch((error) => {
        logWarn(ctx, `reasoning-guard: could not resume session ${state.agent.id}`, error)
      })
    } catch (error) {
      logWarn(ctx, `reasoning-guard: could not schedule a resume for session ${state.agent.id}`, error)
      return false
    }
    writeLog(ctx, 'info', {
      ...baseRecord(state, cause, info),
      action: 'resume',
      result: 'resume-scheduled',
      resumeId: message.id,
    })
    return true
  }

  function breakStream(state, breaker, open) {
    const blocks = [...open.entries()].map(([index, block]) => ({ index, ...block }))
    if (blocks.some(block => block.blockType !== 'text' && block.blockType !== 'reasoning')) {
      writeLog(ctx, 'warn', {
        event: 'reasoning-guard.skip',
        time: new Date().toISOString(),
        sessionId: state.agent.id,
        cause: 'repeat',
        reason: 'open-tool-call',
        rule: breaker.trippedBy,
        repeatedChars: breaker.repeatedChars,
      })
      return null
    }

    const rule = breaker.trippedBy ?? 'reasoning-cycle'
    const info = {
      attemptId: '',
      turn: 0,
      step: 0,
      elapsedMs: 0,
      repeatedChars: breaker.repeatedChars,
      emittedChars: breaker.emittedChars,
      rule,
    }
    let action = 'break'
    if (config.resumeAfterBreak) {
      if (scheduleResume(state, 'repeat', info)) action = 'break+resume'
    } else if (config.breakCorrection) {
      if (state.interventions < config.maxFires) {
        if (performSteer(state, 'repeat', info)) action = 'break+steer'
      } else {
        logSkip(state, 'repeat', info, 'max-fires')
      }
    }
    writeLog(ctx, 'warn', {
      ...baseRecord(state, 'repeat', info),
      action,
      result: 'stream-cut',
    })

    const out = []
    for (const block of blocks) {
      out.push({
        type: 'block-end',
        index: block.index,
        block: block.blockType === 'reasoning'
          ? { type: 'reasoning', text: block.text }
          : { type: 'text', text: block.text },
      })
    }
    out.push({ type: 'finish', reason: { kind: 'stop' } })
    return out
  }

  function wrapStream(state, options, next) {
    const breaker = new ReasoningLoopBreaker(config)
    const open = new Map()
    let reasoning = ''
    let hasOutput = false
    const upstream = next()
    return (async function* streamWithGuard() {
      notePrompt(state)
      let broke = false
      for await (const chunk of upstream) {
        if (chunk?.type === 'block-start') {
          open.set(chunk.index, { blockType: chunk.blockType, text: '' })
        } else if (chunk?.type === 'block-end') {
          open.delete(chunk.index)
        } else if (chunk?.type === 'reasoning-delta') {
          reasoning += chunk.text
          const block = open.get(chunk.index)
          if (block !== undefined) block.text += chunk.text
        } else if (chunk?.type === 'text-delta') {
          hasOutput = true
          const block = open.get(chunk.index)
          if (block !== undefined) block.text += chunk.text
        } else if (chunk?.type === 'tool-call-delta') {
          hasOutput = true
        }

        yield chunk

        if (chunk?.type === 'reasoning-delta' && breaker.push(chunk.text)) {
          const tail = breakStream(state, breaker, open)
          if (tail !== null) {
            broke = true
            for (const terminal of tail) yield terminal
            return
          }
        }
      }
      if (broke) return
      const stalled = state.stall.observe({ hasOutput, reasoning })
      if (stalled === undefined) return
      const fire = state.stall.takeFire()
      if (fire === undefined) return
      const info = {
        attemptId: '',
        turn: 0,
        step: 0,
        elapsedMs: 0,
        stalledReason: fire,
        stalledCalls: config.maxStalledCalls,
        reasoningChars: reasoning.length,
      }
      queueMicrotask(() => runTrigger(state, 'stalled', info))
    })()
  }

  function attachAgent(agent) {
    if (disposed || states.has(agent) || !isMainSession(agent)) return
    let currentHumanId = null
    try {
      currentHumanId = latestHumanMessageId(agent)
    } catch (error) {
      logWarn(ctx, `reasoning-guard: could not read the current prompt marker for session ${agent.id}`, error)
    }
    let state
    const detector = new ReasoningDetector(config, {
      onTrigger: (cause, info) => {
        runTrigger(state, cause, info)
      },
    })
    state = {
      agent,
      pendingSummary: null,
      armPending: true,
      armedAfterHumanId: currentHumanId,
      promptId: currentHumanId,
      stepBudget: { turn: null, steps: new Set() },
      lastSkipKey: null,
      detector,
      stall: new StallDetector(config),
      interventions: 0,
      lastActionAt: -Infinity,
      lastActionKind: null,
      agentEffect: null,
      agentCleanup: null,
      closed: false,
    }

    const register = () => {
      const offStream = agent.ctx.on('agent/assistant-stream', (payload) => {
        try {
          if (payload?.agent !== undefined && payload.agent !== agent) return
          const frame = payload?.frame
          if (frame?.type === 'start') {
            observeStepStart(state, frame)
            detector.start(frame)
          }
          else if (frame?.type === 'chunk') detector.chunk(frame)
          else if (frame?.type === 'end') detector.end(frame)
        } catch (error) {
          logWarn(ctx, `reasoning-guard: failed to read an assistant stream frame for session ${agent.id}`, error)
        }
      })
      const offClaimed = agent.ctx.on('agent/inbox/claimed', (payload) => {
        try {
          if (payload?.agent !== undefined && payload.agent !== agent) return
          noteSummaryMessageRemoved(state, payload?.message)
        } catch (error) {
          logWarn(ctx, `reasoning-guard: failed to observe a claimed inbox message for session ${agent.id}`, error)
        }
      })
      const offDiscarded = agent.ctx.on('agent/inbox/discarded', (payload) => {
        try {
          if (payload?.agent !== undefined && payload.agent !== agent) return
          noteSummaryMessageRemoved(state, payload?.message)
        } catch (error) {
          logWarn(ctx, `reasoning-guard: failed to observe a discarded inbox message for session ${agent.id}`, error)
        }
      })

      const cleanup = () => {
        state.agentCleanup = null
        state.agentEffect = null
        try {
          offStream?.()
          offClaimed?.()
          offDiscarded?.()
        } finally {
          try {
            detector.dispose()
          } catch {
            // Idempotent cleanup.
          }
        }
      }
      state.agentCleanup = cleanup
      return cleanup
    }

    try {
      const effectDisposer = agent.ctx.effect(register)
      state.agentEffect = typeof effectDisposer === 'function' ? effectDisposer : null
      states.set(agent, state)
    } catch (error) {
      logWarn(ctx, `reasoning-guard: failed to attach to session ${agent.id}`, error)
      try {
        state.agentCleanup?.()
      } catch {
        // Best-effort rollback of a partially registered agent watch.
      }
    }
  }

  function detachAgent(agent) {
    const state = states.get(agent)
    if (state !== undefined) disposeAgentState(state)
  }

  if (typeof isAgentLoopRequest !== 'function') {
    ctx.logger?.debug?.('reasoning-guard: llm/stream integration unavailable; stream-level repetition guard disabled')
  } else {
    ctx.on('llm/stream', (options, next) => {
      try {
        if (!isAgentLoopRequest(options)) return next()
        const sessionId = options?.sessionId
        if (sessionId === undefined) return next()
        const agents = ctx.get?.('agents')
        const agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
        if (agent === undefined) return next()
        if (!isMainSession(agent)) return next()
        if (!states.has(agent)) attachAgent(agent)
        const state = states.get(agent)
        if (state === undefined || state.closed) return next()
        return wrapStream(state, options, next)
      } catch (error) {
        logWarn(ctx, 'reasoning-guard: failed to join an llm stream', error)
        return next()
      }
    })
  }

  ctx.on('agent/created', (payload) => {
    try {
      if (payload?.agent !== undefined) attachAgent(payload.agent)
    } catch (error) {
      logWarn(ctx, 'reasoning-guard: failed to observe an agent creation', error)
    }
  })

  ctx.on('agent/disposed', (payload) => {
    try {
      if (payload?.agent !== undefined) detachAgent(payload.agent)
    } catch (error) {
      logWarn(ctx, 'reasoning-guard: failed to observe an agent disposal', error)
    }
  })

  ctx.effect(() => {
    const agents = ctx.get?.('agents')
    if (agents !== undefined && typeof agents.list === 'function') {
      for (const agent of agents.list()) attachAgent(agent)
    }

    return () => {
      disposed = true
      for (const state of [...states.values()]) {
        try {
          disposeAgentState(state)
        } catch {
          // The whole plugin is unloading; continue releasing the rest.
        }
      }
      states.clear()
    }
  })
}
