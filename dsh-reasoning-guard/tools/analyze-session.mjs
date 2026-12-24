#!/usr/bin/env node
/**
 * Offline replay of the reasoning guard over a recorded DSH session.
 *
 * The replay uses the SAME detector modules the plugin runs at runtime, so the
 * answer to "would this guard have fired on this call?" is not a second
 * heuristic. It accepts plain `.jsonl` sessions and DSH's multi-frame
 * `session.v4.jsonl.zstd` files (detected by content, not extension).
 *
 * The session reader is adapted from dsh-loop-guard's analyze-session tool
 * (MIT; see LICENSE-LOOP-GUARD). It reads every durable form a settled model
 * call takes:
 *   - `assistant/chunk` (v1) grouped by (turn, step);
 *   - `assistant/attempt` and `assistant/message` (v2), each event one call.
 *
 * Usage:
 *   node tools/analyze-session.mjs <session.jsonl | session.v4.jsonl.zstd>
 *        [--json] [--stall-calls 3] [--similarity 0.8]
 *        [--min-reasoning 2048] [--max-cycle 512] [--min-cycle 512]
 *        [--max-line 2048]
 */
import { readFileSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import { ReasoningLoopBreaker, StallDetector } from '../lib/structural.js'
import { normalizeConfig } from '../lib/detector.js'

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

function parseArgs(argv) {
  const overrides = {}
  let file
  let asJson = false
  const flags = {
    '--stall-calls': 'maxStalledCalls',
    '--similarity': 'similarityThreshold',
    '--min-reasoning': 'stallMinReasoningChars',
    '--max-cycle': 'maxRepeatedReasoningCycleChars',
    '--min-cycle': 'minRepeatedReasoningCycleChars',
    '--max-line': 'maxRepeatedReasoningLineChars',
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') {
      asJson = true
      continue
    }
    if (flags[arg] !== undefined) {
      const value = Number(argv[++i])
      if (!Number.isFinite(value)) throw new Error(`${arg} expects a number`)
      overrides[flags[arg]] = value
      continue
    }
    if (arg.startsWith('--')) throw new Error(`unknown flag ${arg}`)
    file = arg
  }
  if (file === undefined) {
    throw new Error('usage: node tools/analyze-session.mjs <session.jsonl | session.v4.jsonl.zstd> [--json]')
  }
  return { file, overrides, asJson }
}

function readChunk(chunk) {
  if (chunk === null || typeof chunk !== 'object') return undefined
  const type = chunk.type
  if (typeof type !== 'string') return undefined
  if (type === 'reasoning-delta') return { type, text: String(chunk.text ?? '') }
  if (type === 'text-delta') return { type, text: String(chunk.text ?? '') }
  if (type === 'tool-call-delta') return { type, text: String(chunk.argumentsDelta ?? '') }
  return { type, text: '' }
}

function deltasFromStreamEvent(event) {
  const stream = event?.data?.stream
  if (!Array.isArray(stream)) return []
  const out = []
  for (const record of stream) {
    if (record === null || typeof record !== 'object') continue
    if (record.type === 'chunk') {
      const delta = readChunk(record.chunk)
      if (delta !== undefined) out.push(delta)
      continue
    }
    const texts = record.texts
    if (!Array.isArray(texts)) continue
    const type = record.type === 'text-chunks'
      ? 'text-delta'
      : record.type === 'reasoning-chunks'
        ? 'reasoning-delta'
        : record.type === 'tool-call-chunks'
          ? 'tool-call-delta'
          : undefined
    if (type === undefined) continue
    for (const entry of texts) {
      const text = Array.isArray(entry) ? entry[1] : entry
      out.push({ type, text: String(text ?? '') })
    }
  }
  return out
}

function newGroup(turn, step, source) {
  return { turn, step, source, reasoning: '', reasoningDeltas: [], hasOutput: false }
}

function accumulate(group, deltas) {
  for (const delta of deltas) {
    if (delta.type === 'reasoning-delta') {
      group.reasoning += delta.text
      group.reasoningDeltas.push(delta.text)
    } else if (delta.type === 'text-delta' || delta.type === 'tool-call-delta') {
      group.hasOutput = true
    }
  }
  return group
}

