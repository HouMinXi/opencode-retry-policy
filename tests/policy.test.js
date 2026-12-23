import test from "node:test"
import assert from "node:assert/strict"
import plugin, { retryDelayForAttempt, shouldRetryNestedModelNotFound } from "../index.js"

const make = (overrides = {}) => ({
  model: { providerID: "my-omni", id: "openai-api-pool" },
  error: {
    type: "provider.invalid-request",
    status: 200,
    message: "Upstream request failed with HTTP 404",
    response: {
      body: JSON.stringify({
        error: { type: "invalid_request_error", code: "model_not_found", status: 404 },
      }),
    },
  },
  ...overrides,
})

const makeWithBody = (body) =>
  make({
    error: {
      type: "provider.invalid-request",
      status: 200,
      message: "Upstream request failed with HTTP 404",
      response: { body },
    },
  })

test("matches the known nested 404 returned inside an HTTP 200 response", () => {
  assert.equal(shouldRetryNestedModelNotFound(make()), true)
  assert.equal(
    shouldRetryNestedModelNotFound(
      make({ error: { ...make().error, type: "provider.unknown" } }),
    ),
    false,
    "wrong OpenCode error classification",
  )
})

test("matches a full OpenCode v2.6.7 retry event body shape", () => {
  const event = {
    type: "retry",
    sessionID: "ses_123",
    model: { providerID: "my-omni", id: "openai-api-pool" },
    attempt: 2,
    error: {
      type: "provider.invalid-request",
      status: 200,
      message: "Upstream request failed with HTTP 404",
      response: {
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          error: {
            message: "The model `openai-api-pool` does not exist",
            type: "invalid_request_error",
            param: null,
            code: "model_not_found",
            status: 404,
          },
        }),
      },
    },
  }
  assert.equal(shouldRetryNestedModelNotFound(event), true)
})

test("requires the exact outer 200 and nested error signature", () => {
  const body = JSON.stringify({
    error: { type: "invalid_request_error", code: "model_not_found", status: 404 },
  })
  for (const status of [undefined, 0, 400, 404, 500, "200"]) {
    assert.equal(
      shouldRetryNestedModelNotFound(
        make({ error: { type: "provider.invalid-request", status, response: { body } } }),
      ),
      false,
      `outer status ${status}`,
    )
  }

  assert.equal(
    shouldRetryNestedModelNotFound(
      make({
        error: {
          type: "provider.invalid-request",
          status: 200,
          response: {
            body: JSON.stringify({ error: { type: "server_error", code: "model_not_found", status: 404 } }),
          },
        },
      }),
    ),
    false,
    "wrong nested error type",
  )
})

test("does not retry unrelated invalid requests", () => {
  for (const code of ["invalid_parameter", "context_length_exceeded", "content_filter", "insufficient_quota"]) {
    const error = make().error
    error.response.body = JSON.stringify({ error: { type: "invalid_request_error", code, status: 404 } })
    assert.equal(shouldRetryNestedModelNotFound(make({ error })), false, code)
  }
})

test("matches only the configured provider and combo model", () => {
  assert.equal(shouldRetryNestedModelNotFound(make({ model: { providerID: "openai", id: "openai-api-pool" } })), false)
  assert.equal(shouldRetryNestedModelNotFound(make({ model: { providerID: "my-omni", id: "gpt-6.3-astra" } })), false)
})

test("does not match bodyless, malformed, or unstructured error bodies", () => {
  for (const body of [undefined, "not-json", "{}", JSON.stringify({ error: { code: "model_not_found" } })]) {
    assert.equal(shouldRetryNestedModelNotFound(make({ error: { type: "provider.invalid-request", status: 200, response: { body } } })), false)
  }
})

test("rejects raw SSE text because the retry event body must be a JSON error envelope", () => {
  const payload = JSON.stringify({
    error: { type: "invalid_request_error", code: "model_not_found", status: 404 },
  })
  for (const body of [
    `data: ${payload}\n\n`,
    `event: error\r\ndata: ${payload}\r\n\r\n`,
    `data: ${payload}\ndata: [DONE]\n\n`,
    `data:   ${payload}\n`,
    `event: error\ndata: not-json\ndata: ${payload}\n\n`,
    `: keep-alive\n\ndata: ${payload}\n\n`,
  ]) {
    assert.equal(shouldRetryNestedModelNotFound(makeWithBody(body)), false, body)
  }
})

test("does not match SSE lines without the structured 404 signature", () => {
  const bodies = [
    "data: [DONE]\n\n",
    "data: not-json\n\n",
    `data: ${JSON.stringify({ error: { code: "model_not_found", status: 400 } })}\n\n`,
    `data: ${JSON.stringify({ error: { code: "invalid_parameter", status: 404 } })}\n\n`,
    `data: ${JSON.stringify({ error: [{ code: "model_not_found", status: 404 }] })}\n\n`,
  ]
  for (const body of bodies) {
    assert.equal(shouldRetryNestedModelNotFound(makeWithBody(body)), false, body)
  }
})

