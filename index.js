const ERROR_TYPE = "provider.invalid-request"
const ALIAS_PATTERN = /^[^/\s]+\/\S+$/

export function normalizeModelAliases(value) {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter((entry) => typeof entry === "string" && ALIAS_PATTERN.test(entry)))]
}
const DELAYS_MS = [1_000, 3_000]

function parseErrorPayload(raw) {
  if (typeof raw !== "string" || Buffer.byteLength(raw, "utf8") > 16_384) return undefined

  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
    const error = parsed.error
    if (error && typeof error === "object" && !Array.isArray(error)) return error
  } catch {
    // The retry event body must be a single JSON error envelope, not stream text.
  }
  return undefined
}

export function shouldRetryNestedModelNotFound(event, modelAliases = []) {
  const aliases = normalizeModelAliases(modelAliases)
  const providerID = event?.model?.providerID
  const modelID = event?.model?.id
  if (typeof providerID !== "string" || typeof modelID !== "string") return false
  const modelAlias = `${providerID}/${modelID}`
  if (!aliases.includes(modelAlias)) return false
  if (event?.error?.type !== ERROR_TYPE || event.error.status !== 200) return false

  const failure = parseErrorPayload(event.error.response?.body)
  return (
    failure?.type === "invalid_request_error" &&
    failure.code === "model_not_found" &&
    failure.status === 404
  )
}

export function retryDelayForAttempt(attempt) {
  if (!Number.isInteger(attempt) || attempt < 2) return undefined
  return DELAYS_MS[attempt - 2]
}

export const DEFAULT_RESUME_ERROR_TYPES = ["provider.transport", "provider.timeout"]
export const DEFAULT_RESUME_DELAYS_MS = [30_000, 120_000, 300_000]
export const DEFAULT_RESUME_INSTRUCTION =
  "The previous model response stopped because of a temporary network or timeout error. " +
  "Continue from where you left off without repeating completed tool calls."
export const MAX_RESUME_ATTEMPTS = 10
export const DEFAULT_MAX_CONCURRENT_RESUMES = 2
export const DEFAULT_RESUME_JITTER = 0.2

const MAX_DELAY_MS = 900_000
const MAX_TRACKED_SESSIONS = 2_000
const IDLE_STATE_TTL_MS = 30 * 60 * 1_000
const BUDGET_TTL_MS = 24 * 60 * 60 * 1_000
const MAX_BUDGET_ENTRIES = 5_000
const RESUME_SLOT_TIMEOUT_MS = 15 * 60 * 1_000
const NO_START_CHECK_MS = 30 * 1_000
const MAX_NO_START_RETRIES = 2
const MAX_DEFERRALS = 30
const CONTEXT_RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000]
const MAX_CONTEXT_RETRIES = CONTEXT_RETRY_DELAYS_MS.length
const PERMANENT_REQUEST_ERROR_TYPE = "provider.invalid-request"

function boundedInteger(value, fallback, min, max) {
  return Number.isInteger(value) && value >= min && value <= max ? value : fallback
}

function boundedFloat(value, fallback, min, max) {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max
    ? value
    : fallback
}

function boundedMessage(error, max = 120) {
  return String(error instanceof Error ? error.message : error).slice(0, max)
}

