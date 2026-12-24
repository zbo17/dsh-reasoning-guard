/**
 * Local reasoning-loop detector.
 *
 * The detector never sends or logs its text buffer. It only keeps the recent
 * window, matches configured phrases there, and reports a trigger with an
 * attempt id and timing facts.
 */

export const PATTERN_KINDS = Object.freeze(['reversal', 'risk', 'contrast'])

export const DEFAULT_PATTERNS = Object.freeze({
  reversal: Object.freeze([
    '但是等等',
    '等等',
    '等一下',
    '不对',
    '让我重新考虑',
    '重新想一下',
    '换个角度',
    '再想想',
    '先停一下',
    'but wait',
    'wait',
    'hold on',
    'on second thought',
    'let me reconsider',
    'hmm',
  ]),
  risk: Object.freeze([
    '可能出现',
    '可能会',
    '可能有问题',
    '可能出错',
    '会不会',
    '风险',
    '不确定',
    '不太确定',
    '需要再确认',
    'not sure',
    'uncertain',
    'might fail',
    'could fail',
    'might be wrong',
    'could go wrong',
    'what if',
    'risk',
  ]),
  contrast: Object.freeze([
    '但是',
    '不过',
    '可是',
    '然而',
    'but',
    'however',
    'yet',
    'actually',
  ]),
})

export const DEFAULT_SUMMARY_PROMPT = `【自动收束】检测到本轮思考出现犹豫信号、工具调用循环或超出时间预算，当前生成已中止。

不要再展开推演，也不要调用工具。请基于目前掌握的信息，直接给出：
1. 当前结论与置信度
2. 已经排除的方向
3. 尚未验证的关键假设或风险
4. 建议的下一步，或需要我确认的选择

请使用与当前对话相同的语言回答。`

export const DEFAULT_CONTINUE_PROMPT = `【继续推进】检测到你的思考在重复或停滞，但没有产生新的进展。

停止复述已经说过的推理，直接执行任务的下一步：调用需要的工具，或给出可执行的产出。不要提前收尾，也不要只给结论。`

const EN_SUMMARY_PROMPT = `[Automatic wrap-up] The current turn was interrupted because the task is not making progress.

Do not keep deliberating or calling tools. Using what you already know, give:
1. Current conclusion and confidence
2. Directions already ruled out
3. Key assumptions or risks still unverified
4. Recommended next step, or the choice you need me to confirm

Use the same language as the current conversation.`

const EN_CONTINUE_PROMPT = `[Continue] Your reasoning is repeating or stalling without making progress.

Stop restating what you already said. Take the next concrete step of the task: call the needed tool or produce an actionable result. Do not wrap up early and do not just restate a conclusion.`

const EN_NOTICES = Object.freeze({
  noticeSummaryPattern: 'Hesitation signal detected; prompted the model to make progress',
  noticeSummaryTime: 'Reasoning exceeded its time budget; prompted the model to make progress',
  noticeSummarySteps: 'Multi-step tool loop detected; asked the model to wrap up',
  noticeSummaryStalled: 'Reasoning stalled; prompted the model to continue',
  noticeSummaryRepeat: 'Repetitive reasoning detected; cut the response',
})

export const DEFAULT_CONFIG = Object.freeze({
  maxReasoningMs: 120000,
  maxStepsPerTurn: 32,
  minReasoningMs: 8000,
  minReasoningChars: 400,
  windowChars: 1000,
  proximityChars: 120,
  scoreThreshold: 2,
  graceMs: 700,
  keepInbox: true,
  patternMode: 'off',
  maxStalledCalls: 3,
  stallMinReasoningChars: 2048,
  similarityThreshold: 0.8,
  maxRepeatedReasoningCycleChars: 512,
  minRepeatedReasoningCycleChars: 512,
  maxRepeatedReasoningLineChars: 2048,
  minRepeatedReasoningLineCoverage: 0.6,
  minRepeatedReasoningLineConcentration: 4,
  maxFires: 4,
  cooldownMs: 2000,
  breakCorrection: true,
  resumeAfterBreak: false,
  summaryPrompt: DEFAULT_SUMMARY_PROMPT,
  continuePrompt: DEFAULT_CONTINUE_PROMPT,
  noticeSummaryPattern: '检测到推理中的犹豫信号，已提示模型推进',
  noticeSummaryTime: '思考超出时间预算，已提示模型推进',
  noticeSummarySteps: '检测到多步工具循环，已要求模型收束',
  noticeSummaryStalled: '检测到思考停滞，已提示模型继续推进',
  noticeSummaryRepeat: '检测到思考重复，已截断本次响应',
  patterns: DEFAULT_PATTERNS,
})