test("requires a nested numeric 404 and invalid_request_error type", () => {
  const invalid = (error) => makeWithBody(JSON.stringify({ error }))
  for (const error of [
    { type: "invalid_request_error", code: "model_not_found", status: "404" },
    { type: "invalid_request_error", code: "model_not_found", status: [404] },
    { type: "server_error", code: "model_not_found", status: 404 },
    { code: "model_not_found", status: 404 },
    { type: "invalid_request_error", message: "model_not_found", status: 404 },
  ]) {
    assert.equal(shouldRetryNestedModelNotFound(invalid(error)), false, JSON.stringify(error))
  }
})

test("rejects malformed and non-string error bodies", () => {
  const bodies = [
    null,
    42,
    true,
    [],
    {},
    { error: { code: "model_not_found", status: 404 } },
    "",
    "   ",
    "null",
    "[]",
    '"model_not_found"',
    "123",
    "{",
    JSON.stringify({ error: null, code: 404 }),
    JSON.stringify({ type: "invalid_request_error", code: "model_not_found", status: 404 }),
    JSON.stringify({ error: { type: "invalid_request_error", status: 404 }, code: "model_not_found" }),
  ]
  for (const body of bodies) {
    assert.equal(shouldRetryNestedModelNotFound(makeWithBody(body)), false, String(body))
  }
})

test("enforces the 16 KiB body size limit", () => {
  const valid = JSON.stringify({ error: { type: "invalid_request_error", code: "model_not_found", status: 404 } })
  const exact = valid + " ".repeat(16_384 - Buffer.byteLength(valid, "utf8"))
  assert.equal(Buffer.byteLength(exact, "utf8"), 16_384)
  assert.equal(shouldRetryNestedModelNotFound(makeWithBody(exact)), true)

  const tooLarge = valid + " ".repeat(16_385 - Buffer.byteLength(valid, "utf8"))
  assert.equal(Buffer.byteLength(tooLarge, "utf8"), 16_385)
  assert.equal(shouldRetryNestedModelNotFound(makeWithBody(tooLarge)), false)

  const multibyteOversized = `${valid}${"界".repeat(6_000)}`
  assert.ok(Buffer.byteLength(multibyteOversized, "utf8") > 16_384)
  assert.equal(shouldRetryNestedModelNotFound(makeWithBody(multibyteOversized)), false)

  const huge = "x".repeat(1_000_000)
  assert.equal(shouldRetryNestedModelNotFound(makeWithBody(huge)), false)
})

test("rejects missing or malformed event fields", () => {
  for (const event of [
    undefined,
    null,
    {},
    { model: null, error: null },
    { model: { providerID: "my-omni" }, error: make().error },
    { model: { providerID: "my-omni", id: "openai-api-pool" }, error: null },
    { model: { providerID: "my-omni", id: "openai-api-pool" }, error: { type: "provider.invalid-request" } },
    {
      model: { providerID: "my-omni", id: "openai-api-pool" },
      error: { type: "provider.invalid-request", response: null },
    },
  ]) {
    assert.equal(shouldRetryNestedModelNotFound(event), false)
  }
})

test("retryDelayForAttempt enforces the attempt boundary", () => {
  assert.equal(retryDelayForAttempt(2), 1_000)
  assert.equal(retryDelayForAttempt(3), 3_000)
  assert.equal(retryDelayForAttempt(4), undefined)
  assert.equal(retryDelayForAttempt(5), undefined)
  assert.equal(retryDelayForAttempt(1), undefined)
  assert.equal(retryDelayForAttempt(0), undefined)
  assert.equal(retryDelayForAttempt(-1), undefined)
  for (const attempt of [undefined, null, "2", 2.5, NaN, Infinity, -Infinity, {}]) {
    assert.equal(retryDelayForAttempt(attempt), undefined, String(attempt))
  }
})

test("setup hook sets bounded retry decisions only on matches", async () => {
  let handler
  let hookName
  let options
  const ctx = {
    session: {
      async hook(name, fn, opts) {
        hookName = name
        handler = fn
        options = opts
      },
    },
  }
  await plugin.setup(ctx)
  assert.equal(hookName, "retry")
  assert.deepEqual(options, { providerID: "my-omni" })

  const matched = { ...make(), attempt: 2 }
  handler(matched)
  assert.deepEqual(matched.decision, { retry: true, delay: 1_000 })

  const second = { ...make(), attempt: 3 }
  handler(second)
  assert.deepEqual(second.decision, { retry: true, delay: 3_000 })

  const existing = { retry: false, delay: 99 }
  const exhausted = { ...make(), attempt: 4, decision: existing }
  handler(exhausted)
  assert.equal(exhausted.decision, existing)
  assert.deepEqual(exhausted.decision, { retry: false, delay: 99 })

  const nonMatchEvent = {
    ...make({ model: { providerID: "openai", id: "openai-api-pool" } }),
    attempt: 2,
    decision: existing,
  }
  handler(nonMatchEvent)
  assert.equal(nonMatchEvent.decision, existing)

  const noDecision = { ...makeWithBody("not-json"), attempt: 2 }
  handler(noDecision)
  assert.equal("decision" in noDecision, false)
})