export function normalizeAutoResumeConfig(value, { hasRetryHookAliases = false } = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const models = normalizeModelAliases(value.models)
  if (models.length === 0) return undefined

  const maxAttempts = boundedInteger(value.maxAttempts, 3, 1, MAX_RESUME_ATTEMPTS)
  const rawDelays = Array.isArray(value.delaysMs) ? value.delaysMs : []
  const parsedDelays = rawDelays
    .filter((delay) => typeof delay === "number" && Number.isFinite(delay))
    .map((delay) => Math.min(Math.max(Math.round(delay), 0), MAX_DELAY_MS))
  const delaysMs = parsedDelays.length > 0 ? parsedDelays : DEFAULT_RESUME_DELAYS_MS

  const rawErrorTypes = Array.isArray(value.errorTypes)
    ? value.errorTypes
        .filter((entry) => typeof entry === "string" && entry.trim().length > 0)
        .map((entry) => entry.trim())
    : []
  let errorTypes = [...new Set(rawErrorTypes.length > 0 ? rawErrorTypes : DEFAULT_RESUME_ERROR_TYPES)]
  let droppedPermanentType = false
  if (hasRetryHookAliases && errorTypes.includes(PERMANENT_REQUEST_ERROR_TYPE)) {
    errorTypes = errorTypes.filter((entry) => entry !== PERMANENT_REQUEST_ERROR_TYPE)
    droppedPermanentType = true
  }

  const instruction =
    typeof value.instruction === "string" && value.instruction.trim().length > 0
      ? value.instruction.trim()
      : DEFAULT_RESUME_INSTRUCTION

  const maxConcurrent = boundedInteger(value.maxConcurrent, DEFAULT_MAX_CONCURRENT_RESUMES, 1, 20)
  const jitter = boundedFloat(value.jitter, DEFAULT_RESUME_JITTER, 0, 0.5)

  const config = { models, maxAttempts, delaysMs, errorTypes, instruction, maxConcurrent, jitter }
  Object.defineProperty(config, "droppedPermanentType", { value: droppedPermanentType, enumerable: false })
  return config
}

export function modelAliasFor(model) {
  if (!model || typeof model !== "object") return undefined
  const { providerID, id } = model
  if (typeof providerID !== "string" || typeof id !== "string") return undefined
  if (providerID.length === 0 || id.length === 0) return undefined
  if (providerID.includes("/") || /\s/.test(providerID) || /\s/.test(id)) return undefined
  return `${providerID}/${id}`
}

export function isTransientResumeError(error, errorTypes) {
  return Boolean(error && typeof error === "object" && Array.isArray(errorTypes) && errorTypes.includes(error.type))
}

function orderedNonIdle(messages) {
  const raw = Array.isArray(messages)
    ? messages
    : messages && Array.isArray(messages.data)
      ? messages.data
      : []
  const list = raw
    .map((message, index) => ({ message, index }))
    .filter((entry) => entry.message && entry.message.type !== "idle")
  // A total, transitive order: (timestamp or -Infinity, original index).
  const ts = (m) => (typeof m.time?.created === "number" && Number.isFinite(m.time.created) ? m.time.created : -Infinity)
  list.sort((a, b) => {
    const ta = ts(a.message)
    const tb = ts(b.message)
    if (ta !== tb) return ta - tb
    return a.index - b.index
  })
  return list.map((entry) => entry.message)
}

/**
 * Returns the anchor id of the last non-idle message when it is a failed assistant
 * on an allowlisted model with an error type this controller may resume.
 */
export function findResumeAnchor(messages, config) {
  if (!config || !Array.isArray(config.models) || config.models.length === 0) return undefined
  const nonIdle = orderedNonIdle(messages)
  const last = nonIdle[nonIdle.length - 1]
  if (!last || last.type !== "assistant" || last.finish !== "error") return undefined
  if (!isTransientResumeError(last.error, config.errorTypes)) return undefined
  const alias = modelAliasFor(last.model)
  if (!alias || !config.models.includes(alias)) return undefined
  return typeof last.id === "string" && last.id.length > 0 ? last.id : undefined
}

/**
 * Pure check over session context messages: locates the synthetic message this
 * slot admitted (by message id) and reports whether it has materialized in
 * context and whether an assistant message with a finish reason exists after it.
 */
export function slotTurnState(messages, entry) {
  if (!entry) return { materialized: false, finished: false }
  const nonIdle = orderedNonIdle(messages)
  let index = -1
  if (typeof entry.msgID === "string" && entry.msgID.length > 0) {
    index = nonIdle.findIndex((m) => m.id === entry.msgID)
  } else if (typeof entry.fallbackCreatedAt === "number") {
    index = nonIdle.findIndex(
      (m) =>
        m.type === "synthetic" &&
        typeof m.time?.created === "number" &&
        m.time.created >= entry.fallbackCreatedAt - 2_000 &&
        (typeof entry.instruction !== "string" || m.text === entry.instruction || m.payload?.text === entry.instruction),
    )
  } else {
    return { materialized: false, finished: false }
  }
  if (index === -1) return { materialized: false, finished: false }
  const after = nonIdle.slice(index + 1)
  const finished = after.some(
    (m) => m && m.type === "assistant" && typeof m.finish === "string" && m.finish.length > 0,
  )
  return { materialized: true, finished }
}

