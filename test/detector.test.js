import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_PATTERNS,
  ReasoningDetector,
  compilePatterns,
  normalizeConfig,
  scoreReasoning,
} from '../lib/detector.js'

function createClock() {
  let now = 0
  let nextId = 1
  const timers = new Map()
  return {
    now: () => now,
    setTimeout: (callback, delayMs) => {
      const id = nextId
      nextId += 1
      timers.set(id, { at: now + delayMs, callback })
      return id
    },
    clearTimeout: (id) => {
      timers.delete(id)
    },
    advance(ms) {
      const target = now + ms
      for (;;) {
        let chosen
        for (const [id, timer] of timers) {
          if (timer.at > target) continue
          if (chosen === undefined
            || timer.at < chosen.timer.at
            || (timer.at === chosen.timer.at && id < chosen.id)) {
            chosen = { id, timer }
          }
        }
        if (chosen === undefined) break
        timers.delete(chosen.id)
        now = chosen.timer.at
        chosen.timer.callback()
      }
      now = target
    },
  }
}

function makeDetector(overrides = {}) {
  const config = normalizeConfig({
    minReasoningMs: 0,
    minReasoningChars: 0,
    maxReasoningMs: 60000,
    graceMs: 500,
    ...overrides,
  })
  const clock = createClock()
  const triggers = []
  const detector = new ReasoningDetector(config, {
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    onTrigger: (reason, info) => triggers.push({ reason, info }),
  })
  return { detector, clock, triggers, config }
}

const start = { attemptId: 'a1', revision: 1, turn: 1, step: 1 }
const chunk = (text) => ({
  attemptId: 'a1',
  revision: 1,
  index: 0,
  time: 0,
  chunk: { type: 'reasoning-delta', index: 0, text },
})
const textChunk = {
  attemptId: 'a1',
  revision: 1,
  index: 1,
  time: 0,
  chunk: { type: 'text-delta', index: 1, text: 'done' },
}

test('pattern scoring requires nearby reversal+risk or repeated reversals', () => {
  const compiled = compilePatterns(DEFAULT_PATTERNS)
  assert.equal(scoreReasoning('但是', compiled).score, 0)
  assert.equal(scoreReasoning('等等', compiled).score, 1)
  assert.equal(scoreReasoning('但是等等', compiled).score, 1)
  assert.equal(scoreReasoning('但是等等，这样做可能会出现严重问题', compiled).score, 2)
  assert.equal(scoreReasoning('await this step', compiled).score, 0)
  assert.equal(scoreReasoning('但是，这个有风险', compiled).score, 1)
  assert.equal(scoreReasoning('但是，这个有风险。又但是，这里也有风险', compiled).score, 2)
  assert.equal(scoreReasoning('等等，再想想，等等', compiled).score, 3)
  assert.equal(scoreReasoning('等等，继续看，等等', compiled).score, 2)
  assert.equal(scoreReasoning(`等等，${'继续分析'.repeat(40)}风险`, compiled).score, 1)
  assert.equal(scoreReasoning('But wait, this might fail', compiled).score, 2)
})