const WORD_CHAR = /[a-z0-9_]/

function readNumber(raw, key, fallback, { integer = true, min = 0, exclusiveMin = false, max } = {}) {
  const value = raw[key] === undefined ? fallback : raw[key]
  const validType = typeof value === 'number'
    && Number.isFinite(value)
    && (!integer || Number.isInteger(value))
  const validRange = validType && (exclusiveMin ? value > min : value >= min)
  const validMax = validRange && (max === undefined || value <= max)
  if (!validMax) {
    const kind = integer ? 'an integer' : 'a number'
    const comparison = exclusiveMin ? `> ${min}` : `>= ${min}`
    const upper = max === undefined ? '' : ` and <= ${max}`
    throw new Error(`reasoning-guard: \`${key}\` must be ${kind} ${comparison}${upper}`)
  }
  return value
}

function readEnum(raw, key, fallback, allowed) {
  const value = raw[key] === undefined ? fallback : raw[key]
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new Error(`reasoning-guard: \`${key}\` must be one of ${allowed.join(', ')}`)
  }
  return value
}

function readBoolean(raw, key, fallback) {
  const value = raw[key] === undefined ? fallback : raw[key]
  if (typeof value !== 'boolean') {
    throw new Error(`reasoning-guard: \`${key}\` must be a boolean`)
  }
  return value
}

function readString(raw, key, fallback) {
  const value = raw[key] === undefined ? fallback : raw[key]
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`reasoning-guard: \`${key}\` must be a non-empty string`)
  }
  return value
}

function defaultsFor(lang) {
  if (lang !== 'en') return DEFAULT_CONFIG
  return {
    ...DEFAULT_CONFIG,
    summaryPrompt: EN_SUMMARY_PROMPT,
    continuePrompt: EN_CONTINUE_PROMPT,
    ...EN_NOTICES,
  }
}

function normalizePatterns(raw) {
  if (raw === undefined) {
    return {
      reversal: [...DEFAULT_PATTERNS.reversal],
      risk: [...DEFAULT_PATTERNS.risk],
      contrast: [...DEFAULT_PATTERNS.contrast],
    }
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('reasoning-guard: `patterns` must be an object with reversal, risk, and/or contrast arrays')
  }
  const patterns = {}
  for (const kind of PATTERN_KINDS) {
    const source = raw[kind] === undefined ? DEFAULT_PATTERNS[kind] : raw[kind]
    if (!Array.isArray(source)) {
      throw new Error(`reasoning-guard: \`patterns.${kind}\` must be an array of non-empty strings`)
    }
    const seen = new Set()
    patterns[kind] = []
    for (const item of source) {
      if (typeof item !== 'string') {
        throw new Error(`reasoning-guard: \`patterns.${kind}\` must contain only strings`)
      }
      const phrase = item.trim().toLowerCase()
      if (phrase.length === 0) {
        throw new Error(`reasoning-guard: \`patterns.${kind}\` must not contain empty phrases`)
      }
      if (!seen.has(phrase)) {
        seen.add(phrase)
        patterns[kind].push(phrase)
      }
    }
  }
  return patterns
}

/**
 * Validate a plugin config object and fill in defaults.
 * @param {Record<string, unknown>} [raw]
 * @param {{ lang?: 'zh' | 'en' }} [options]
 * @returns {Record<string, unknown>}
 */
