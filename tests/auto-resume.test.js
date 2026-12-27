import test from "node:test"
import assert from "node:assert/strict"

import plugin, {
  AutoResumeController,
  DEFAULT_RESUME_DELAYS_MS,
  DEFAULT_RESUME_INSTRUCTION,
  findResumeAnchor,
  isTransientResumeError,
  modelAliasFor,
  normalizeAutoResumeConfig,
  RESUME_EVENT_TYPES,
  slotTurnState,
} from "../index.js"

const ALIAS = "my-omni/openai-api-pool"
const DESCRIPTION = "Auto-resume after temporary network error"

function cfg(overrides = {}) {
  return normalizeAutoResumeConfig({ models: [ALIAS], ...overrides })
}

function failedEvent(sessionID, error = { type: "provider.transport", message: "ECONNRESET" }) {
  return { type: "session.execution.failed", data: { sessionID, error } }
}

function inboxEvent(sessionID, itemType = "user") {
  return { type: "session.inbox.enqueued", data: { sessionID, item: { type: itemType } } }
}

function execEvent(type, sessionID) {
  return { type, data: { sessionID } }
}

function assistantError(id, error = { type: "provider.transport" }, model = { providerID: "my-omni", id: "openai-api-pool" }, created) {
  const m = { id, type: "assistant", finish: "error", error, model }
  if (created !== undefined) m.time = { created }
  return m
}

function makeFakeTimers() {
  let nextHandle = 1
  const timers = new Map()
  return {
    timers,
    schedule(fn, ms) {
      const handle = nextHandle++
      timers.set(handle, { fn, ms, handle })
      return handle
    },
    cancel(handle) {
      timers.delete(handle)
    },
    pendingCount() {
      return timers.size
    },
    pendingDelays() {
      return [...timers.values()].sort((a, b) => a.handle - b.handle).map((t) => t.ms)
    },
    runOne() {
      const first = [...timers.values()].sort((a, b) => a.handle - b.handle)[0]
      if (!first) return false
      timers.delete(first.handle)
      first.fn()
      return true
    },
    runAll() {
      for (let guard = 0; guard < 100 && this.runOne(); guard++) {
        // keep going
      }
    },
  }
}