export const RESUME_EVENT_TYPES = [
  "session.execution.failed",
  "session.execution.succeeded",
  "session.execution.interrupted",
  "session.execution.started",
  "session.inbox.enqueued",
]

export class AutoResumeController {
  constructor({ config, sessionApi, schedule, cancel, scheduleSlot, cancelSlot, onLog, random }) {
    this.config = config
    this.sessionApi = sessionApi
    const rawSchedule = schedule ?? ((fn, ms) => setTimeout(fn, ms))
    this.cancel = cancel ?? ((handle) => clearTimeout(handle))
    this.schedule = (fn, ms) => {
      const handle = rawSchedule(fn, ms)
      if (handle && typeof handle.unref === "function") handle.unref()
      return handle
    }
    // Watchdog and liveness timers use real timers by default so test harnesses
    // that inject fake resume timers only see resume timers.
    this.scheduleSlot =
      scheduleSlot ??
      ((fn, ms) => {
        const handle = setTimeout(fn, ms)
        if (handle && typeof handle.unref === "function") handle.unref()
        return handle
      })
    this.cancelSlot = cancelSlot ?? ((handle) => clearTimeout(handle))
    this.onLog = onLog ?? (() => {})
    this.random = random ?? Math.random
    this.sessions = new Map()
    this.budgets = new Map()
    this.slots = new Map()
    this.activeResumes = 0
    this.closed = false
  }

  log(entry) {
    try {
      this.onLog(entry)
    } catch {
      // Logging must never break session handling.
    }
  }

  safeAsync(promise, sessionID, phase) {
    promise.catch((error) => {
      this.log({ event: "resume-internal-error", sessionID, phase, message: boundedMessage(error) })
    })
  }

  pruneBudgets(now = Date.now()) {
    for (const [sessionID, entry] of this.budgets) {
      if (now - entry.touchedAt > BUDGET_TTL_MS) this.budgets.delete(sessionID)
    }
    if (this.budgets.size <= MAX_BUDGET_ENTRIES) return
    const entries = [...this.budgets.entries()].sort((a, b) => a[1].touchedAt - b[1].touchedAt)
    for (const [sessionID] of entries) {
      if (this.budgets.size <= MAX_BUDGET_ENTRIES) break
      this.budgets.delete(sessionID)
    }
  }

  readBudgetAttempts(sessionID) {
    this.pruneBudgets()
    const entry = this.budgets.get(sessionID)
    if (!entry) return 0
    entry.touchedAt = Date.now()
    return entry.attempts
  }

  writeBudgetAttempts(sessionID, attempts) {
    this.pruneBudgets()
    const prev = this.budgets.get(sessionID)
    this.budgets.delete(sessionID)
    this.budgets.set(sessionID, { attempts, noStartRetries: prev?.noStartRetries ?? 0, touchedAt: Date.now() })
  }

  readNoStartRetries(sessionID) {
    this.pruneBudgets()
    const entry = this.budgets.get(sessionID)
    if (entry) entry.touchedAt = Date.now()
    return entry?.noStartRetries ?? 0
  }

  writeNoStartRetries(sessionID, noStartRetries) {
    this.pruneBudgets()
    const prev = this.budgets.get(sessionID)
    this.budgets.delete(sessionID)
    this.budgets.set(sessionID, {
      attempts: prev?.attempts ?? 0,
      noStartRetries,
      touchedAt: Date.now(),
    })
  }

  isIdleState(state) {
    return state.timer === undefined
  }

  pruneIdle(now = Date.now()) {
    for (const [sessionID, state] of this.sessions) {
      if (this.isIdleState(state) && now - state.touchedAt > IDLE_STATE_TTL_MS) {
        // Budget is preserved separately in this.budgets.
        this.sessions.delete(sessionID)
      }
    }
    if (this.sessions.size <= MAX_TRACKED_SESSIONS) return
    const idle = [...this.sessions.entries()]
      .filter(([, state]) => this.isIdleState(state))
      .sort((a, b) => a[1].touchedAt - b[1].touchedAt)
    for (const [sessionID] of idle) {
      if (this.sessions.size <= MAX_TRACKED_SESSIONS) break
      this.sessions.delete(sessionID)
    }
  }