export function normalizeConfig(raw = {}, options = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('reasoning-guard: config must be an object')
  }
  const defaults = defaultsFor(options.lang)
  return {
    maxReasoningMs: readNumber(raw, 'maxReasoningMs', defaults.maxReasoningMs, { exclusiveMin: true }),
    maxStepsPerTurn: readNumber(raw, 'maxStepsPerTurn', defaults.maxStepsPerTurn),
    minReasoningMs: readNumber(raw, 'minReasoningMs', defaults.minReasoningMs),
    minReasoningChars: readNumber(raw, 'minReasoningChars', defaults.minReasoningChars),
    windowChars: readNumber(raw, 'windowChars', defaults.windowChars, { exclusiveMin: true }),
    proximityChars: readNumber(raw, 'proximityChars', defaults.proximityChars, { exclusiveMin: true }),
    scoreThreshold: readNumber(raw, 'scoreThreshold', defaults.scoreThreshold, { integer: false, min: 0 }),
    graceMs: readNumber(raw, 'graceMs', defaults.graceMs),
    keepInbox: readBoolean(raw, 'keepInbox', defaults.keepInbox),
    patternMode: readEnum(raw, 'patternMode', defaults.patternMode, ['off', 'warn', 'steer']),
    maxStalledCalls: readNumber(raw, 'maxStalledCalls', defaults.maxStalledCalls, { min: 1 }),
    stallMinReasoningChars: readNumber(raw, 'stallMinReasoningChars', defaults.stallMinReasoningChars, { min: 0 }),
    similarityThreshold: readNumber(raw, 'similarityThreshold', defaults.similarityThreshold, { integer: false, min: 0, max: 1 }),
    maxRepeatedReasoningCycleChars: readNumber(raw, 'maxRepeatedReasoningCycleChars', defaults.maxRepeatedReasoningCycleChars, { min: 0 }),
    minRepeatedReasoningCycleChars: readNumber(raw, 'minRepeatedReasoningCycleChars', defaults.minRepeatedReasoningCycleChars, { min: 2 }),
    maxRepeatedReasoningLineChars: readNumber(raw, 'maxRepeatedReasoningLineChars', defaults.maxRepeatedReasoningLineChars, { min: 0 }),
    minRepeatedReasoningLineCoverage: readNumber(raw, 'minRepeatedReasoningLineCoverage', defaults.minRepeatedReasoningLineCoverage, { integer: false, min: 0, max: 1 }),
    minRepeatedReasoningLineConcentration: readNumber(raw, 'minRepeatedReasoningLineConcentration', defaults.minRepeatedReasoningLineConcentration, { integer: false, min: 0 }),
    maxFires: readNumber(raw, 'maxFires', defaults.maxFires, { min: 1 }),
    cooldownMs: readNumber(raw, 'cooldownMs', defaults.cooldownMs, { min: 0 }),
    breakCorrection: readBoolean(raw, 'breakCorrection', defaults.breakCorrection),
    resumeAfterBreak: readBoolean(raw, 'resumeAfterBreak', defaults.resumeAfterBreak),
    summaryPrompt: readString(raw, 'summaryPrompt', defaults.summaryPrompt),
    continuePrompt: readString(raw, 'continuePrompt', defaults.continuePrompt),
    noticeSummaryPattern: readString(raw, 'noticeSummaryPattern', defaults.noticeSummaryPattern),
    noticeSummaryTime: readString(raw, 'noticeSummaryTime', defaults.noticeSummaryTime),
    noticeSummarySteps: readString(raw, 'noticeSummarySteps', defaults.noticeSummarySteps),
    noticeSummaryStalled: readString(raw, 'noticeSummaryStalled', defaults.noticeSummaryStalled),
    noticeSummaryRepeat: readString(raw, 'noticeSummaryRepeat', defaults.noticeSummaryRepeat),
    patterns: normalizePatterns(raw.patterns),
  }
}

/**
 * Compile phrase lists once. Longer phrases win overlapping matches later.
 * @param {{ reversal: string[], risk: string[], contrast: string[] }} patterns
 */
export function compilePatterns(patterns) {
  const seen = new Set()
  const compiled = []
  for (const kind of PATTERN_KINDS) {
    for (const rawPhrase of patterns[kind] ?? []) {
      const phrase = rawPhrase.toLowerCase()
      if (phrase.length === 0 || seen.has(phrase)) continue
      seen.add(phrase)
      compiled.push({
        kind,
        phrase,
        checkStart: WORD_CHAR.test(phrase[0] ?? ''),
        checkEnd: WORD_CHAR.test(phrase[phrase.length - 1] ?? ''),
      })
    }
  }
  return compiled
}

