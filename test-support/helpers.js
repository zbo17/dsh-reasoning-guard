/** Small Cordis/Agent test doubles used by the Host tests. */
export class EventHub {
  constructor() {
    this.handlers = new Map()
    this.effects = new Set()
  }

  on(type, listener) {
    let handlers = this.handlers.get(type)
    if (handlers === undefined) {
      handlers = new Set()
      this.handlers.set(type, handlers)
    }
    handlers.add(listener)
    let removed = false
    return () => {
      if (removed) return
      removed = true
      handlers.delete(listener)
    }
  }

  emit(type, ...args) {
    for (const listener of [...(this.handlers.get(type) ?? [])]) {
      listener(...args)
    }
  }

  effect(setup) {
    const cleanup = setup()
    if (typeof cleanup !== 'function') return () => {}
    let done = false
    const dispose = () => {
      if (done) return
      done = true
      this.effects.delete(dispose)
      cleanup()
    }
    this.effects.add(dispose)
    return dispose
  }

  dispose() {
    for (const dispose of [...this.effects]) dispose()
    this.effects.clear()
    this.handlers.clear()
  }
}

export class FakeHostContext extends EventHub {
  constructor(services = {}) {
    super()
    this.services = services
    this.logs = []
    this.logger = {
      info: (message) => this.logs.push({ level: 'info', message }),
      warn: (message) => this.logs.push({ level: 'warn', message }),
      debug: (message) => this.logs.push({ level: 'debug', message }),
    }
  }

  get(name) {
    return this.services[name]
  }
}

export class FakeAgent {
  constructor({ id = 'session-1', origin, status = 'idle' } = {}) {
    this.id = id
    this.status = status
    this.ctx = new EventHub()
    this.events = []
    this.cancelCalls = []
    this.followupCalls = []
    this.steerCalls = []
    this.injectCalls = []
    this.whenIdleCalls = 0
    this.humanMessageCount = 0
    this.session = {
      id,
      header: { origin },
      snapshotEvents: () => this.events,
    }
  }

  cancel(cause, options) {
    this.cancelCalls.push({ cause, options })
  }

  followup(message) {
    this.followupCalls.push(message)
  }

  steer(message) {
    this.steerCalls.push(message)
  }

  inject(message) {
    this.injectCalls.push(message)
  }

  whenIdle() {
    this.whenIdleCalls += 1
    return Promise.resolve()
  }

  emitStream(frame) {
    this.ctx.emit('agent/assistant-stream', { agent: this, frame })
  }

  emitClaimed(message) {
    this.ctx.emit('agent/inbox/claimed', { agent: this, message })
  }

  addHumanMessage(id = `human-${++this.humanMessageCount}`) {
    this.events.push({
      type: 'user/message',
      data: { id, source: { kind: 'user' } },
    })
  }

  addGuardMessage(message) {
    this.events.push({
      type: 'user/message',
      time: Date.now(),
      data: { id: message.id, source: { ...message.source } },
    })
  }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function startFrame(attemptId = 'attempt-1', turn = 1, step = 1) {
  return { type: 'start', attemptId, revision: 1, turn, step }
}

export function reasoningFrame(attemptId, text) {
  return {
    type: 'chunk',
    attemptId,
    revision: 1,
    index: 0,
    time: Date.now(),
    chunk: { type: 'reasoning-delta', index: 0, text },
  }
}

export function textFrame(attemptId, text = 'final answer') {
  return {
    type: 'chunk',
    attemptId,
    revision: 1,
    index: 1,
    time: Date.now(),
    chunk: { type: 'text-delta', index: 1, text },
  }
}

export function endFrame(attemptId = 'attempt-1') {
  return { type: 'end', attemptId, revision: 1, index: 2, outcome: { kind: 'abandoned' } }
}

export const TRIGGERING_REASONING = '但是等等，这样做可能会出现严重问题'

export function installGuard(config, { origin, id, deps } = {}) {
  const agent = new FakeAgent({ id, origin })
  const root = new FakeHostContext({
    agents: {
      list: () => [],
      get: (sessionId) => (sessionId === agent.id ? agent : undefined),
    },
  })
  applyGuard(root, config, deps)
  root.emit('agent/created', { agent, source: 'startup' })
  return { root, agent }
}

/**
 * Drive the llm/stream waterfall installed by the plugin and collect every
 * chunk it yields. `chunks` is the upstream adapter output.
 */
export async function runStream(root, options, chunks) {
  let listener
  for (const handler of root.handlers.get('llm/stream') ?? []) {
    listener = handler
    break
  }
  if (listener === undefined) throw new Error('no llm/stream listener installed')
  async function* next() {
    for (const chunk of chunks) yield chunk
  }
  const stream = listener(options, next)
  const out = []
  for await (const chunk of stream) out.push(chunk)
  return out
}

let applyGuard = () => {
  throw new Error('installGuard: set the apply function first with setApplyGuard()')
}

export function setApplyGuard(fn) {
  applyGuard = fn
}
