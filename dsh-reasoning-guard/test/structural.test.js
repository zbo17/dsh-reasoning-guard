import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeConfig } from '../lib/detector.js'
import {
  PhrasePool,
  ReasoningLoopBreaker,
  StallDetector,
  containment,
  grams,
  periodicTailSpan,
  trailingCycle,
} from '../lib/structural.js'

const CYCLE_TEMPLATE = '0123456789abcdefghij'

function structuralConfig(overrides = {}) {
  return normalizeConfig({
    maxRepeatedReasoningCycleChars: 64,
    minRepeatedReasoningCycleChars: 64,
    maxRepeatedReasoningLineChars: 0,
    minReasoningMs: 0,
    minReasoningChars: 0,
    graceMs: 0,
    ...overrides,
  })
}

test('grams and containment measure distinct material, not raw length', () => {
  const a = grams('the same reasoning text')
  const b = grams('the same reasoning text plus something new')
  assert.ok(containment(a, b) > 0.9)
  const c = grams('completely different material here')
  assert.ok(containment(a, c) < 0.2)
  assert.equal(containment(new Set(), a), 0)
})

test('trailingCycle finds an exact period and rejects non-periodic text', () => {
  const repeated = CYCLE_TEMPLATE.repeat(20)
  assert.ok(trailingCycle(repeated, 64, 64) >= 64)
  assert.ok(periodicTailSpan(repeated, 64, 64) >= 400)
  assert.equal(trailingCycle(repeated, 10, 64), 0)
  assert.equal(trailingCycle('='.repeat(2000), 512, 512), 0)

  const table = Array.from({ length: 80 }, (_, i) => `| row ${i} | value ${i * 7} |`).join('\n')
  assert.equal(trailingCycle(table, 512, 512), 0)
})

test('a reasoning cycle trips once and is neither chunk nor newline sensitive', () => {
  const text = CYCLE_TEMPLATE.repeat(10)
  const whole = new ReasoningLoopBreaker(structuralConfig())
  assert.equal(whole.push(text), true)
  assert.equal(whole.trippedBy, 'reasoning-cycle')
  assert.ok(whole.repeatedChars >= 64)
  assert.equal(whole.push(text), false)

  const charByChar = new ReasoningLoopBreaker(structuralConfig())
  let fired = false
  for (const char of text) {
    if (charByChar.push(char)) {
      fired = true
      break
    }
  }
  assert.equal(fired, true)
  assert.equal(charByChar.trippedBy, 'reasoning-cycle')

  const noBreaks = new ReasoningLoopBreaker(structuralConfig())
  assert.equal(noBreaks.push(CYCLE_TEMPLATE.repeat(10)), true)
})

test('a reshuffled phrase pool trips the line rule', () => {
  const lines = [
    'Let me read the section.',
    'Executing.',
    'Go.',
    'Now.',
    'Writing.',
    'OK.',
    'Let me write.',
  ]
  let text = ''
  for (let round = 0; round < 40; round += 1) {
    for (let offset = 0; offset < lines.length; offset += 1) {
      text += `${lines[(offset + round) % lines.length]}\n`
    }
  }
  const breaker = new ReasoningLoopBreaker(structuralConfig({
    maxRepeatedReasoningLineChars: 2048,
    minRepeatedReasoningLineCoverage: 0.6,
    minRepeatedReasoningLineConcentration: 4,
    maxRepeatedReasoningCycleChars: 0,
  }))
  let fired = false
  for (let i = 0; i < text.length; i += 37) {
    if (breaker.push(text.slice(i, i + 37))) {
      fired = true
      break
    }
  }
  assert.equal(fired, true)
  assert.equal(breaker.trippedBy, 'reasoning-lines')
  assert.ok(breaker.repeatedChars >= 2048)
})

test('quoting the same code block twice is stopped by the concentration guard', () => {
  const lines = Array.from(
    { length: 40 },
    (_, i) => `const value${i} = calculateSomethingImportant(${i}, 'argument')`,
  )
  const block = `${lines.join('\n')}\n`
  const breaker = new ReasoningLoopBreaker(structuralConfig({
    maxRepeatedReasoningLineChars: 2048,
    minRepeatedReasoningLineCoverage: 0.6,
    minRepeatedReasoningLineConcentration: 4,
    maxRepeatedReasoningCycleChars: 0,
  }))
  assert.equal(breaker.push(`before:\n${block}after:\n${block}`), false)
  assert.equal(breaker.tripped, false)
})

test('short brace lines do not reach the phrase-pool threshold', () => {
  const pool = new PhrasePool()
  pool.push('}\n'.repeat(5000))
  assert.equal(pool.tripped(1, 0, 0), false)
})

test('StallDetector ignores short calls without clearing a stalled run', () => {
  const detector = new StallDetector(structuralConfig({
    stallMinReasoningChars: 50,
    maxStalledCalls: 2,
    similarityThreshold: 0.8,
  }))
  const longA = 'The first call reasons at length about the same problem without producing output.'
  const longB = 'A different call also reasons at length and still produces no visible output.'
  assert.equal(detector.observe({ hasOutput: false, reasoning: longA }), 'reasoning-only')
  assert.equal(detector.stalled, 1)

  assert.equal(detector.observe({ hasOutput: false, reasoning: 'short' }), undefined)
  assert.equal(detector.stalled, 1)
  assert.equal(detector.takeFire(), undefined)

  assert.equal(detector.observe({ hasOutput: false, reasoning: longB }), 'reasoning-only')
  assert.equal(detector.stalled, 2)
  assert.equal(detector.takeFire(), 'reasoning-only')
})

test('StallDetector detects restated material and resets on real progress', () => {
  const detector = new StallDetector(structuralConfig({
    stallMinReasoningChars: 60,
    maxStalledCalls: 2,
    similarityThreshold: 0.8,
  }))
  const same = 'This reasoning keeps restating the same conclusion over and over again without adding anything new.'
  assert.equal(detector.observe({ hasOutput: true, reasoning: same }), undefined)
  assert.equal(detector.observe({ hasOutput: true, reasoning: same }), 'repeated-material')
  assert.equal(detector.stalled, 1)

  const progress = 'Now the model considers a brand new constraint and decides to call the next tool immediately.'
  assert.equal(detector.observe({ hasOutput: true, reasoning: progress }), undefined)
  assert.equal(detector.stalled, 0)
  assert.equal(detector.takeFire(), undefined)
})