  stateFor(sessionID) {
    this.pruneIdle()
    let state = this.sessions.get(sessionID)
    if (!state) {
      state = {
        attempts: this.readBudgetAttempts(sessionID),
        timer: undefined,
        generation: 0,
        anchorID: undefined,
        contextRetries: 0,
        deferrals: 0,
        touchedAt: Date.now(),
      }
      this.sessions.set(sessionID, state)
    } else {
      state.touchedAt = Date.now()
    }
    return state
  }

  isCurrent(sessionID, state, generation) {
    return (
      !this.closed &&
      generation === state.generation &&
      this.sessions.get(sessionID) === state
    )
  }

  clearTimer(state) {
    if (state.timer !== undefined) {
      this.cancel(state.timer)
      state.timer = undefined
    }
  }

  clearStartCheck(entry) {
    if (entry.startCheckTimer !== undefined) {
      this.cancelSlot(entry.startCheckTimer)
      entry.startCheckTimer = undefined
    }
  }

  releaseSlot(sessionID) {
    const entry = this.slots.get(sessionID)
    if (!entry) return
    if (entry.slotTimer !== undefined) this.cancelSlot(entry.slotTimer)
    entry.slotTimer = undefined
    this.clearStartCheck(entry)
    this.slots.delete(sessionID)
    this.activeResumes = Math.max(0, this.activeResumes - 1)
  }

  acquireSlot(sessionID) {
    if (this.slots.has(sessionID)) return false
    const entry = {
      slotTimer: undefined,
      startCheckTimer: undefined,
      msgID: undefined,
      instruction: this.config.instruction,
      materialized: false,
      checking: false,
      checkAgain: false,
    }
    this.slots.set(sessionID, entry)
    this.activeResumes += 1

    let slotFired = false
    const slotHandle = this.scheduleSlot(() => {
      slotFired = true
      entry.slotTimer = undefined
      if (this.slots.get(sessionID) !== entry) return
      this.log({ event: "resume-slot-watchdog", sessionID })
      this.releaseSlot(sessionID)
    }, RESUME_SLOT_TIMEOUT_MS)
    entry.slotTimer = slotFired ? undefined : slotHandle

    this.armStartCheckTimer(sessionID, entry)
    return true
  }

  armStartCheckTimer(sessionID, entry) {
    this.clearStartCheck(entry)
    let checkFired = false
    const handle = this.scheduleSlot(() => {
      checkFired = true
      entry.startCheckTimer = undefined
      if (this.closed || this.slots.get(sessionID) !== entry) return
      this.safeAsync(this.handleMissingStart(sessionID, entry), sessionID, "start-check")
    }, NO_START_CHECK_MS)
    entry.startCheckTimer = checkFired ? undefined : handle
  }

  async handleMissingStart(sessionID, entry) {
    if (this.closed || this.slots.get(sessionID) !== entry) return
    let messages
    try {
      messages = await this.sessionApi.context({ sessionID })
    } catch {
      return // keep slot until watchdog or later event check
    }
    if (this.closed || this.slots.get(sessionID) !== entry) return
    const turn = slotTurnState(messages, entry)
    if (turn.materialized) {
      entry.materialized = true
      this.clearStartCheck(entry)
      this.writeNoStartRetries(sessionID, 0)
      if (turn.finished) this.releaseSlot(sessionID)
      return
    }
    // Not materialized in context yet. Only treat as a missing start when the
    // session is still sitting on a resumable failure (not while another turn runs
    // or after the user moved on).
    if (!findResumeAnchor(messages, this.config)) return
    const retries = this.readNoStartRetries(sessionID)
    if (retries >= MAX_NO_START_RETRIES) {
      this.log({ event: "resume-start-missing-giveup", sessionID, retries })
      this.releaseSlot(sessionID)
      return
    }
    this.writeNoStartRetries(sessionID, retries + 1)
    this.log({ event: "resume-start-missing-retry", sessionID, retry: retries + 1 })
    this.releaseSlot(sessionID)
    this.scheduleResume(sessionID)
  }