/**
 * Score recent reasoning text. Overlapping phrases count once, preferring the
 * longest phrase, so "但是等等" does not also count its "但是" and "等等" parts.
 *
 * A strong reversal and a risk marker inside `proximityChars` score 2 and form
 * a trigger. A contrast word and a risk marker inside the same distance score
 * 1 (a weak signal). Unpaired reversal markers score 1 each. Risk and contrast
 * markers without a nearby partner never score by themselves, so distant
 * common words such as "等等" and "风险" cannot add up across a long window.
 *
 * @param {string} text
 * @param {ReturnType<typeof compilePatterns>} compiled
 * @param {number} [proximityChars]
 */
export function scoreReasoning(text, compiled, proximityChars = DEFAULT_CONFIG.proximityChars) {
  const normalized = String(text).toLowerCase()
  const candidates = []
  for (const pattern of compiled) {
    let searchFrom = 0
    while (searchFrom <= normalized.length - pattern.phrase.length) {
      const start = normalized.indexOf(pattern.phrase, searchFrom)
      if (start === -1) break
      const end = start + pattern.phrase.length
      const startOk = !pattern.checkStart || start === 0 || !WORD_CHAR.test(normalized[start - 1])
      const endOk = !pattern.checkEnd || end === normalized.length || !WORD_CHAR.test(normalized[end])
      if (startOk && endOk) {
        candidates.push({
          start,
          end,
          kind: pattern.kind,
          phrase: pattern.phrase,
        })
      }
      searchFrom = start + 1
    }
  }

  candidates.sort((a, b) =>
    (b.end - b.start) - (a.end - a.start)
    || a.start - b.start)

  const matches = []
  for (const candidate of candidates) {
    if (matches.some(selected =>
      candidate.start < selected.end && candidate.end > selected.start)) continue
    matches.push(candidate)
  }
  matches.sort((a, b) => a.start - b.start)

  const risks = matches.filter(match => match.kind === 'risk')
  const markers = matches.filter(match => match.kind === 'reversal' || match.kind === 'contrast')
  const pairs = []
  for (const marker of markers) {
    for (const risk of risks) {
      let gap
      if (marker.end <= risk.start) gap = risk.start - marker.end
      else if (risk.end <= marker.start) gap = marker.start - risk.end
      else gap = 0
      if (gap > proximityChars) continue
      pairs.push({ marker, risk, gap, strong: marker.kind === 'reversal' })
    }
  }

  pairs.sort((a, b) =>
    a.gap - b.gap
    || Number(b.strong) - Number(a.strong)
    || a.marker.start - b.marker.start
    || a.risk.start - b.risk.start)

  const usedMarkers = new Set()
  const usedRisks = new Set()
  let score = 0
  for (const pair of pairs) {
    if (usedMarkers.has(pair.marker) || usedRisks.has(pair.risk)) continue
    usedMarkers.add(pair.marker)
    usedRisks.add(pair.risk)
    score += pair.strong ? 2 : 1
  }
  for (const marker of markers) {
    if (marker.kind === 'reversal' && !usedMarkers.has(marker)) score += 1
  }
  return { score, pairs, matches }
}

function defaultNow() {
  return globalThis.performance?.now?.() ?? Date.now()
}

/**
 * A small state machine for one agent's current assistant attempt.
 *
 * Pattern candidates wait for `graceMs`; any non-reasoning chunk cancels the
 * candidate and the reasoning clock. The time limit is armed when reasoning
 * starts and fires even when no later chunk arrives.
 */
export class ReasoningDetector {
  /**
   * @param {ReturnType<typeof normalizeConfig>} config
   * @param {{
   *   now?: () => number,
   *   setTimeout?: (callback: () => void, delayMs: number) => unknown,
   *   clearTimeout?: (handle: unknown) => void,
   *   onTrigger?: (reason: 'pattern' | 'time', info: {
   *     attemptId: string,
   *     turn: number,
   *     step: number,
   *     elapsedMs: number,
   *     score?: number,
   *   }) => void,
   * }} [options]
   */
  constructor(config, options = {}) {
    this.config = config
    this._compiled = compilePatterns(config.patterns)
    this._now = options.now ?? defaultNow
    this._setTimer = options.setTimeout ?? ((callback, delayMs) => setTimeout(callback, delayMs))
    this._clearTimer = options.clearTimeout ?? ((handle) => clearTimeout(handle))
    this._onTrigger = options.onTrigger ?? (() => {})

    this._active = false
    this._frame = null
    this._epoch = 0
    this._triggered = false
    this._reasoning = false
    this._segmentStart = 0
    this._segmentChars = 0
    this._buffer = ''
    this._timeTimer = null
    this._candidateTimer = null
    this._candidate = null
  }