function readSteps(lines) {
  const steps = []
  const byCoordinate = new Map()
  for (const line of lines) {
    if (line.trim().length === 0) continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    const type = event?.type
    if (type !== 'assistant/chunk' && type !== 'assistant/attempt' && type !== 'assistant/message') continue
    const turn = event?.data?.turn
    const step = event?.data?.step
    if (type !== 'assistant/chunk') {
      steps.push(accumulate(newGroup(turn, step, type), deltasFromStreamEvent(event)))
      continue
    }
    const key = `${turn}/${step}`
    let group = byCoordinate.get(key)
    if (group === undefined) {
      group = newGroup(turn, step, type)
      byCoordinate.set(key, group)
      steps.push(group)
    }
    const chunk = event?.data?.chunk
    const delta = readChunk(chunk)
    accumulate(group, delta === undefined ? [] : [delta])
  }
  return steps
}

function readSessionText(file) {
  const buf = readFileSync(file)
  if (buf.indexOf(ZSTD_MAGIC) !== 0) return buf.toString('utf8')
  const offsets = []
  for (let i = 0; ;) {
    const next = buf.indexOf(ZSTD_MAGIC, i)
    if (next < 0) break
    offsets.push(next)
    i = next + 1
  }
  const lines = []
  let failed = 0
  for (let n = 0; n < offsets.length; n += 1) {
    const start = offsets[n]
    const end = n + 1 < offsets.length ? offsets[n + 1] : buf.length
    try {
      const text = zstdDecompressSync(buf.subarray(start, end)).toString('utf8')
      for (const line of text.split('\n')) if (line.trim().length > 0) lines.push(line)
    } catch {
      failed += 1
    }
  }
  if (failed > 0) process.stderr.write(`analyze-session: ${failed}/${offsets.length} zstd frame(s) failed to inflate\n`)
  return lines.join('\n')
}

const { file, overrides, asJson } = parseArgs(process.argv.slice(2))
const config = normalizeConfig(overrides)
const steps = readSteps(readSessionText(file).split('\n'))

const stall = new StallDetector(config)
const report = []
for (const [index, step] of steps.entries()) {
  const breaker = new ReasoningLoopBreaker(config)
  let brokeAt = 0
  for (const delta of step.reasoningDeltas) {
    if (breaker.push(delta)) {
      brokeAt = breaker.emittedChars
      break
    }
  }
  const verdict = stall.observe({ hasOutput: step.hasOutput, reasoning: step.reasoning })
  const fire = stall.takeFire()
  report.push({
    call: index + 1,
    turn: step.turn,
    step: step.step,
    source: step.source,
    reasoningChars: step.reasoning.length,
    hasOutput: step.hasOutput,
    stallVerdict: verdict ?? 'progress',
    stallFired: fire ?? null,
    wouldBreak: brokeAt > 0,
    brokeAt,
    repeatedChars: breaker.repeatedChars,
    rule: breaker.trippedBy ?? null,
  })
}

if (asJson) {
  process.stdout.write(`${JSON.stringify({ file, config, calls: report }, null, 2)}\n`)
} else {
  console.log(`session: ${file}`)
  console.log(`calls:   ${report.length} model call(s)`)
  console.log('')
  console.log('  #   turn/step   source               reasonChars  output  stall           fire    break')
  for (const row of report) {
    console.log(
      `  ${String(row.call).padStart(2)}  ${String(row.turn)}/${String(row.step)}`.padEnd(20)
      + `${String(row.reasoningChars).padStart(9)}  ${(row.hasOutput ? 'yes' : 'no').padEnd(6)}  `
      + `${row.stallVerdict.padEnd(15)}  ${String(row.stallFired ?? '').padEnd(6)}  `
      + `${row.wouldBreak ? `CUT(${row.rule} at ${row.brokeAt}, repeated ${row.repeatedChars})` : ''}`,
    )
  }
  const cuts = report.filter(row => row.wouldBreak).length
  const stalls = report.filter(row => row.stallVerdict !== 'progress').length
  const fires = report.filter(row => row.stallFired !== null).length
  console.log('')
  console.log(`stalled calls: ${stalls}/${report.length}  |  stall fires: ${fires}  |  calls cut mid-stream: ${cuts}`)
}