  triggerSlotCheck(sessionID) {
    const entry = this.slots.get(sessionID)
    if (!entry || this.closed) return
    this.safeAsync(this.checkSlot(sessionID, entry), sessionID, "slot-check")
  }

  async checkSlot(sessionID, entry) {
    if (entry.checking) {
      entry.checkAgain = true
      return
    }
    entry.checking = true
    try {
      for (let iteration = 0; iteration < 4; iteration++) {
        entry.checkAgain = false
        if (this.closed || this.slots.get(sessionID) !== entry) return
        if (!entry.msgID && typeof entry.fallbackCreatedAt !== "number") return // synthetic() not resolved yet
        let messages
        try {
          messages = await this.sessionApi.context({ sessionID })
        } catch {
          return
        }
        if (this.closed || this.slots.get(sessionID) !== entry) return
        const turn = slotTurnState(messages, entry)
        if (turn.materialized) {
          entry.materialized = true
          this.clearStartCheck(entry)
          this.writeNoStartRetries(sessionID, 0)
        }
        if (turn.finished) {
          this.releaseSlot(sessionID)
          return
        }
        if (!entry.checkAgain) return
      }
    } finally {
      entry.checking = false
    }
  }

  // Timer + attempt budget reset. Never touches concurrency slots (slots belong to
  // an executing turn and are released only on real execution end / admission failure).
  resetSession(sessionID) {
    const state = this.sessions.get(sessionID)
    if (state) {
      this.clearTimer(state)
      state.generation += 1
      state.attempts = 0
      this.sessions.delete(sessionID)
    }
    this.budgets.delete(sessionID)
  }

  cancelPending(sessionID) {
    const state = this.sessions.get(sessionID)
    if (!state) return
    this.clearTimer(state)
    state.generation += 1
  }

  rawDelayForAttempt(attempts) {
    const delays = this.config.delaysMs
    const index = Math.min(attempts, delays.length - 1)
    return delays[index]
  }

  delayForAttempt(attempts) {
    const base = this.rawDelayForAttempt(attempts)
    const jitter = this.config.jitter
    if (!jitter) return base
    const factor = 1 - jitter + this.random() * 2 * jitter
    return Math.max(0, Math.round(base * factor))
  }

  handleEvent(message) {
    if (this.closed || !message || typeof message !== "object") return
    const type = message.type
    const sessionID = message.data?.sessionID
    if (typeof sessionID !== "string" || sessionID.length === 0) return

    if (type === "session.execution.failed") {
      this.triggerSlotCheck(sessionID)
      if (!isTransientResumeError(message.data?.error, this.config.errorTypes)) {
        this.resetSession(sessionID)
        return
      }
      this.scheduleResume(sessionID)
      return
    }
    if (
      type === "session.execution.succeeded" ||
      type === "session.execution.interrupted"
    ) {
      this.triggerSlotCheck(sessionID)
      this.resetSession(sessionID)
      return
    }
    if (type === "session.execution.started") {
      this.triggerSlotCheck(sessionID)
      this.cancelPending(sessionID)
      return
    }
    if (type === "session.inbox.enqueued") {
      // Any non-synthetic inbox item (user prompt, compaction, move) takes over the
      // budget/timers. The slot is released only when context confirms OUR resumed
      // turn finished, never merely because an inbox item arrived.
      const itemType = message.data?.item?.type
      if (itemType !== "synthetic") {
        this.resetSession(sessionID)
        this.triggerSlotCheck(sessionID)
      }
    }
  }

  scheduleRetryTimer(sessionID, state, generation, delay) {
    if (state.timer !== undefined) return
    let firedSync = false
    const handle = this.schedule(() => {
      firedSync = true
      state.timer = undefined
      this.safeAsync(this.fire(sessionID, generation), sessionID, "fire")
    }, delay)
    state.timer = firedSync ? undefined : handle
  }

