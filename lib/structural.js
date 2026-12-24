/**
 * Structural repetition detectors for reasoning text.
 *
 * Algorithms are adapted from dsh-loop-guard (MIT License, Copyright (c) 2026
 * argszero, MrWeiCodes and contributors); see LICENSE-LOOP-GUARD. They are kept
 * free of `@deepseek-ai` imports so unit tests and offline replay can run under
 * plain Node.
 */

export const GRAM_SIZE = 4
export const CYCLE_CHECK_STRIDE = 32
const LINE_MIN_CHARS = 2

/** Distinct fixed-length windows of one text. */
export function grams(text, size = GRAM_SIZE) {
  const out = new Set()
  for (let i = 0; i + size <= text.length; i += 1) {
    out.add(text.slice(i, i + size))
  }
  return out
}

/** Fraction of the smaller distinct-gram set contained in the larger one. */
export function containment(a, b) {
  if (a.size === 0 || b.size === 0) return 0
  const [small, large] = a.size <= b.size ? [a, b] : [b, a]
  let shared = 0
  for (const gram of small) {
    if (large.has(gram)) shared += 1
  }
  return shared / small.size
}

function trailingRunLength(text) {
  const len = text.length
  if (len === 0) return 0
  const last = text[len - 1]
  let run = 1
  while (run < len && text[len - 1 - run] === last) run += 1
  return run
}

/**
 * Tail span that is an exact repetition of one short period, or 0.
 * Exactness and a two-distinct-character period keep dividers, tables, logs,
 * CSS and JSON from looking like loops.
 */
export function trailingCycle(text, maxPeriod, minSpan) {
  if (maxPeriod < 1) return 0
  const len = text.length
  const tailRun = trailingRunLength(text)
  for (let period = 1; period <= maxPeriod; period += 1) {
    if (tailRun >= period) continue
    const need = Math.max(minSpan, 2 * period) - period
    const limit = Math.min(len - period, need)
    let matched = 0
    while (matched < limit && text[len - period - 1 - matched] === text[len - 1 - matched]) {
      matched += 1
    }
    if (matched >= need) return matched + period
  }
  return 0
}

/** Full periodic tail span for reporting, walking the matching period back. */
export function periodicTailSpan(text, maxPeriod, minSpan) {
  if (maxPeriod < 1) return 0
  const len = text.length
  const tailRun = trailingRunLength(text)
  for (let period = 1; period <= maxPeriod; period += 1) {
    if (tailRun >= period) continue
    const need = Math.max(minSpan, 2 * period) - period
    const limit = len - period
    let matched = 0
    while (matched < limit && text[len - period - 1 - matched] === text[len - 1 - matched]) {
      matched += 1
    }
    if (matched >= need) return matched + period
  }
  return 0
}

/**
 * Phrase-pool accumulator: how much text sits in lines seen more than once and
 * how concentrated that vocabulary is. Shared by the reasoning rules.
 */
export class PhrasePool {
  constructor() {
    this.counts = new Map()
    this.total = 0
    this.repeat = 0
    this.instances = 0
    this.partial = ''
  }

  get repeatedChars() {
    return this.repeat
  }

  push(text) {
    this.partial += text
    let index
    while ((index = this.partial.indexOf('\n')) >= 0) {
      this.addLine(this.partial.slice(0, index).trim())
      this.partial = this.partial.slice(index + 1)
    }
  }

  addLine(line) {
    if (line.length < LINE_MIN_CHARS) return
    const prev = this.counts.get(line) ?? 0
    this.counts.set(line, prev + 1)
    this.total += line.length
    this.instances += 1
    if (prev === 1) this.repeat += line.length * 2
    else if (prev > 1) this.repeat += line.length
  }

  tripped(minRepeat, minCoverage, minConcentration) {
    if (this.repeat < minRepeat) return false
    if (this.total === 0) return false
    if (this.repeat / this.total < minCoverage) return false
    if (this.counts.size === 0) return false
    return this.instances / this.counts.size >= minConcentration
  }
}

/**
 * Per-call reasoning repetition breaker: phrase-pool recombination plus exact
 * tail periodicity. `push` returns true exactly once, on the delta that trips
 * a rule.
 */
export class ReasoningLoopBreaker {
  constructor(config) {
    this.config = config
    this.broken = false
    this.chars = 0
    this.reasoning = ''
    this.lastCycleCheck = 0
    this.trippedRule = undefined
    this.pool = new PhrasePool()
    this.repeated = 0
  }

  get tripped() {
    return this.broken
  }

  get trippedBy() {
    return this.trippedRule
  }

  get repeatedChars() {
    return this.repeated
  }

  get emittedChars() {
    return this.chars
  }

  push(text) {
    if (this.broken) return false
    this.chars += text.length
    this.reasoning += text

    if (this.config.maxRepeatedReasoningLineChars > 0) {
      this.pool.push(text)
      if (this.pool.tripped(
        this.config.maxRepeatedReasoningLineChars,
        this.config.minRepeatedReasoningLineCoverage,
        this.config.minRepeatedReasoningLineConcentration,
      )) {
        this.broken = true
        this.trippedRule = 'reasoning-lines'
        this.repeated = this.pool.repeatedChars
        return true
      }
    }

    if (this.config.maxRepeatedReasoningCycleChars <= 0) return false
    if (this.reasoning.length - this.lastCycleCheck < CYCLE_CHECK_STRIDE) return false
    this.lastCycleCheck = this.reasoning.length
    const span = trailingCycle(
      this.reasoning,
      this.config.maxRepeatedReasoningCycleChars,
      this.config.minRepeatedReasoningCycleChars,
    )
    if (span === 0) return false
    this.broken = true
    this.trippedRule = 'reasoning-cycle'
    this.repeated = periodicTailSpan(
      this.reasoning,
      this.config.maxRepeatedReasoningCycleChars,
      this.config.minRepeatedReasoningCycleChars,
    ) || span
    return true
  }
}

/**
 * Cross-call stall detector. A qualifying call is stalled when it produced no
 * visible output at all, or when it restates most of the previous qualifying
 * call's reasoning material. Short calls are ignored without clearing a run.
 */
export class StallDetector {
  constructor(config) {
    this.config = config
    this.previous = undefined
    this.stalled = 0
    this.lastReason = undefined
    this.fires = 0
  }

  observe(step) {
    const reasoning = typeof step?.reasoning === 'string' ? step.reasoning : ''
    if (reasoning.length < this.config.stallMinReasoningChars) return undefined
    const current = grams(reasoning)
    const repeated = this.previous !== undefined
      && this.config.similarityThreshold > 0
      && containment(this.previous, current) >= this.config.similarityThreshold
    this.previous = current
    const reason = !step.hasOutput
      ? 'reasoning-only'
      : repeated
        ? 'repeated-material'
        : undefined
    if (reason === undefined) {
      this.stalled = 0
      this.lastReason = undefined
      return undefined
    }
    this.stalled += 1
    this.lastReason = reason
    return reason
  }

  takeFire() {
    if (this.stalled < this.config.maxStalledCalls) return undefined
    this.stalled = 0
    const reason = this.lastReason ?? 'reasoning-only'
    this.lastReason = undefined
    this.fires += 1
    return reason
  }

  reset() {
    this.stalled = 0
    this.previous = undefined
    this.lastReason = undefined
  }
}