test('normalizeConfig fills defaults and fails loud on invalid values', () => {
  const defaults = normalizeConfig()
  assert.equal(defaults.maxReasoningMs, 120000)
  assert.equal(defaults.maxStepsPerTurn, 32)
  assert.equal(defaults.minReasoningMs, 8000)
  assert.equal(defaults.minReasoningChars, 400)
  assert.equal(defaults.windowChars, 1000)
  assert.equal(defaults.proximityChars, 120)
  assert.equal(defaults.keepInbox, true)
  assert.equal(defaults.patternMode, 'off')
  assert.equal(defaults.maxStalledCalls, 3)
  assert.equal(defaults.stallMinReasoningChars, 2048)
  assert.equal(defaults.similarityThreshold, 0.8)
  assert.equal(defaults.maxRepeatedReasoningCycleChars, 512)
  assert.equal(defaults.minRepeatedReasoningCycleChars, 512)
  assert.equal(defaults.maxRepeatedReasoningLineChars, 2048)
  assert.equal(defaults.minRepeatedReasoningLineCoverage, 0.6)
  assert.equal(defaults.minRepeatedReasoningLineConcentration, 4)
  assert.equal(defaults.maxFires, 4)
  assert.equal(defaults.cooldownMs, 2000)
  assert.equal(defaults.noticeSummaryPattern, '检测到推理中的犹豫信号，已提示模型推进')
  assert.equal(defaults.noticeSummaryTime, '思考超出时间预算，已提示模型推进')
  assert.equal(defaults.noticeSummarySteps, '检测到多步工具循环，已要求模型收束')
  assert.equal(defaults.noticeSummaryStalled, '检测到思考停滞，已提示模型继续推进')
  assert.equal(defaults.noticeSummaryRepeat, '检测到思考重复，已截断本次响应')
  assert.ok(defaults.patterns.reversal.length > 0)

  assert.throws(() => normalizeConfig({ maxReasoningMs: 0 }), /maxReasoningMs/)
  assert.throws(() => normalizeConfig({ maxReasoningMs: 1.5 }), /maxReasoningMs/)
  assert.throws(() => normalizeConfig({ maxStepsPerTurn: -1 }), /maxStepsPerTurn/)
  assert.throws(() => normalizeConfig({ maxStepsPerTurn: 1.5 }), /maxStepsPerTurn/)
  assert.throws(() => normalizeConfig({ proximityChars: 0 }), /proximityChars/)
  assert.throws(() => normalizeConfig({ scoreThreshold: '2' }), /scoreThreshold/)
  assert.throws(() => normalizeConfig({ keepInbox: 'yes' }), /keepInbox/)
  assert.throws(() => normalizeConfig({ summaryPrompt: '   ' }), /summaryPrompt/)
  assert.throws(() => normalizeConfig({ noticeSummaryPattern: '' }), /noticeSummaryPattern/)
  assert.throws(() => normalizeConfig({ noticeSummaryTime: '' }), /noticeSummaryTime/)
  assert.throws(() => normalizeConfig({ noticeSummarySteps: '' }), /noticeSummarySteps/)
  assert.throws(() => normalizeConfig({ noticeSummaryStalled: '' }), /noticeSummaryStalled/)
  assert.throws(() => normalizeConfig({ noticeSummaryRepeat: '' }), /noticeSummaryRepeat/)
  assert.throws(() => normalizeConfig({ patternMode: 'cancel' }), /patternMode/)
  assert.throws(() => normalizeConfig({ maxStalledCalls: 0 }), /maxStalledCalls/)
  assert.throws(() => normalizeConfig({ similarityThreshold: 1.5 }), /similarityThreshold/)
  assert.throws(() => normalizeConfig({ maxRepeatedReasoningCycleChars: 1.5 }), /maxRepeatedReasoningCycleChars/)
  assert.throws(() => normalizeConfig({ minRepeatedReasoningLineCoverage: 2 }), /minRepeatedReasoningLineCoverage/)
  assert.throws(() => normalizeConfig({ maxFires: 0 }), /maxFires/)
  assert.throws(() => normalizeConfig({ cooldownMs: -1 }), /cooldownMs/)
  assert.throws(() => normalizeConfig({ breakCorrection: 'yes' }), /breakCorrection/)
  assert.throws(() => normalizeConfig({ patterns: { reversal: [''] } }), /patterns\.reversal/)
})

test('English defaults are selected when the host language is English', () => {
  const config = normalizeConfig({}, { lang: 'en' })
  assert.match(config.summaryPrompt, /Automatic wrap-up/)
  assert.match(config.continuePrompt, /Continue/)
  assert.match(config.noticeSummaryRepeat, /Repetitive reasoning/)
  assert.equal(config.maxReasoningMs, 120000)
})

test('pattern candidate waits for grace and then fires once', () => {
  const { detector, clock, triggers } = makeDetector()
  detector.start(start)
  detector.chunk(chunk('但是等等，这样做可能会出现严重问题'))

  clock.advance(499)
  assert.equal(triggers.length, 0)
  clock.advance(1)
  assert.equal(triggers.length, 1)
  assert.equal(triggers[0].reason, 'pattern')
  assert.equal(triggers[0].info.turn, 1)
  assert.ok(triggers[0].info.score >= 2)

  detector.chunk(chunk('又等等，可能有问题'))
  clock.advance(2000)
  assert.equal(triggers.length, 1)
})