  scheduleContextRetry(sessionID, state, generation) {
    if (state.contextRetries >= MAX_CONTEXT_RETRIES) {
      this.log({ event: "resume-context-giveup", sessionID, retries: state.contextRetries })
      this.resetSession(sessionID)
      return
    }
    const index = state.contextRetries
    state.contextRetries += 1
    const delay = CONTEXT_RETRY_DELAYS_MS[index]
    this.log({ event: "resume-context-retry", sessionID, attempt: state.contextRetries, delayMs: delay })
    this.scheduleRetryTimer(sessionID, state, generation, delay)
  }

  async readContext(sessionID, { withMessages = false } = {}) {
    try {
      const messages = await this.sessionApi.context({ sessionID })
      return withMessages ? { anchor: findResumeAnchor(messages, this.config), messages } : findResumeAnchor(messages, this.config)
    } catch (error) {
      this.log({
        event: "resume-context-error",
        sessionID,
        message: boundedMessage(error),
      })
      return null
    }
  }

  scheduleResume(sessionID, { reuseAnchor = false } = {}) {
    if (this.closed) return
    const state = this.stateFor(sessionID)
    if (state.timer !== undefined) return
    if (state.attempts >= this.config.maxAttempts) {
      this.log({ event: "resume-cap-reached", sessionID, attempts: state.attempts })
      return
    }
    if (reuseAnchor && state.anchorID) {
      this.scheduleRetryTimer(sessionID, state, state.generation, this.delayForAttempt(state.attempts))
      return
    }
    const generation = ++state.generation
    const attemptIndex = state.attempts

    this.safeAsync(
      (async () => {
        const anchor = await this.readContext(sessionID)
        if (!this.isCurrent(sessionID, state, generation)) return
        if (anchor === null) {
          this.scheduleContextRetry(sessionID, state, generation)
          return
        }
        state.contextRetries = 0
        if (!anchor) {
          // Context shows the episode is over (user message / success): reset timers and budget.
          this.resetSession(sessionID)
          return
        }
        if (state.timer !== undefined || state.attempts >= this.config.maxAttempts) return
        state.anchorID = anchor
        const delay = this.delayForAttempt(attemptIndex)
        this.scheduleRetryTimer(sessionID, state, generation, delay)
        this.log({ event: "resume-scheduled", sessionID, delayMs: delay, attempt: attemptIndex + 1 })
      })(),
      sessionID,
      "schedule",
    )
  }

  async fire(sessionID, generation) {
    if (this.closed) return
    const state = this.sessions.get(sessionID)
    if (!state || generation !== state.generation || this.sessions.get(sessionID) !== state) return
    if (state.attempts >= this.config.maxAttempts) return

    const readResult = await this.readContext(sessionID, { withMessages: true })
    if (!this.isCurrent(sessionID, state, generation)) return
    if (readResult === null) {
      this.scheduleContextRetry(sessionID, state, generation)
      return
    }
    const anchor = readResult.anchor
    state.contextRetries = 0
    if (!anchor) {
      this.resetSession(sessionID)
      return
    }

    // Before enforcing maxConcurrent, confirm whether a previously held slot for
    // this session has already finished in context.
    const ownSlot = this.slots.get(sessionID)
    if (ownSlot && slotTurnState(readResult.messages, ownSlot).finished) {
      this.releaseSlot(sessionID)
    }

    if (state.anchorID === undefined) {
      // Anchor arrived after a context-retry: record it and send without an extra delay.
      state.anchorID = anchor
    } else if (anchor !== state.anchorID) {
      // A different failed assistant is now last (for example a failure whose start
      // event was missed). Reschedule against the new anchor instead of dropping it.
      state.anchorID = anchor
      const delay = this.delayForAttempt(state.attempts)
      this.log({ event: "resume-anchor-updated", sessionID, delayMs: delay })
      this.scheduleRetryTimer(sessionID, state, generation, delay)
      return
    }

    if (this.activeResumes >= this.config.maxConcurrent) {
      if (state.deferrals >= MAX_DEFERRALS) {
        this.log({ event: "resume-defer-giveup", sessionID, deferrals: state.deferrals })
        this.resetSession(sessionID)
        return
      }
      state.deferrals += 1
      const deferMs = Math.min(30_000, Math.max(1_000, this.rawDelayForAttempt(state.attempts)))
      this.log({ event: "resume-deferred-concurrency", sessionID, delayMs: deferMs, deferrals: state.deferrals })
      this.scheduleRetryTimer(sessionID, state, generation, deferMs)
      return
    }
    state.deferrals = 0

    state.attempts += 1
    this.writeBudgetAttempts(sessionID, state.attempts)
    this.log({ event: "resume-sent", sessionID, attempt: state.attempts })
    this.acquireSlot(sessionID)
    const slotEntry = this.slots.get(sessionID)
    const admittedAt = Date.now()
    try {
      const admitted = await this.sessionApi.synthetic({
        sessionID,
        text: this.config.instruction,
        description: "Auto-resume after temporary network error",
        resume: true,
      })
      if (slotEntry && this.slots.get(sessionID) === slotEntry) {
        if (admitted && typeof admitted.id === "string" && admitted.id.length > 0) {
          slotEntry.msgID = admitted.id
        } else {
          slotEntry.msgID = undefined
          slotEntry.fallbackCreatedAt = admittedAt
        }
        this.triggerSlotCheck(sessionID)
      }
    } catch (error) {
      this.releaseSlot(sessionID)
      this.log({
        event: "resume-failed",
        sessionID,
        message: boundedMessage(error),
      })
    }
  }