function makeHarness(options = {}) {
  const fakeTimers = makeFakeTimers()
  const calls = { synthetic: [] }
  const logs = []
  let defaultMessages = options.messages ?? [
    { id: "u1", type: "user" },
    assistantError("a1"),
    { id: "idle1", type: "idle" },
  ]
  const sessionOverrides = new Map()
  const state = {
    failContextCount: 0,
    failSyntheticCount: 0,
    onContext: options.onContext,
    onSynthetic: options.onSynthetic,
    contextCalls: 0,
  }
  const sessionApi = {
    async context(arg) {
      state.contextCalls += 1
      if (state.onContext) await state.onContext()
      if (state.failContextCount > 0) {
        state.failContextCount -= 1
        throw new Error("context unavailable")
      }
      const sid = arg?.sessionID
      return sessionOverrides.has(sid) ? sessionOverrides.get(sid) : defaultMessages
    },
    async synthetic(payload) {
      calls.synthetic.push(payload)
      if (state.failSyntheticCount > 0) {
        state.failSyntheticCount -= 1
        throw new Error("admission failed: " + "x".repeat(200))
      }
      if (state.onSynthetic) await state.onSynthetic(payload)
      return { id: `syn-${calls.synthetic.length}` }
    },
  }
  const randomValues = options.randomValues
  let randomIndex = 0
  const controller = new AutoResumeController({
    config: cfg(options.config),
    sessionApi,
    schedule: fakeTimers.schedule,
    cancel: fakeTimers.cancel,
    onLog: (entry) => logs.push(entry),
    random: randomValues
      ? () => randomValues[Math.min(randomIndex++, randomValues.length - 1)]
      : undefined,
  })
  let clock = 1_000_000
  return {
    controller,
    fakeTimers,
    calls,
    logs,
    state,
    setMessages(next, sessionID) {
      if (sessionID) sessionOverrides.set(sessionID, next)
      else defaultMessages = next
    },
    // Mirrors real OpenCode: the synthetic message materializes in context and its
    // assistant message gets finish/completed BEFORE the terminal execution event.
    completeResumedTurn(synId, finish = "stop", sessionID = "s1") {
      clock += 10
      sessionOverrides.set(sessionID, [
        { id: "u1", type: "user", time: { created: clock - 50 } },
        assistantError("a1"),
        { id: synId, type: "synthetic", time: { created: clock } },
        { id: `turn-${clock}`, type: "assistant", finish, error: finish === "error" ? { type: "provider.transport" } : undefined, model: { providerID: "my-omni", id: "openai-api-pool" }, time: { created: clock + 5, completed: clock + 8 } },
        { id: `idle-${clock}`, type: "idle", outcome: finish === "error" ? "failed" : "succeeded", time: { created: clock + 9 } },
      ])
    },
  }
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

// ---------------------------------------------------------------------------
// Config normalization
// ---------------------------------------------------------------------------

test("auto-resume config is disabled by default and requires explicit models", () => {
  assert.equal(normalizeAutoResumeConfig(undefined), undefined)
  assert.equal(normalizeAutoResumeConfig({}), undefined)
  assert.equal(normalizeAutoResumeConfig({ models: [] }), undefined)
  assert.equal(normalizeAutoResumeConfig({ models: ["bad"] }), undefined)
  assert.equal(normalizeAutoResumeConfig(null), undefined)
  assert.equal(normalizeAutoResumeConfig({ models: [ALIAS] }).maxConcurrent, 2)
})

test("auto-resume config clamps delays, bounds maxAttempts, and trims strings", () => {
  const config = cfg({
    models: [ALIAS, ALIAS, "bad"],
    maxAttempts: 500,
    delaysMs: [-5, 100, "x", Number.NaN, 9_999_999],
    errorTypes: [" provider.transport ", "", "   "],
    instruction: "  do the thing  ",
  })
  assert.deepEqual(config.models, [ALIAS])
  assert.equal(config.maxAttempts, 3)
  assert.deepEqual(config.delaysMs, [0, 100, 900_000])
  assert.deepEqual(config.errorTypes, ["provider.transport"])
  assert.equal(config.instruction, "do the thing")
  assert.equal(Object.prototype.propertyIsEnumerable.call(config, "droppedPermanentType"), false)

  const defaults = cfg()
  assert.deepEqual(defaults.delaysMs, DEFAULT_RESUME_DELAYS_MS)
  assert.deepEqual(defaults.errorTypes, ["provider.transport", "provider.timeout"])
  assert.equal(defaults.jitter, 0.2)
  assert.equal(defaults.maxConcurrent, 2)

  assert.equal(cfg({ maxAttempts: 0 }).maxAttempts, 3)
  assert.equal(cfg({ maxAttempts: 11 }).maxAttempts, 3)
  assert.equal(cfg({ maxAttempts: 1 }).maxAttempts, 1)
  assert.equal(cfg({ maxAttempts: 10 }).maxAttempts, 10)
  assert.deepEqual(cfg({ delaysMs: ["x", -1 * Number.POSITIVE_INFINITY] }).delaysMs, DEFAULT_RESUME_DELAYS_MS)
  assert.deepEqual(cfg({ errorTypes: [] }).errorTypes, ["provider.transport", "provider.timeout"])
  assert.deepEqual(cfg({ errorTypes: ["   "] }).errorTypes, ["provider.transport", "provider.timeout"])
  assert.equal(cfg({ maxConcurrent: 0 }).maxConcurrent, 2)
  assert.equal(cfg({ maxConcurrent: 5 }).maxConcurrent, 5)
  assert.equal(cfg({ jitter: 0 }).jitter, 0)
  assert.equal(cfg({ jitter: 0.9 }).jitter, 0.2)
})

test("errorTypes overlap with the 404 retry hook is refused, not silently resumed", () => {
  const config = normalizeAutoResumeConfig(
    { models: [ALIAS], errorTypes: ["provider.invalid-request", "provider.transport"] },
    { hasRetryHookAliases: true },
  )
  assert.deepEqual(config.errorTypes, ["provider.transport"])
  assert.equal(config.droppedPermanentType, true)

  const onlyBad = normalizeAutoResumeConfig(
    { models: [ALIAS], errorTypes: ["provider.invalid-request"] },
    { hasRetryHookAliases: true },
  )
  assert.deepEqual(onlyBad.errorTypes, [], "only overlap type dropped -> nothing resumes")
  assert.equal(onlyBad.droppedPermanentType, true)

  // Without the 404 hook, an explicit override is still allowed (operator choice).
  const noHook = normalizeAutoResumeConfig(
    { models: [ALIAS], errorTypes: ["provider.invalid-request"] },
    { hasRetryHookAliases: false },
  )
  assert.deepEqual(noHook.errorTypes, ["provider.invalid-request"])
})

test("modelAliasFor and isTransientResumeError reject malformed inputs", () => {
  assert.equal(modelAliasFor({ providerID: "my-omni", id: "openai-api-pool" }), ALIAS)
  assert.equal(modelAliasFor({ providerID: "a/b", id: "x" }), undefined)
  assert.equal(modelAliasFor({ providerID: "my omni", id: "x" }), undefined)
  assert.equal(modelAliasFor({ providerID: "", id: "x" }), undefined)
  assert.equal(modelAliasFor({ providerID: "p" }), undefined)
  assert.equal(modelAliasFor(null), undefined)
  assert.equal(isTransientResumeError({ type: "provider.timeout" }, ["provider.timeout"]), true)
  assert.equal(isTransientResumeError({ type: "provider.auth" }, ["provider.timeout"]), false)
  assert.equal(isTransientResumeError(null, ["provider.timeout"]), false)
  assert.equal(isTransientResumeError({ type: "provider.transport" }, undefined), false)
})

test("findResumeAnchor requires a trailing failed assistant on an allowed model", () => {
  assert.equal(findResumeAnchor([{ id: "u", type: "user" }, assistantError("a"), { id: "i", type: "idle" }], cfg()), "a")
  assert.equal(findResumeAnchor([assistantError("a"), { id: "u2", type: "user" }], cfg()), undefined)
  assert.equal(findResumeAnchor([assistantError("a", { type: "provider.auth" })], cfg()), undefined)
  assert.equal(
    findResumeAnchor([assistantError("a", { type: "provider.transport" }, { providerID: "my-omni", id: "other" })], cfg()),
    undefined,
  )
  assert.equal(findResumeAnchor([{ id: "u", type: "user" }], cfg()), undefined)
  assert.equal(findResumeAnchor([assistantError("a", { type: "provider.transport" }, { providerID: "my-omni" })], cfg()), undefined)
  assert.equal(findResumeAnchor([{ ...assistantError("a"), finish: "stop" }], cfg()), undefined)
  assert.equal(findResumeAnchor(undefined, cfg()), undefined)
  assert.equal(findResumeAnchor([assistantError("a")], undefined), undefined)
  assert.equal(findResumeAnchor({ data: [assistantError("a")] }, cfg()), "a")
})

test("findResumeAnchor sorts by time.created when present", () => {
  // Array order claims a1 (200) is last, timestamps say u2 (300) is newer -> undefined only if sorted.
  const wrongOrder = [
    { id: "u2", type: "user", time: { created: 300 } },
    assistantError("a1", { type: "provider.transport" }, undefined, 200),
  ]
  assert.equal(findResumeAnchor(wrongOrder, cfg()), undefined, "unsorted last element would be a1")

  // Positive control: newest timestamp is a failed assistant a2 -> must return its id.
  const assistantNewer = [
    assistantError("a1", { type: "provider.transport" }, undefined, 100),
    { id: "u1", type: "user", time: { created: 150 } },
    assistantError("a2", { type: "provider.transport" }, undefined, 200),
  ]
  assert.equal(findResumeAnchor(assistantNewer, cfg()), "a2")
  // Out-of-order two assistants: a3 at 250 first in array, a1 at 100 second -> sorted last is a3.
  assert.equal(
    findResumeAnchor([assistantError("a3", { type: "provider.transport" }, undefined, 250), assistantError("a1", { type: "provider.transport" }, undefined, 100)], cfg()),
    "a3",
  )
})

// ---------------------------------------------------------------------------
// Controller behavior
// ---------------------------------------------------------------------------

test("resumes a transient failure once with the exact payload contract after the delay", async () => {
  const h = makeHarness({ config: { delaysMs: [1_000, 2_000], jitter: 0 } })
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  assert.equal(h.fakeTimers.pendingCount(), 1)
  assert.deepEqual(h.fakeTimers.pendingDelays(), [1_000])
  assert.equal(h.calls.synthetic.length, 0)

  h.fakeTimers.runOne()
  await flush()
  assert.deepEqual(h.calls.synthetic[0], {
    sessionID: "s1",
    text: DEFAULT_RESUME_INSTRUCTION,
    description: DESCRIPTION,
    resume: true,
  })
  assert.ok(h.logs.some((l) => l.event === "resume-sent" && l.attempt === 1))
})

test("custom instruction is trimmed and forwarded", async () => {
  const h = makeHarness({ config: { delaysMs: [10], jitter: 0, instruction: "  keep going  " } })
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  h.fakeTimers.runOne()
  await flush()
  assert.equal(h.calls.synthetic[0].text, "keep going")
})

test("uses the escalating delay ladder across repeated failures and stops at the cap with a log", async () => {
  const h = makeHarness({ config: { maxAttempts: 2, delaysMs: [1_000, 5_000], jitter: 0 } })
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  assert.deepEqual(h.fakeTimers.pendingDelays(), [1_000], "first attempt uses delaysMs[0]")
  h.fakeTimers.runOne()
  await flush()
  assert.equal(h.calls.synthetic.length, 1)
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  assert.deepEqual(h.fakeTimers.pendingDelays(), [5_000], "second attempt uses delaysMs[1]")
  h.fakeTimers.runOne()
  await flush()
  assert.equal(h.calls.synthetic.length, 2)
  assert.equal(h.fakeTimers.pendingCount(), 0)

  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  assert.equal(h.fakeTimers.pendingCount(), 0, "capped: no timer scheduled")
  assert.equal(h.calls.synthetic.length, 2)
  assert.ok(h.logs.some((l) => l.event === "resume-cap-reached" && l.attempts === 2))
})

test("repeats the last delay entry when maxAttempts exceeds delaysMs length", async () => {
  const h = makeHarness({ config: { maxAttempts: 3, delaysMs: [1_000, 4_000], jitter: 0 } })
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  h.fakeTimers.runOne()
  await flush()
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  assert.deepEqual(h.fakeTimers.pendingDelays(), [4_000])
  h.fakeTimers.runOne()
  await flush()
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  assert.deepEqual(h.fakeTimers.pendingDelays(), [4_000], "third attempt reuses last delay")
})

test("applies proportional jitter within configured bounds", async () => {
  const low = makeHarness({ config: { delaysMs: [10_000], jitter: 0.2 }, randomValues: [0] })
  low.controller.handleEvent(failedEvent("s1"))
  await flush()
  assert.deepEqual(low.fakeTimers.pendingDelays(), [8_000])

  const high = makeHarness({ config: { delaysMs: [10_000], jitter: 0.2 }, randomValues: [0.999999] })
  high.controller.handleEvent(failedEvent("s1"))
  await flush()
  assert.equal(high.fakeTimers.pendingDelays()[0], 12_000)
})

test("session success resets the attempt budget", async () => {
  const h = makeHarness({ config: { maxAttempts: 1, delaysMs: [10], jitter: 0 } })
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  h.fakeTimers.runOne()
  await flush()
  assert.equal(h.calls.synthetic.length, 1)

  // First resumed attempt fails transiently -> budget is spent (maxAttempts=1).
  h.setMessages([{ id: "u1", type: "user" }, assistantError("a2"), { id: "i2", type: "idle" }])
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  assert.equal(h.fakeTimers.pendingCount(), 0, "budget spent before success")

  // Now a success arrives, then a fresh failure -> budget restored.
  h.setMessages([{ id: "u1", type: "user" }, { id: "ok", type: "assistant", finish: "stop" }, { id: "i3", type: "idle" }])
  h.controller.handleEvent(execEvent("session.execution.succeeded", "s1"))
  h.setMessages([{ id: "u1", type: "user" }, assistantError("a3"), { id: "i4", type: "idle" }])
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  h.fakeTimers.runOne()
  await flush()
  assert.equal(h.calls.synthetic.length, 2, "budget reset by success")
})

test("interrupt resets the budget and cancels pending resume", async () => {
  const h = makeHarness({ config: { maxAttempts: 1, delaysMs: [10], jitter: 0 } })
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  h.fakeTimers.runOne()
  await flush()
  assert.equal(h.calls.synthetic.length, 1)

  h.controller.handleEvent(execEvent("session.execution.interrupted", "s1"))
  h.setMessages([{ id: "u1", type: "user" }, assistantError("a2"), { id: "i2", type: "idle" }])
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  h.fakeTimers.runOne()
  await flush()
  assert.equal(h.calls.synthetic.length, 2, "budget reset after interrupt")
})

test("a user message cancels a pending resume and resets the attempt budget", async () => {
  const h = makeHarness({ config: { maxAttempts: 1, delaysMs: [1_000], jitter: 0 } })
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  assert.equal(h.fakeTimers.pendingCount(), 1)

  h.controller.handleEvent(inboxEvent("s1", "user"))
  assert.equal(h.fakeTimers.pendingCount(), 0)
  h.fakeTimers.runAll()
  await flush()
  assert.equal(h.calls.synthetic.length, 0)

  h.setMessages([{ id: "u2", type: "user" }, assistantError("a2"), { id: "i2", type: "idle" }])
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  h.fakeTimers.runAll()
  await flush()
  assert.equal(h.calls.synthetic.length, 1)
})

test("synthetic inbox events from our own resume do not cancel or reset", async () => {
  const h = makeHarness({ config: { maxAttempts: 2, delaysMs: [1_000, 2_000], jitter: 0 } })
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  h.controller.handleEvent(inboxEvent("s1", "synthetic"))
  assert.equal(h.fakeTimers.pendingCount(), 1)
  h.fakeTimers.runOne()
  await flush()
  assert.equal(h.calls.synthetic.length, 1)
})

test("compaction inbox items cancel a pending resume like other non-synthetic items", async () => {
  const h = makeHarness({ config: { delaysMs: [1_000], jitter: 0 } })
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  h.controller.handleEvent(inboxEvent("s1", "compaction"))
  assert.equal(h.fakeTimers.pendingCount(), 0)
})

test("execution started or interrupted cancels a pending resume", async () => {
  for (const type of ["session.execution.started", "session.execution.interrupted", "session.execution.succeeded"]) {
    const h = makeHarness({ config: { delaysMs: [1_000], jitter: 0 } })
    h.controller.handleEvent(failedEvent("s1"))
    await flush()
    h.controller.handleEvent(execEvent(type, "s1"))
    h.fakeTimers.runAll()
    await flush()
    assert.equal(h.calls.synthetic.length, 0, `${type} must cancel pending resume`)
  }
})

test("a non-transient failure cancels an already scheduled resume", async () => {
  const h = makeHarness({ config: { delaysMs: [1_000], jitter: 0 } })
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  h.controller.handleEvent(failedEvent("s1", { type: "provider.auth", status: 401 }))
  assert.equal(h.fakeTimers.pendingCount(), 0)
  assert.equal(h.controller.sessions.size, 0)
})

test("a duplicate failure event does not schedule two resumes", async () => {
  const h = makeHarness({ config: { delaysMs: [1_000], jitter: 0 } })
  h.controller.handleEvent(failedEvent("s1"))
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  assert.equal(h.fakeTimers.pendingCount(), 1)
  h.fakeTimers.runOne()
  await flush()
  assert.equal(h.calls.synthetic.length, 1)
})

test("a user message that arrives during the context read prevents scheduling", async () => {
  const h = makeHarness({
    config: { delaysMs: [1_000], jitter: 0 },
    onContext: async () => {
      h.setMessages([{ id: "u1", type: "user" }, assistantError("a1"), { id: "u2", type: "user" }])
      h.controller.handleEvent(inboxEvent("s1", "user"))
    },
  })
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  assert.equal(h.fakeTimers.pendingCount(), 0)
  assert.equal(h.calls.synthetic.length, 0)
})

test("the pre-send check re-reads context and refuses if a user message became last", async () => {
  const h = makeHarness({ config: { delaysMs: [1_000], jitter: 0 } })
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  h.setMessages([{ id: "u1", type: "user" }, assistantError("a1"), { id: "u2", type: "user" }])
  h.fakeTimers.runOne()
  await flush()
  assert.equal(h.calls.synthetic.length, 0)
})

test("anchor mismatch against a DIFFERENT failed assistant reschedules instead of dropping", async () => {
  const h = makeHarness({ config: { delaysMs: [1_000], jitter: 0 } })
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  assert.equal(h.fakeTimers.pendingCount(), 1)

  // A new failure produced message a2 (its start event was missed).
  h.setMessages([{ id: "u1", type: "user" }, assistantError("a1"), assistantError("a2")])
  h.fakeTimers.runOne()
  await flush()
  assert.equal(h.calls.synthetic.length, 0, "did not fire immediately on mismatched anchor")
  assert.equal(h.fakeTimers.pendingCount(), 1, "rescheduled against new anchor")

  h.fakeTimers.runOne()
  await flush()
  assert.equal(h.calls.synthetic.length, 1, "new anchor is resumed on the next timer")
})

test("unlisted model failures do not leave entries in the session map", async () => {
  const h = makeHarness({ config: { delaysMs: [1_000], jitter: 0 } })
  h.setMessages([{ id: "u1", type: "user" }, assistantError("a1", { type: "provider.transport" }, { providerID: "my-omni", id: "other" })])
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  assert.equal(h.controller.sessions.size, 0, "no permanent entry for unresumable failure")
  assert.equal(h.fakeTimers.pendingCount(), 0)
})

test("context read failure retries with the exact backoff ladder and then succeeds", async () => {
  const h = makeHarness({ config: { delaysMs: [10], jitter: 0 } })
  h.state.failContextCount = 3
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  assert.deepEqual(h.fakeTimers.pendingDelays(), [2_000], "1st context retry delay 2s")
  h.fakeTimers.runOne()
  await flush()
  assert.deepEqual(h.fakeTimers.pendingDelays(), [5_000], "2nd context retry delay 5s")
  h.fakeTimers.runOne()
  await flush()
  assert.deepEqual(h.fakeTimers.pendingDelays(), [15_000], "3rd context retry delay 15s")
  h.fakeTimers.runOne()
  await flush()
  assert.equal(h.calls.synthetic.length, 1, "sent right after context recovery without an extra delay")
  assert.equal(h.fakeTimers.pendingCount(), 0, "no extra resume delay timer was scheduled")
})

test("context read failure during pre-send fire retries without losing the attempt", async () => {
  const h = makeHarness({ config: { delaysMs: [10], jitter: 0 } })
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  h.state.failContextCount = 1
  h.fakeTimers.runOne() // fire -> context fails -> context retry armed
  await flush()
  assert.equal(h.calls.synthetic.length, 0)
  assert.equal(h.fakeTimers.pendingCount(), 1)

  h.fakeTimers.runOne() // context retry -> fire succeeds
  await flush()
  assert.equal(h.calls.synthetic.length, 1)
  assert.equal(h.controller.sessions.get("s1").attempts, 1, "context failure did not consume an attempt")
})

test("a failing synthetic call is caught, logged, and releases the concurrency slot", async () => {
  const h = makeHarness({ config: { delaysMs: [10], jitter: 0 } })
  h.state.failSyntheticCount = 1
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  h.fakeTimers.runOne()
  await flush()
  assert.equal(h.calls.synthetic.length, 1)
  assert.equal(h.controller.activeResumes, 0, "slot released on failure")
  const failedLog = h.logs.find((l) => l.event === "resume-failed")
  assert.ok(failedLog)
  assert.ok(failedLog.message.length <= 120, "error message truncated to 120 chars")
})

test("maxConcurrent defers extra resumes until an earlier resume finishes", async () => {
  const h = makeHarness({ config: { maxConcurrent: 1, delaysMs: [10], jitter: 0 } })
  h.controller.handleEvent(failedEvent("s1"))
  h.controller.handleEvent(failedEvent("s2"))
  await flush()
  assert.equal(h.fakeTimers.pendingCount(), 2)

  h.fakeTimers.runOne() // s1 fires
  await flush()
  assert.equal(h.calls.synthetic.length, 1)
  assert.equal(h.controller.activeResumes, 1)

  h.fakeTimers.runOne() // s2 tries but defers
  await flush()
  assert.equal(h.calls.synthetic.length, 1, "s2 deferred by concurrency cap")
  assert.ok(h.logs.some((l) => l.event === "resume-deferred-concurrency" && l.sessionID === "s2"))

  // s1 finishes -> context records its completed assistant -> slot freed on check.
  h.completeResumedTurn("syn-1", "stop")
  h.controller.handleEvent(execEvent("session.execution.succeeded", "s1"))
  await flush()
  assert.equal(h.controller.activeResumes, 0)
  h.fakeTimers.runOne()
  await flush()
  assert.equal(h.calls.synthetic.length, 2)
  assert.equal(h.calls.synthetic[1].sessionID, "s2")
})

test("concurrency slot is released by a watchdog timer if a resumed turn never terminates", async () => {
  const h = makeHarness({ config: { delaysMs: [10], jitter: 0 } })
  const slotTimers = makeFakeTimers()
  h.controller.scheduleSlot = slotTimers.schedule
  h.controller.cancelSlot = slotTimers.cancel

  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  h.fakeTimers.runOne()
  await flush()
  assert.equal(h.controller.activeResumes, 1)
  assert.equal(slotTimers.pendingCount(), 2, "watchdog timer plus no-start liveness check")
  const watchdogEntry = [...slotTimers.timers.values()].find((t) => t.ms === 15 * 60 * 1000)
  assert.ok(watchdogEntry)
  slotTimers.timers.delete(watchdogEntry.handle)
  watchdogEntry.fn()
  assert.equal(h.controller.activeResumes, 0, "watchdog released the stuck slot")
  assert.equal(slotTimers.pendingCount(), 0, "watchdog also cancelled the no-start check")
  h.controller.dispose()
})

test("different sessions are isolated", async () => {
  const h = makeHarness({ config: { delaysMs: [1_000], jitter: 0 } })
  h.controller.handleEvent(failedEvent("s1"))
  h.controller.handleEvent(failedEvent("s2"))
  await flush()
  assert.equal(h.fakeTimers.pendingCount(), 2)
  h.controller.handleEvent(inboxEvent("s1", "user"))
  assert.equal(h.fakeTimers.pendingCount(), 1)
  h.fakeTimers.runAll()
  await flush()
  assert.equal(h.calls.synthetic.length, 1)
  assert.equal(h.calls.synthetic[0].sessionID, "s2")
})

test("dispose cancels pending timers, releases slots, and stops further handling", async () => {
  const h = makeHarness({ config: { delaysMs: [1_000], jitter: 0 } })
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  h.controller.dispose()
  h.fakeTimers.runAll()
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  assert.equal(h.fakeTimers.pendingCount(), 0)
  assert.equal(h.calls.synthetic.length, 0)
  assert.equal(h.controller.sessions.size, 0)
  h.controller.dispose() // idempotent
})

test("RESUME_EVENT_TYPES lists exactly the five lifecycle events", () => {
  assert.deepEqual([...RESUME_EVENT_TYPES].sort(), [
    "session.execution.failed",
    "session.execution.interrupted",
    "session.execution.succeeded",
    "session.execution.started",
    "session.inbox.enqueued",
  ].sort())
})

// ---------------------------------------------------------------------------
// plugin.setup wiring
// ---------------------------------------------------------------------------

test("plugin setup with only auto-resume registers no retry hook and pumps real events", async () => {
  let hookRegistered = false
  const sent = []
  let releaseStream
  const gate = new Promise((resolve) => { releaseStream = resolve })
  let delivered = false
  const disposed = await plugin.setup({
    options: { autoResume: { models: [ALIAS], delaysMs: [5], jitter: 0 } },
    session: {
      hook() { hookRegistered = true },
      async context() {
        return [assistantError("a1")]
      },
      async synthetic(payload) {
        sent.push(payload)
      },
    },
    event: {
      subscribe() {
        return (async function* () {
          yield failedEvent("s9")
          delivered = true
          await gate
        })()
      },
    },
  })
  assert.equal(hookRegistered, false)
  assert.equal(typeof disposed, "function")
  const deadline = Date.now() + 5_000
  while (sent.length < 1 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(delivered || sent.length === 1, true)
  assert.equal(sent.length, 1, "event pump drove the controller and sent a synthetic resume")
  assert.equal(sent[0].sessionID, "s9")

  releaseStream()
  await disposed()
  await disposed() // disposer safe to call twice
})

test("plugin setup disposes and stops timers when the event stream dies unexpectedly", async () => {
  const sent = []
  const disposed = await plugin.setup({
    options: { autoResume: { models: [ALIAS], delaysMs: [10], jitter: 0 } },
    session: {
      hook() {},
      async context() { return [assistantError("a1")] },
      async synthetic(payload) { sent.push(payload) },
    },
    event: {
      subscribe() {
        return (async function* () {
          yield failedEvent("s1")
          throw new Error("stream broke")
        })()
      },
    },
  })
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(sent.length, 0, "no resume after the event stream died")
  await disposed()
})

test("plugin setup with only options.models does not subscribe to events", async () => {
  let hookCount = 0
  let subscribeCalls = 0
  const result = await plugin.setup({
    options: { models: [ALIAS] },
    session: { hook: () => { hookCount += 1 } },
    event: { subscribe: () => { subscribeCalls += 1 } },
  })
  assert.equal(hookCount, 1, "404 retry hook registered for configured models")
  assert.equal(subscribeCalls, 0, "auto-resume did not subscribe")
  assert.equal(result, undefined)
})

test("plugin setup drops overlapping invalid-request from autoResume when 404 hook is active", async () => {
  let syntheticCalls = 0
  let subscribedTypes
  const disposed = await plugin.setup({
    options: { models: [ALIAS], autoResume: { models: [ALIAS], errorTypes: ["provider.invalid-request"], delaysMs: [5], jitter: 0 } },
    session: {
      hook() {},
      async context() { return [assistantError("a1", { type: "provider.invalid-request" })] },
      async synthetic() { syntheticCalls += 1 },
    },
    event: {
      subscribe({ types }) {
        subscribedTypes = types
        return (async function* () {
          yield failedEvent("s1", { type: "provider.invalid-request" })
          yield new Promise(() => {})
        })()
      },
    },
  })
  assert.ok(subscribedTypes.includes("session.execution.failed"))
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(syntheticCalls, 0, "overlap type must never reach session.synthetic")
  await disposed()
})

test("plugin setup without either feature registers nothing", async () => {
  let called = 0
  const result = await plugin.setup({
    options: {},
    session: { hook: () => (called += 1) },
    event: { subscribe: () => (called += 1) },
  })
  assert.equal(called, 0)
  assert.equal(result, undefined)
})

test("context retry gives up after bounded retries and leaves no timer or unprunable entry", async () => {
  const h = makeHarness({ config: { delaysMs: [10], jitter: 0 } })
  h.state.failContextCount = 100
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  for (let i = 0; i < 5; i++) {
    assert.equal(h.fakeTimers.pendingCount(), 1, `retry round ${i} has exactly one timer`)
    h.fakeTimers.runOne()
    await flush()
  }
  assert.equal(h.fakeTimers.pendingCount(), 0, "no timer remains after give-up")
  assert.equal(h.controller.sessions.size, 0, "state entry cleaned after give-up")
  assert.ok(h.logs.some((l) => l.event === "resume-context-giveup"))
  assert.equal(h.calls.synthetic.length, 0)
})

test("budget survives idle scheduling-state TTL pruning (no silent budget reset)", async () => {
  const h = makeHarness({ config: { maxAttempts: 1, delaysMs: [10], jitter: 0 } })
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  h.fakeTimers.runOne()
  await flush()
  assert.equal(h.calls.synthetic.length, 1)
  assert.equal(h.controller.sessions.get("s1").attempts, 1)
  // Resumed turn fails transiently: slot released, budget spent -> capped idle state.
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  assert.equal(h.controller.isIdleState(h.controller.sessions.get("s1")), true)

  // Simulate 31 minutes passing with no timer and no active slot, then prune.
  const st = h.controller.sessions.get("s1")
  st.touchedAt = Date.now() - 31 * 60 * 1000
  h.controller.pruneIdle()
  assert.equal(h.controller.sessions.size, 0, "idle scheduling state evicted")

  // Next transient failure re-creates scheduling state but must still see spent budget.
  h.setMessages([{ id: "u1", type: "user" }, assistantError("a2"), { id: "i2", type: "idle" }])
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  assert.equal(h.fakeTimers.pendingCount(), 0, "budget NOT reset by idle pruning")
  assert.ok(h.logs.some((l) => l.event === "resume-cap-reached"))

  // A success still resets budget as documented.
  h.controller.handleEvent(execEvent("session.execution.succeeded", "s1"))
  h.setMessages([{ id: "u1", type: "user" }, assistantError("a3"), { id: "i3", type: "idle" }])
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  h.fakeTimers.runOne()
  await flush()
  assert.equal(h.calls.synthetic.length, 2)
})

test("user message during an active resumed turn keeps the slot held until terminal execution event", async () => {
  const h = makeHarness({ config: { maxConcurrent: 1, delaysMs: [10], jitter: 0 } })
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  h.fakeTimers.runOne()
  await flush()
  assert.equal(h.controller.activeResumes, 1)
  assert.equal(h.controller.slots.has("s1"), true)

  // User takes over while the resumed turn is still executing.
  h.controller.handleEvent(inboxEvent("s1", "user"))
  assert.equal(h.controller.sessions.has("s1"), false, "pending timers/budget cleared")
  assert.equal(h.controller.activeResumes, 1, "slot NOT released early")
  assert.equal(h.controller.slots.has("s1"), true)

  // Another session trying to resume must defer while maxConcurrent=1 is still occupied.
  h.setMessages([{ id: "u9", type: "user" }, assistantError("a9"), { id: "i9", type: "idle" }])
  h.controller.handleEvent(failedEvent("s2"))
  await flush()
  h.fakeTimers.runOne()
  await flush()
  assert.equal(h.calls.synthetic.length, 1, "s2 deferred because s1 resumed turn still counts")
  assert.ok(h.logs.some((l) => l.event === "resume-deferred-concurrency" && l.sessionID === "s2"))

  // Terminal event for s1 arrives AFTER state was deleted -> context confirms completion -> slot released.
  h.completeResumedTurn("syn-1", "stop")
  h.controller.handleEvent(execEvent("session.execution.succeeded", "s1"))
  await flush()
  assert.equal(h.controller.activeResumes, 0, "slot released by context-confirmed turn end even after state removal")
  assert.equal(h.controller.slots.size, 0)

  h.fakeTimers.runOne() // s2 deferred timer fires now and succeeds
  await flush()
  assert.equal(h.calls.synthetic.length, 2)
  assert.equal(h.calls.synthetic[1].sessionID, "s2")
})

test("slot release is idempotent and dispose releases all slots", async () => {
  const h = makeHarness({ config: { delaysMs: [10], jitter: 0 } })
  assert.equal(h.controller.acquireSlot("s1"), true)
  assert.equal(h.controller.acquireSlot("s1"), false)
  assert.equal(h.controller.activeResumes, 1)
  assert.equal(h.controller.slots.size, 1)
  h.controller.releaseSlot("s1")
  assert.equal(h.controller.activeResumes, 0)
  h.controller.releaseSlot("s1")
  assert.equal(h.controller.activeResumes, 0, "double release is safe")
  h.controller.acquireSlot("s1")
  h.controller.acquireSlot("s2")
  h.controller.dispose()
  assert.equal(h.controller.activeResumes, 0)
  assert.equal(h.controller.slots.size, 0)
})

test("missing start event after synthetic admission triggers bounded retry with slot release", async () => {
  const h = makeHarness({ config: { delaysMs: [10], jitter: 0 } })
  const slotTimers = makeFakeTimers()
  h.controller.scheduleSlot = slotTimers.schedule
  h.controller.cancelSlot = slotTimers.cancel

  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  h.fakeTimers.runOne()
  await flush()
  assert.equal(h.calls.synthetic.length, 1)
  assert.equal(h.controller.activeResumes, 1)

  // Simulate no-start check firing twice (no execution.started arrives).
  for (let round = 0; round < 2; round++) {
    const check = [...slotTimers.timers.values()].find((t) => t.ms === 30 * 1000)
    assert.ok(check, `no-start check ${round + 1} armed`)
    slotTimers.timers.delete(check.handle)
    check.fn()
    await flush()
    assert.equal(h.controller.activeResumes, 0, "slot released before re-scheduling")
    h.fakeTimers.runOne()
    await flush()
  }
  assert.equal(h.calls.synthetic.length, 3, "initial resume plus 2 no-start retries")
  // Third missing start -> give up.
  const check = [...slotTimers.timers.values()].find((t) => t.ms === 30 * 1000)
  slotTimers.timers.delete(check.handle)
  check.fn()
  await flush()
  assert.equal(h.calls.synthetic.length, 3, "gives up after MAX_NO_START_RETRIES")
  assert.equal(h.controller.activeResumes, 0)
  assert.ok(h.logs.some((l) => l.event === "resume-start-missing-giveup"))
  h.controller.dispose()
})

test("deferral loop is bounded by MAX_DEFERRALS (give-up instead of infinite polling)", async () => {
  const h = makeHarness({ config: { maxConcurrent: 1, delaysMs: [10], jitter: 0 } })
  // Occupy the only slot via a real acquire so activeResumes === slots.size holds.
  h.controller.acquireSlot("foreign-session")
  assert.equal(h.controller.slots.size, 1)
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  for (let i = 0; i < 35; i++) {
    h.fakeTimers.runOne()
    await flush()
  }
  assert.equal(h.calls.synthetic.length, 0)
  assert.ok(h.logs.some((l) => l.event === "resume-defer-giveup"), "deferral give-up logged")
  assert.equal(h.fakeTimers.pendingCount(), 0, "no deferral timer left after give-up")
})

test("scheduleRetryTimer survives a synchronous scheduler without leaving stale handle", async () => {
  const h = makeHarness({ config: { delaysMs: [0], jitter: 0 } })
  h.controller.schedule = (fn) => { fn(); return 999 }
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  await flush()
  await flush()
  const st = h.controller.sessions.get("s1")
  if (st) assert.equal(st.timer, undefined, "no stale timer handle stored")
  assert.equal(h.calls.synthetic.length, 1, "resume still sent once")
})

test("resumed turn failing transiently releases its slot before the next resume", async () => {
  const h = makeHarness({ config: { maxAttempts: 3, delaysMs: [10, 20, 30], jitter: 0 } })
  // Episode 1: initial failure -> resume 1
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  h.fakeTimers.runOne()
  await flush()
  assert.equal(h.calls.synthetic.length, 1)
  assert.equal(h.controller.activeResumes, 1, "one slot held while resume 1 runs")
  // Resume 1 runs (started) then fails transiently -> context has failed assistant -> slot released.
  h.completeResumedTurn("syn-1", "error")
  h.controller.handleEvent(execEvent("session.execution.started", "s1"))
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  assert.equal(h.controller.activeResumes, 0, "slot must be released when the resumed turn fails, before next resume")

  h.fakeTimers.runOne()
  await flush()
  assert.equal(h.calls.synthetic.length, 2)
  assert.equal(h.controller.activeResumes, 1, "only one slot held for the new resumed turn")

  // Resume 2 fails transiently -> resume 3
  h.completeResumedTurn("syn-2", "error")
  h.controller.handleEvent(execEvent("session.execution.started", "s1"))
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  h.fakeTimers.runOne()
  await flush()
  assert.equal(h.calls.synthetic.length, 3)
  assert.equal(h.controller.activeResumes, 1, "still only one slot held (no double acquire)")

  // Resume 3 succeeds -> all slots released, no resume timers.
  h.completeResumedTurn("syn-3", "stop")
  h.controller.handleEvent(execEvent("session.execution.succeeded", "s1"))
  await flush()
  assert.equal(h.controller.activeResumes, 0)
  assert.equal(h.fakeTimers.pendingCount(), 0)
})

test("user turn queued ahead of our synthetic does not release or uncount our slot", async () => {
  const h = makeHarness({ config: { maxConcurrent: 1, delaysMs: [10], jitter: 0 } })
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  h.fakeTimers.runOne()
  await flush()
  assert.equal(h.calls.synthetic.length, 1)
  assert.equal(h.controller.activeResumes, 1)

  // User prompt slips in AFTER our synthetic was admitted into inbox, but OpenCode
  // promotes the user item first (or user item was already queued): user turn runs.
  // Our synthetic (syn-1) is NOT materialized in context yet.
  h.setMessages([
    { id: "u0", type: "user", time: { created: 10 } },
    assistantError("a1"),
    { id: "u-user", type: "user", time: { created: 20 } },
  ])
  h.controller.handleEvent(inboxEvent("s1", "user"))
  assert.equal(h.controller.activeResumes, 1, "slot still held after user inbox")

  h.controller.handleEvent(execEvent("session.execution.started", "s1"))
  await flush()
  assert.equal(h.controller.activeResumes, 1, "user turn started -> our slot still held")
  assert.equal(h.fakeTimers.pendingCount(), 0, "pending resume timer cancelled")

  // User turn finishes while our synthetic turn has still not run.
  h.setMessages([
    { id: "u0", type: "user", time: { created: 10 } },
    assistantError("a1"),
    { id: "u-user", type: "user", time: { created: 20 } },
    { id: "a-user", type: "assistant", finish: "stop", model: { providerID: "my-omni", id: "openai-api-pool" }, time: { created: 25, completed: 30 } },
    { id: "idle-u", type: "idle", outcome: "succeeded", time: { created: 31 } },
  ])
  h.controller.handleEvent(execEvent("session.execution.succeeded", "s1"))
  await flush()
  assert.equal(h.controller.activeResumes, 1, "user turn succeeded must NOT release our queued resume slot")
  assert.equal(h.controller.slots.has("s1"), true)

  // Our synthetic turn finally materializes and starts running (assistant has no finish yet).
  h.setMessages([
    { id: "u0", type: "user", time: { created: 10 } },
    assistantError("a1"),
    { id: "u-user", type: "user", time: { created: 20 } },
    { id: "a-user", type: "assistant", finish: "stop", model: { providerID: "my-omni", id: "openai-api-pool" }, time: { created: 25, completed: 30 } },
    { id: "syn-1", type: "synthetic", time: { created: 40 } },
    { id: "a-ours", type: "assistant", model: { providerID: "my-omni", id: "openai-api-pool" }, time: { created: 42 } },
  ])
  h.controller.handleEvent(execEvent("session.execution.started", "s1"))
  await flush()
  assert.equal(h.controller.activeResumes, 1, "our turn running -> slot held")
  // Materialization cancelled the 30s no-start check (only startCheckTimer used scheduleSlot here; check slot entry).
  assert.equal(h.controller.slots.get("s1").materialized, true)

  // Now our turn finishes -> slot released.
  h.setMessages([
    { id: "syn-1", type: "synthetic", time: { created: 40 } },
    { id: "a-ours", type: "assistant", finish: "stop", model: { providerID: "my-omni", id: "openai-api-pool" }, time: { created: 42, completed: 90 } },
    { id: "idle-ours", type: "idle", outcome: "succeeded", time: { created: 91 } },
  ])
  h.controller.handleEvent(execEvent("session.execution.succeeded", "s1"))
  await flush()
  assert.equal(h.controller.activeResumes, 0, "our turn finished -> slot finally released")
  assert.equal(h.controller.slots.size, 0)
})

test("slotTurnState locates our synthetic by id and ignores assistant messages before it", () => {
  const entry = { msgID: "syn-9" }
  const msgs = [
    { id: "a0", type: "assistant", finish: "stop", time: { created: 1 } },
    { id: "syn-9", type: "synthetic", time: { created: 2 } },
    { id: "idle1", type: "idle", time: { created: 3 } },
    { id: "a1", type: "assistant", model: { providerID: "my-omni", id: "openai-api-pool" }, time: { created: 4 } },
  ]
  assert.deepEqual(slotTurnState(msgs, entry), { materialized: true, finished: false })
  assert.deepEqual(slotTurnState(msgs.slice(0, 2), entry), { materialized: true, finished: false })
  assert.deepEqual(slotTurnState(msgs.slice(0, 1), entry), { materialized: false, finished: false }, "assistant before synthetic does not count")
  const finished = [...msgs.slice(0, 3), { id: "a2", type: "assistant", finish: "error", time: { created: 5 } }]
  assert.deepEqual(slotTurnState(finished, entry), { materialized: true, finished: true })
  assert.deepEqual(slotTurnState(msgs, {}), { materialized: false, finished: false })
})

test("scheduleResume with non-resumable context clears timers and budget but keeps an active slot held", async () => {
  const h = makeHarness({ config: { delaysMs: [10], jitter: 0 } })
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  h.fakeTimers.runOne()
  await flush()
  assert.equal(h.controller.activeResumes, 1)
  h.controller.budgets.get("s1").attempts = 2
  h.controller.sessions.get("s1").attempts = 2

  // Context shows a newer user message (episode taken over by user; turn may still run).
  h.setMessages([{ id: "u1", type: "user" }, assistantError("a1"), { id: "u2", type: "user" }], "s1")
  h.controller.scheduleResume("s1")
  await flush()
  assert.equal(h.controller.sessions.has("s1"), false, "scheduling state cleared")
  assert.equal(h.controller.budgets.has("s1"), false, "budget reset when context episode ended")
  assert.equal(h.controller.activeResumes, 1, "slot still held until context confirms our turn ended or watchdog")
  assert.equal(h.fakeTimers.pendingCount(), 0, "no resume timer armed")
})

test("pruneIdle TTL and 2000-entry sessions map cap evict only idle entries and never slots", async () => {
  const h = makeHarness({ config: { delaysMs: [10], jitter: 0 } })
  h.controller.acquireSlot("active-slot-session")
  assert.equal(h.controller.activeResumes, 1)
  // Seed 2050 idle timerless states younger than 30-min TTL so ONLY the 2000 cap can prune them.
  const now = Date.now()
  for (let i = 0; i < 2050; i++) {
    h.controller.sessions.set(`idle-${i}`, {
      attempts: 0, timer: undefined, generation: 0, anchorID: undefined,
      contextRetries: 0, deferrals: 0, touchedAt: now - 60_000 - i,
    })
  }
  h.controller.pruneIdle()
  assert.equal(h.controller.sessions.size, 2000, "2000-entry cap branch actually ran and trimmed to 2000")
  assert.equal(h.controller.slots.has("active-slot-session"), true)
  assert.equal(h.controller.activeResumes, 1, "slots never touched by idle pruning or cap")

  // TTL branch: an idle state older than 30 min is evicted.
  h.controller.sessions.set("old-idle", {
    attempts: 0, timer: undefined, generation: 0, anchorID: undefined,
    contextRetries: 0, deferrals: 0, touchedAt: Date.now() - 31 * 60 * 1000,
  })
  h.controller.pruneIdle()
  assert.equal(h.controller.sessions.has("old-idle"), false, "31-min idle entry evicted by TTL")
  assert.equal(h.controller.activeResumes, 1)
  h.controller.dispose()
  assert.equal(h.controller.activeResumes, 0)
})

test("fallbackCreatedAt timestamp fallback works in checkSlot when synthetic returns no id", async () => {
  const h = makeHarness({ config: { delaysMs: [10], jitter: 0 } })
  const origApi = h.controller.sessionApi
  h.controller.sessionApi = {
    context: (arg) => origApi.context(arg),
    synthetic: async (payload) => {
      await origApi.synthetic(payload)
      return { type: "synthetic" } // no id -> fallback path
    },
  }
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  h.fakeTimers.runOne()
  await flush()
  await flush()
  assert.equal(h.calls.synthetic.length, 1, "synthetic must actually have been sent")
  assert.equal(h.controller.slots.size, 1, "slot acquired and still held before completion appears")
  const entry = h.controller.slots.get("s1")
  assert.equal(entry.msgID, undefined, "fallback path: msgID is undefined")
  assert.equal(typeof entry.fallbackCreatedAt, "number")

  // Now our turn materializes and finishes in context -> trigger checkSlot via event.
  h.setMessages([
    { id: "u1", type: "user", time: { created: entry.fallbackCreatedAt - 100 } },
    assistantError("a1"),
    { id: "syn-fallback", type: "synthetic", text: DEFAULT_RESUME_INSTRUCTION, time: { created: Date.now() } },
    { id: "a-fb", type: "assistant", finish: "stop", model: { providerID: "my-omni", id: "openai-api-pool" }, time: { created: Date.now() + 1 } },
  ])
  h.controller.handleEvent(execEvent("session.execution.succeeded", "s1"))
  await flush()
  assert.equal(h.controller.slots.size, 0, "fallback-tracked slot released by checkSlot after finished assistant")
  assert.equal(h.controller.activeResumes, 0)
})

test("safeAsync logs resume-internal-error when an unexpected throw escapes internal steps", async () => {
  const h = makeHarness({ config: { delaysMs: [10], jitter: 0 } })
  h.controller.readContext = async () => { throw new Error("forced-unexpected-boom") }
  h.controller.handleEvent(failedEvent("s1"))
  await flush()
  await flush()
  const errLog = h.logs.find((l) => l.event === "resume-internal-error")
  assert.ok(errLog, "resume-internal-error logged via safeAsync")
  assert.equal(errLog.phase, "schedule")
  assert.ok(errLog.message.includes("forced-unexpected-boom"))
  assert.equal(h.calls.synthetic.length, 0)
})

test("pruneBudgets enforces 24h TTL and 5000-entry cap (oldest touchedAt evicted first)", async () => {
  const h = makeHarness({ config: { delaysMs: [10], jitter: 0 } })
  h.controller.writeBudgetAttempts("expired", 3)
  h.controller.budgets.get("expired").touchedAt = Date.now() - 25 * 60 * 60 * 1000
  h.controller.pruneBudgets()
  assert.equal(h.controller.budgets.has("expired"), false, "entry older than 24h evicted")

  const now = Date.now()
  for (let i = 0; i < 5010; i++) {
    h.controller.budgets.set(`b${i}`, { attempts: 2, touchedAt: now - (5010 - i) * 1000 })
  }
  h.controller.pruneBudgets()
  assert.equal(h.controller.budgets.size, 5000, "budget map capped at 5000")
  assert.equal(h.controller.budgets.has("b0"), false, "oldest entry evicted first")
  assert.equal(h.controller.budgets.has("b5009"), true, "newest entry retained")
})

test("orderedNonIdle uses -Infinity for missing timestamps consistently (mixed timestamps)", () => {
  // Missing timestamp -> -Infinity sorts BEFORE a real timestamp regardless of array order.
  const aNoTime = assistantError("a-no-time")
  const userAt100 = { id: "u100", type: "user", time: { created: 100 } }
  assert.equal(findResumeAnchor([aNoTime, userAt100], cfg()), undefined, "real timestamped user message is newer")
  assert.equal(findResumeAnchor([userAt100, aNoTime], cfg()), undefined, "independent of array order")

  // Both missing timestamps -> original index order preserved.
  const aOld = assistantError("a-old")
  const uAfter = { id: "u-after", type: "user" }
  assert.equal(findResumeAnchor([aOld, uAfter], cfg()), undefined)
})

test("setup emits config-warning on stderr when dropping overlapping invalid-request", async () => {
  const lines = []
  const origError = console.error
  console.error = (...args) => { lines.push(args.join(" ")) }
  let disposed
  try {
    disposed = await plugin.setup({
      options: { models: [ALIAS], autoResume: { models: [ALIAS], errorTypes: ["provider.invalid-request"] } },
      session: {
        hook() {},
        async context() { return [] },
        async synthetic() {},
      },
      event: {
        subscribe() {
          return (async function* () {
            yield new Promise(() => {})
          })()
        },
      },
    })
  } finally {
    console.error = origError
  }
  try {
    assert.ok(lines.some((l) => l.includes("config-warning") && l.includes("provider.invalid-request")), "config-warning emitted on stderr: " + JSON.stringify(lines))
  } finally {
    await disposed()
  }
})

test("slotTurnState timestamp fallback ignores an earlier unrelated synthetic inside the 2s window", () => {
  const entry = { fallbackCreatedAt: 10_000, instruction: DEFAULT_RESUME_INSTRUCTION }
  // Another synthetic arrived 1.5s earlier (inside the -2000ms tolerance window) and already finished.
  const otherFinished = [
    { id: "other-syn", type: "synthetic", text: "Background task report: all green", time: { created: 8_500 } },
    { id: "other-a", type: "assistant", finish: "stop", model: { providerID: "my-omni", id: "openai-api-pool" }, time: { created: 8_600 } },
  ]
  assert.deepEqual(slotTurnState(otherFinished, entry), { materialized: false, finished: false }, "unrelated synthetic text must not match our slot")
  // Our own synthetic (matching instruction text) then arrives -> now materialized.
  const withOurs = [...otherFinished, { id: "our-syn", type: "synthetic", text: DEFAULT_RESUME_INSTRUCTION, time: { created: 10_100 } }]
  assert.deepEqual(slotTurnState(withOurs, entry), { materialized: true, finished: false })
})