test('final text cancels a pending pattern candidate', () => {
  const { detector, clock, triggers } = makeDetector()
  detector.start(start)
  detector.chunk(chunk('但是等等，这样做可能会出现严重问题'))
  clock.advance(300)
  detector.chunk(textChunk)
  clock.advance(2000)
  assert.equal(triggers.length, 0)
})

test('a weak contrast+risk pair or distant pair does not trigger', () => {
  const weak = makeDetector()
  weak.detector.start(start)
  weak.detector.chunk(chunk('但是，这里确实有风险'))
  weak.clock.advance(1000)
  assert.equal(weak.triggers.length, 0)

  const distant = makeDetector()
  distant.detector.start(start)
  distant.detector.chunk(chunk(`等等，${'继续分析'.repeat(40)}风险`))
  distant.clock.advance(1000)
  assert.equal(distant.triggers.length, 0)
})

test('default thresholds require both 8s and 400 characters', () => {
  const config = normalizeConfig()
  const clock = createClock()
  const triggers = []
  const detector = new ReasoningDetector(config, {
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    onTrigger: (reason, info) => triggers.push({ reason, info }),
  })

  detector.start(start)
  detector.chunk(chunk('但是等等，这样做可能会出现严重问题'))
  clock.advance(8000)
  detector.chunk(chunk('继续'))
  clock.advance(1000)
  assert.equal(triggers.length, 0)

  detector.chunk(chunk('分析'.repeat(200)))
  clock.advance(699)
  assert.equal(triggers.length, 0)
  clock.advance(1)
  assert.equal(triggers.length, 1)
  assert.equal(triggers[0].reason, 'pattern')
})

test('reasoning clock starts at the first delta and fires without another chunk', () => {
  const { detector, clock, triggers } = makeDetector({
    maxReasoningMs: 1000,
    minReasoningChars: 100000,
  })
  detector.start(start)
  detector.chunk(chunk('思考中'))

  clock.advance(999)
  assert.equal(triggers.length, 0)
  clock.advance(1)
  assert.equal(triggers.length, 1)
  assert.equal(triggers[0].reason, 'time')
  assert.equal(triggers[0].info.elapsedMs, 1000)
})

test('the time clock resets for a later reasoning segment', () => {
  const { detector, clock, triggers } = makeDetector({
    maxReasoningMs: 1000,
    minReasoningChars: 100000,
  })
  detector.start(start)
  detector.chunk(chunk('第一段'))
  clock.advance(600)
  detector.chunk(textChunk)

  clock.advance(1000)
  assert.equal(triggers.length, 0)

  detector.start({ ...start, attemptId: 'a2', turn: 2 })
  clock.advance(100)
  detector.chunk({
    ...chunk('第二段'),
    attemptId: 'a2',
  })
  clock.advance(999)
  assert.equal(triggers.length, 0)
  clock.advance(1)
  assert.equal(triggers.length, 1)
  assert.equal(triggers[0].reason, 'time')
  assert.equal(triggers[0].info.turn, 2)
})

test('end clears a time timer and a pattern candidate', () => {
  const first = makeDetector({ maxReasoningMs: 1000 })
  first.detector.start(start)
  first.detector.chunk(chunk('思考中'))
  first.clock.advance(500)
  first.detector.end(start)
  first.clock.advance(1000)
  assert.equal(first.triggers.length, 0)

  const second = makeDetector()
  second.detector.start(start)
  second.detector.chunk(chunk('但是等等，这样做可能会出现严重问题'))
  second.detector.end(start)
  second.clock.advance(2000)
  assert.equal(second.triggers.length, 0)
})

test('time limit wins while a pattern candidate is still waiting', () => {
  const { detector, clock, triggers } = makeDetector({
    maxReasoningMs: 100,
    graceMs: 500,
  })
  detector.start(start)
  detector.chunk(chunk('但是等等，这样做可能会出现严重问题'))
  clock.advance(100)
  assert.equal(triggers.length, 1)
  assert.equal(triggers[0].reason, 'time')
})