  dispose() {
    if (this.closed) return
    this.closed = true
    for (const state of this.sessions.values()) {
      this.clearTimer(state)
    }
    this.sessions.clear()
    for (const sessionID of [...this.slots.keys()]) this.releaseSlot(sessionID)
    this.budgets.clear()
  }
}

function defaultLog(entry) {
  try {
    // OpenCode surfaces plugin stderr in its logs; never log message contents.
    console.error(`[opencode-retry-policy] auto-resume ${JSON.stringify(entry)}`)
  } catch {
    // Ignore logging failures.
  }
}

function registerAutoResume(ctx, config, log = defaultLog) {
  const controller = new AutoResumeController({ config, sessionApi: ctx.session, onLog: log })
  const abort = new AbortController()
  const pump = (async () => {
    try {
      const stream = ctx.event.subscribe({ types: RESUME_EVENT_TYPES, signal: abort.signal })
      for await (const message of stream) {
        if (abort.signal.aborted || controller.closed) break
        controller.handleEvent(message)
      }
    } catch {
      // Fall through to the fail-closed handling below.
    } finally {
      // If the stream ended for any reason other than our own dispose(), stop
      // timers and disable auto-resume: without events we cannot cancel safely.
      if (!abort.signal.aborted && !controller.closed) {
        log({ event: "event-stream-ended", message: "disabling auto-resume until plugin reload" })
        controller.dispose()
      }
      abort.abort()
    }
  })()
  void pump.catch(() => {})

  return {
    controller,
    dispose() {
      controller.dispose()
      abort.abort()
    },
  }
}

export default {
  id: "opencode-retry-policy",
  async setup(ctx) {
    const modelAliases = normalizeModelAliases(ctx.options?.models)
    const resumeConfig = normalizeAutoResumeConfig(ctx.options?.autoResume, {
      hasRetryHookAliases: modelAliases.length > 0,
    })

    if (modelAliases.length > 0) {
      await ctx.session.hook("retry", (event) => {
        if (!shouldRetryNestedModelNotFound(event, modelAliases)) return
        const delay = retryDelayForAttempt(event.attempt)
        if (delay === undefined) return
        event.decision = { retry: true, delay }
      })
    }

    if (
      !resumeConfig ||
      typeof ctx.event?.subscribe !== "function" ||
      !ctx.session?.context ||
      !ctx.session?.synthetic
    ) {
      return
    }

    const log = defaultLog
    const autoResume = registerAutoResume(ctx, resumeConfig, log)
    if (resumeConfig.droppedPermanentType) {
      log({
        event: "config-warning",
        message: `autoResume.errorTypes dropped ${PERMANENT_REQUEST_ERROR_TYPE} because options.models retry hook is enabled`,
      })
    }
    return async () => {
      autoResume.dispose()
    }
  },
}