  /** Begin watching one assistant attempt. */
  start(frame) {
    this._clearTimers()
    this._epoch += 1
    this._active = true
    this._triggered = false
    this._reasoning = false
    this._segmentStart = 0
    this._segmentChars = 0
    this._buffer = ''
    this._candidate = null
    this._frame = {
      attemptId: frame.attemptId,
      turn: frame.turn,
      step: frame.step,
    }
  }

  /** Feed one live stream frame. */
  chunk(frame) {
    if (!this._active || this._triggered) return
    if (this._frame === null || frame.attemptId !== this._frame.attemptId) return
    const chunk = frame.chunk
    if (chunk === undefined || chunk === null) return
    if (chunk.type === 'reasoning-delta') {
      this._onReasoningDelta(chunk.text)
    } else {
      // Final text, tool calls, usage, a block boundary, or finish end the
      // current reasoning segment. A later reasoning delta starts a new one.
      this._stopReasoning()
    }
  }

  /** Finish one assistant attempt and release its timers. */
  end(frame) {
    if (frame !== undefined && this._frame !== null && frame.attemptId !== this._frame.attemptId) return
    this._clearTimers()
    this._active = false
    this._frame = null
    this._epoch += 1
    this._triggered = false
    this._reasoning = false
    this._segmentStart = 0
    this._segmentChars = 0
    this._buffer = ''
    this._candidate = null
  }

  /** Release everything, including the trigger callback. */
  dispose() {
    this.end()
    this._onTrigger = () => {}
  }

  _onReasoningDelta(text) {
    if (typeof text !== 'string' || text.length === 0) return
    if (!this._reasoning) {
      this._reasoning = true
      this._epoch += 1
      this._segmentStart = this._now()
      this._segmentChars = 0
      this._candidate = null
      this._armTimeLimit()
    }

    this._segmentChars += text.length
    this._buffer = (this._buffer + text).slice(-this.config.windowChars)

    if (this._candidate !== null) return
    if (this._segmentChars < this.config.minReasoningChars) return
    if (this._now() - this._segmentStart < this.config.minReasoningMs) return

    const { score } = scoreReasoning(this._buffer, this._compiled, this.config.proximityChars)
    if (score < this.config.scoreThreshold) return

    this._candidate = 'pattern'
    const epoch = this._epoch
    this._candidateTimer = this._setTimer(() => {
      this._candidateTimer = null
      if (epoch !== this._epoch) return
      if (!this._active || !this._reasoning || this._triggered) return
      if (this._candidate !== 'pattern') return
      this._trigger('pattern', score)
    }, this.config.graceMs)
  }

  _armTimeLimit() {
    const epoch = this._epoch
    this._timeTimer = this._setTimer(() => {
      this._timeTimer = null
      if (epoch !== this._epoch) return
      if (!this._active || !this._reasoning || this._triggered) return
      this._trigger('time')
    }, this.config.maxReasoningMs)
  }

  _stopReasoning() {
    if (!this._reasoning) return
    this._reasoning = false
    this._epoch += 1
    this._candidate = null
    this._clearTimers()
  }

  _clearTimers() {
    if (this._candidateTimer !== null) {
      this._clearTimer(this._candidateTimer)
      this._candidateTimer = null
    }
    if (this._timeTimer !== null) {
      this._clearTimer(this._timeTimer)
      this._timeTimer = null
    }
  }

  _trigger(reason, score) {
    if (this._triggered || !this._active) return
    this._triggered = true
    const frame = this._frame
    const elapsedMs = this._reasoning ? Math.max(0, this._now() - this._segmentStart) : 0

    this._epoch += 1
    this._clearTimers()
    this._buffer = ''
    this._candidate = null
    this._reasoning = false

    const info = {
      attemptId: frame?.attemptId ?? '',
      turn: frame?.turn ?? 0,
      step: frame?.step ?? 0,
      elapsedMs: Math.round(elapsedMs),
      ...(score === undefined ? {} : { score }),
    }
    try {
      this._onTrigger(reason, info)
    } catch {
      // Detection must never break the agent stream.
    }
  }
}
