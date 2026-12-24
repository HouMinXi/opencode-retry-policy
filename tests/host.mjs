import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const CLI_PATH = process.env.OPENCODE_CLI_BIN || "/usr/share/opencode/opencode-cli"
const EXPECTED_VERSION = "2.6.7"
const SERVER_PASSWORD = ["local", "host", "test"].join("-")
const PROVIDER_ID = "my-omni"
const DEFAULT_MODEL_ID = "openai-api-pool"
const STARTUP_TIMEOUT_MS = 15_000
const WAIT_TIMEOUT_MS = 20_000
const HTTP_TIMEOUT_MS = 10_000
const TEMP_BASE = fs.existsSync("/tmp/opencode") ? "/tmp/opencode" : os.tmpdir()

const activeChildren = new Set()
const activeAbortControllers = new Set()
const tempDirs = new Set()

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function killProcessGroup(pid, signal) {
  if (!pid) return
  try {
    process.kill(-pid, signal)
  } catch {
    try {
      process.kill(pid, signal)
    } catch {
      // Already gone.
    }
  }
}

function cleanupAll() {
  for (const controller of activeAbortControllers) controller.abort()
  activeAbortControllers.clear()
  for (const child of activeChildren) killProcessGroup(child.pid, "SIGKILL")
  activeChildren.clear()
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true })
  tempDirs.clear()
}

process.once("SIGINT", () => {
  cleanupAll()
  process.exit(130)
})
process.once("SIGTERM", () => {
  cleanupAll()
  process.exit(143)
})

function cleanEnv(tempHome) {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    LANG: process.env.LANG ?? "C.UTF-8",
    TERM: process.env.TERM ?? "dumb",
    TZ: "UTC",
    HOME: tempHome,
    XDG_CONFIG_HOME: path.join(tempHome, ".config"),
    XDG_DATA_HOME: path.join(tempHome, ".local", "share"),
    XDG_CACHE_HOME: path.join(tempHome, ".cache"),
    XDG_STATE_HOME: path.join(tempHome, ".local", "state"),
    TMPDIR: tempHome,
    MOCK_API_KEY: "dummy",
    OPENCODE_SERVER_PASSWORD: SERVER_PASSWORD,
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_CONFIG_PROJECT_DISABLE: "1",
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
  }
}

function writeSseHeaders(res) {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  })
}

function writeSseData(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`)
}

function sendSuccess(res, text, modelID) {
  const base = { id: "mock-chat", object: "chat.completion.chunk", created: 1, model: modelID }
  writeSseHeaders(res)
  writeSseData(res, {
    ...base,
    choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
  })
  writeSseData(res, {
    ...base,
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
  })
  res.write("data: [DONE]\n\n")
  res.end()
}

function nestedErrorPayload(code, status) {
  return {
    error: {
      message: "Upstream request failed with HTTP 404",
      type: "invalid_request_error",
      code,
      status,
    },
  }
}

function sendNestedError(res, code, status) {
  writeSseHeaders(res)
  writeSseData(res, nestedErrorPayload(code, status))
  res.end()
}

function sendPartialThenError(res, code, status, partialText, modelID) {
  const base = { id: "mock-chat", object: "chat.completion.chunk", created: 1, model: modelID }
  writeSseHeaders(res)
  writeSseData(res, {
    ...base,
    choices: [{ index: 0, delta: { role: "assistant", content: partialText }, finish_reason: null }],
  })
  writeSseData(res, nestedErrorPayload(code, status))
  res.end()
}

function createMockServer(scenario, modelID) {
  const state = {
    requests: [],
    chatRequests: [],
    titleRequests: [],
    responses: [],
  }

  const server = http.createServer((req, res) => {
    let raw = ""
    req.on("data", (chunk) => {
      raw += chunk
    })
    req.on("end", () => {
      const receivedAt = Date.now()
      let body = {}
      try {
        body = JSON.parse(raw)
      } catch {
        body = {}
      }
      const systemText = Array.isArray(body.messages)
        ? body.messages
            .filter((message) => message.role === "system")
            .map((message) => message.content)
            .join("\n")
        : ""
      const isTitle = systemText.includes("You name conversations")
      const record = { receivedAt, method: req.method, url: req.url, headers: req.headers, body, isTitle }
      state.requests.push(record)

      if (req.headers.authorization !== "Bearer dummy") {
        res.writeHead(401, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: "missing or invalid mock key" }))
        return
      }

      if (req.method !== "POST" || !String(req.url).endsWith("/chat/completions")) {
        res.writeHead(404, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: "unexpected mock route" }))
        return
      }

      if (isTitle) {
        state.titleRequests.push(record)
        sendSuccess(res, "Mock Title", body.model ?? modelID)
        return
      }

      state.chatRequests.push(record)
      const index = state.chatRequests.length
      const action = scenario(index)
      if (action.kind === "success") {
        state.responses.push({ receivedAt, kind: "success", status: 200 })
        sendSuccess(res, action.text ?? "hi", body.model ?? modelID)
        return
      }
      if (action.kind === "partial-error") {
        state.responses.push({
          receivedAt,
          kind: "partial-error",
          status: 200,
          code: action.code,
          nestedStatus: action.status,
        })
        sendPartialThenError(res, action.code, action.status, action.partialText ?? "partial", body.model ?? modelID)
        return
      }
      state.responses.push({
        receivedAt,
        kind: "nested-error",
        status: 200,
        code: action.code,
        nestedStatus: action.status,
      })
      sendNestedError(res, action.code, action.status)
    })
  })

  return { server, state }
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolve(server.address().port))
  })
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server.listening) return resolve()
    server.close(() => resolve())
    server.closeAllConnections?.()
  })
}

function spawnServer(env, cwd) {
  const child = spawn(
    CLI_PATH,
    ["serve", "--hostname", "127.0.0.1", "--port", "0", "--print-logs", "--log-level", "info"],
    { env, cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] },
  )
  activeChildren.add(child)
  const logs = { text: "" }
  const appendLog = (chunk) => {
    logs.text = `${logs.text}${chunk}`.replace(/server password \S+/g, "server password <redacted>")
  }
  child.stdout.on("data", appendLog)
  child.stderr.on("data", appendLog)
  return { child, logs }
}

async function stopServer(child) {
  if (!child) return
  const pid = child.pid
  const exited = () => child.exitCode !== null || child.signalCode !== null
  if (!exited()) {
    killProcessGroup(pid, "SIGTERM")
    await Promise.race([once(child, "exit"), delay(2_000)])
  }
  if (!exited()) {
    killProcessGroup(pid, "SIGKILL")
    await Promise.race([once(child, "exit"), delay(500)])
  }
  activeChildren.delete(child)
}

async function waitUntil(predicate, timeoutMs, label, getError) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const error = getError?.()
    if (error) throw error
    if (predicate()) return
    await delay(25)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function requestJson(url, { method = "GET", headers = {}, body, timeoutMs = HTTP_TIMEOUT_MS } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, { method, headers, body, signal: controller.signal })
    const text = await response.text()
    let json
    try {
      json = text ? JSON.parse(text) : undefined
    } catch {
      json = undefined
    }
    return { status: response.status, text, json }
  } finally {
    clearTimeout(timer)
  }
}

function startEventStream(base, authorization, events, controller) {
  let streamError = null
  const task = (async () => {
    try {
      const response = await fetch(`${base}/api/event`, {
        headers: { authorization, accept: "text/event-stream" },
        signal: controller.signal,
      })
      if (!response.ok) throw new Error(`event stream HTTP ${response.status}`)
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ""
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let boundary
        while ((boundary = /\r?\n\r?\n/.exec(buffer)) !== null) {
          const block = buffer.slice(0, boundary.index)
          buffer = buffer.slice(boundary.index + boundary[0].length)
          for (const line of block.split(/\r?\n/)) {
            if (!line.startsWith("data:")) continue
            try {
              const event = JSON.parse(line.slice(5).trim())
              if (event && typeof event.type === "string") events.push(event)
            } catch {
              // Ignore malformed SSE data.
            }
          }
        }
      }
    } catch (error) {
      if (error?.name !== "AbortError") streamError = error
    }
  })()
  return { task, getError: () => streamError }
}

function retryEvents(events) {
  return events.filter((event) => event.type === "session.retry.scheduled")
}

function assistantMessages(messages) {
  return messages.filter((message) => message.type === "assistant")
}

function idleMessage(messages) {
  return messages.filter((message) => message.type === "idle").at(-1)
}

function messageText(message) {
  return (message.content ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("")
}

function assertCommon(state) {
  assert.ok(state.chatRequests.length > 0, "mock server received no chat requests")
  assert.ok(
    state.responses.every((response) => response.status === 200),
    "expected every mock chat response to use outer HTTP 200",
  )
  for (const record of state.requests) {
    assert.equal(record.url, "/v1/chat/completions", "unexpected request route")
    assert.equal(typeof record.body.model, "string", "mock request is missing model ID")
    assert.equal(record.headers.authorization, "Bearer dummy", "missing or unexpected mock credential header")
  }
}

async function runCase({ name, modelID = DEFAULT_MODEL_ID, switchTo, configuredModels, scenario, verify }) {
  const { server, state } = createMockServer(scenario, modelID)
  const tempHome = fs.mkdtempSync(path.join(TEMP_BASE, "opencode-retry-host-"))
  tempDirs.add(tempHome)
  let child
  let logsText = ""
  const eventAbort = new AbortController()
  activeAbortControllers.add(eventAbort)
  let eventTask = Promise.resolve()
  try {
    const mockPort = await listen(server)
    const configDir = path.join(tempHome, ".config", "opencode")
    fs.mkdirSync(configDir, { recursive: true })
    const modelIDs = switchTo && switchTo !== modelID ? [modelID, switchTo] : [modelID]
    const config = {
      $schema: "https://opencode.ai/config.json",
      model: `${PROVIDER_ID}/${modelID}`,
      providers: {
        [PROVIDER_ID]: {
          name: "Local mock",
          env: ["MOCK_API_KEY"],
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: `http://127.0.0.1:${mockPort}/v1` },
          models: Object.fromEntries(
            modelIDs.map((id) => [id, { name: id, limit: { context: 100_000 } }]),
          ),
        },
      },
      plugins: [{ package: REPO_ROOT, options: { models: configuredModels ?? [`${PROVIDER_ID}/${modelID}`] } }],
    }
    fs.writeFileSync(path.join(configDir, "opencode.json"), JSON.stringify(config, null, 2))

    const env = cleanEnv(tempHome)
    const spawned = spawnServer(env, tempHome)
    child = spawned.child
    const logs = spawned.logs
    await waitUntil(
      () =>
        /server listening on http:\/\/127\.0\.0\.1:\d+/.test(logs.text),
      STARTUP_TIMEOUT_MS,
      "opencode serve startup",
      () =>
        child.exitCode !== null || child.signalCode !== null
          ? new Error(`opencode serve exited during startup\n${logs.text.slice(-2000)}`)
          : undefined,
    )
    logsText = logs.text
    const base = /server listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(logs.text)[1]
    const authorization = `Basic ${Buffer.from(`opencode:${SERVER_PASSWORD}`).toString("base64")}`
    const headers = { authorization, "content-type": "application/json" }

    const events = []
    const eventStream = startEventStream(base, authorization, events, eventAbort)
    eventTask = eventStream.task
    await waitUntil(
      () => events.some((event) => event.type === "server.connected"),
      5_000,
      "event stream connection",
      eventStream.getError,
    )

    const created = await requestJson(`${base}/api/session`, {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "Host harness" }),
    })
    assert.equal(created.status, 200, `session.create failed: ${created.status} ${created.text}`)
    const sessionID = created.json?.data?.id
    assert.ok(typeof sessionID === "string" && sessionID.startsWith("ses"), "missing session ID")

    async function promptAndWait(text) {
      const before = events.length
      const prompted = await requestJson(`${base}/api/session/${sessionID}/prompt`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text }),
      })
      assert.equal(prompted.status, 200, `session.prompt failed: ${prompted.status} ${prompted.text}`)

      const waited = await requestJson(`${base}/api/experimental/session/${sessionID}/wait`, {
        method: "POST",
        headers,
        timeoutMs: WAIT_TIMEOUT_MS,
      })
      assert.equal(waited.status, 204, `session wait failed: ${waited.status} ${waited.text}`)

      await waitUntil(
        () =>
          events.slice(before).some(
            (event) =>
              event.type === "session.execution.succeeded" || event.type === "session.execution.failed",
          ),
        5_000,
        "terminal session execution event",
        eventStream.getError,
      )
      await delay(100)
    }

    await promptAndWait("say hi")
    const afterFirst = events.length

    if (switchTo) {
      const switched = await requestJson(`${base}/api/session/${sessionID}/model`, {
        method: "POST",
        headers,
        body: JSON.stringify({ model: { providerID: PROVIDER_ID, id: switchTo } }),
      })
      assert.equal(switched.status, 204, `session model switch failed: ${switched.status} ${switched.text}`)
      await promptAndWait("say hi after switch")
    }

    const messagesResponse = await requestJson(`${base}/api/session/${sessionID}/message?order=asc`, {
      headers,
    })
    assert.equal(
      messagesResponse.status,
      200,
      `session messages failed: ${messagesResponse.status} ${messagesResponse.text}`,
    )
    const messages = messagesResponse.json?.data
    assert.ok(Array.isArray(messages), "missing session messages")

    eventAbort.abort()
    await eventTask
    logsText = logs.text
    assert.ok(logsText.includes("loading plugin"), "project plugin was not loaded")
    assert.ok(logsText.includes(REPO_ROOT), "loaded plugin path did not match repo root")
    assertCommon(state)
    verify({ state, events, messages, afterFirst })

    const retries = retryEvents(events)
    const outcome = idleMessage(messages)?.outcome ?? "unknown"
    return {
      name,
      ok: true,
      detail: `chatRequests=${state.chatRequests.length} retries=${retries.map((e) => e.data?.attempt).join(",") || "none"} outcome=${outcome}`,
    }
  } catch (error) {
    return {
      name,
      ok: false,
      detail: `${error?.stack || String(error)}\n--- opencode logs tail ---\n${logsText.slice(-2000)}`,
    }
  } finally {
    eventAbort.abort()
    activeAbortControllers.delete(eventAbort)
    await eventTask.catch(() => {})
    await stopServer(child)
    await closeServer(server)
    fs.rmSync(tempHome, { recursive: true, force: true })
    tempDirs.delete(tempHome)
  }
}

async function main() {
  const versionHome = fs.mkdtempSync(path.join(TEMP_BASE, "opencode-retry-version-"))
  tempDirs.add(versionHome)
  let version
  try {
    version = execFileSync(CLI_PATH, ["--version"], {
      encoding: "utf8",
      timeout: 10_000,
      env: cleanEnv(versionHome),
    }).trim()
  } finally {
    fs.rmSync(versionHome, { recursive: true, force: true })
    tempDirs.delete(versionHome)
  }
  assert.match(version, new RegExp(`(?:^|\\s)v?${EXPECTED_VERSION.replaceAll(".", "\\.")}(?:\\s|$)`), `expected OpenCode ${EXPECTED_VERSION}, got ${version}`)
  console.log(`OpenCode CLI: ${version}`)
  console.log("Mode: session.prompt via localhost serve API")
  console.log(`Plugin: ${REPO_ROOT}`)

  const cases = [
    {
      name: "nested model_not_found 404 retries once then succeeds",
      scenario: (index) =>
        index === 1 ? { kind: "nested-error", code: "model_not_found", status: 404 } : { kind: "success" },
      verify({ state, events, messages }) {
        assert.equal(state.chatRequests.length, 2, "expected initial request plus one retry")
        assert.deepEqual(state.responses.map((r) => r.status), [200, 200])
        assert.equal(state.responses[0].kind, "nested-error")
        assert.equal(state.responses[0].code, "model_not_found")
        assert.equal(state.responses[0].nestedStatus, 404)

        const retries = retryEvents(events)
        assert.deepEqual(retries.map((event) => event.data?.attempt), [2], "expected one retry attempt")
        const retry = retries[0]
        assert.equal(retry.data.error.type, "provider.invalid-request")
        assert.equal(retry.data.error.status, 200)
        assert.ok(retry.data.error.response.body.includes('"code":"model_not_found"'))
        assert.ok(retry.data.error.response.body.includes('"status":404'))
        const retryDelay = retry.data.at - retry.created
        assert.ok(retryDelay >= 900 && retryDelay <= 1_300, `expected ~1000ms retry delay, got ${retryDelay}ms`)

        assert.ok(events.some((event) => event.type === "session.execution.succeeded"))
        assert.ok(!events.some((event) => event.type === "session.execution.failed"))
        const assistants = assistantMessages(messages)
        assert.equal(assistants.length, 1, "expected one assistant message")
        assert.equal(messageText(assistants[0]), "hi")
        assert.equal(assistants[0].finish, "stop")
        assert.equal(idleMessage(messages)?.outcome, "succeeded")
      },
    },
    {
      name: "empty alias list leaves retries disabled",
      configuredModels: [],
      scenario: (index) =>
        index === 1 ? { kind: "nested-error", code: "model_not_found", status: 404 } : { kind: "success" },
      verify({ state, events, messages }) {
        assert.equal(state.chatRequests.length, 1, "empty options must not retry")
        assert.equal(retryEvents(events).length, 0)
        assert.ok(events.some((event) => event.type === "session.execution.failed"))
        assert.equal(idleMessage(messages)?.outcome, "failed")
      },
    },
    {
      name: "configured Gemini-4 alias retries the same structured 404",
      modelID: "Gemini-4",
      configuredModels: ["my-omni/Gemini-4"],
      scenario: (index) =>
        index === 1 ? { kind: "nested-error", code: "model_not_found", status: 404 } : { kind: "success" },
      verify({ state, events, messages }) {
        assert.equal(state.chatRequests.length, 2, "expected Gemini-4 request and one retry")
        assert.ok(state.chatRequests.every((request) => request.body.model === "Gemini-4"))
        assert.deepEqual(retryEvents(events).map((event) => event.data?.attempt), [2])
        assert.ok(events.some((event) => event.type === "session.execution.succeeded"))
        assert.equal(messageText(assistantMessages(messages)[0]), "hi")
      },
    },
    {
      name: "switching from openai-api-pool to Gemini-4 retries nested 404",
      modelID: "openai-api-pool",
      switchTo: "Gemini-4",
      configuredModels: ["my-omni/openai-api-pool", "my-omni/Gemini-4"],
      scenario: (index) =>
        index === 2 ? { kind: "nested-error", code: "model_not_found", status: 404 } : { kind: "success" },
      verify({ state, events, messages, afterFirst }) {
        assert.equal(state.chatRequests.length, 3, "expected first success, switched request, and one retry")
        assert.deepEqual(
          state.chatRequests.map((request) => request.body.model),
          ["openai-api-pool", "Gemini-4", "Gemini-4"],
        )
        assert.deepEqual(retryEvents(events).map((event) => event.data?.attempt), [2])
        assert.ok(events.slice(afterFirst).some((event) => event.type === "session.execution.succeeded"))
        assert.ok(!events.slice(afterFirst).some((event) => event.type === "session.execution.failed"))
        assert.ok(
          messages.some((message) => message.type === "model-switched" && message.model?.id === "Gemini-4"),
          "expected model-switched message to Gemini-4",
        )
        const assistants = assistantMessages(messages)
        assert.equal(assistants.length, 2)
        assert.equal(messageText(assistants[0]), "hi")
        assert.equal(messageText(assistants[1]), "hi")
        assert.equal(assistants[1].finish, "stop")
        assert.equal(assistants[1].error, undefined)
        assert.equal(idleMessage(messages)?.outcome, "succeeded")
      },
    },
    {
      name: "switching to Gemini-4 retries when only Gemini-4 is configured",
      modelID: "openai-api-pool",
      switchTo: "Gemini-4",
      configuredModels: ["my-omni/Gemini-4"],
      scenario: (index) =>
        index === 2 ? { kind: "nested-error", code: "model_not_found", status: 404 } : { kind: "success" },
      verify({ state, events, messages, afterFirst }) {
        assert.deepEqual(
          state.chatRequests.map((request) => request.body.model),
          ["openai-api-pool", "Gemini-4", "Gemini-4"],
          "retry must follow the switched model, not the session-initial model",
        )
        assert.deepEqual(retryEvents(events).map((event) => event.data?.attempt), [2])
        assert.ok(events.slice(afterFirst).some((event) => event.type === "session.execution.succeeded"))
        assert.ok(!events.slice(afterFirst).some((event) => event.type === "session.execution.failed"))
        const assistants = assistantMessages(messages)
        assert.equal(assistants.length, 2)
        assert.equal(messageText(assistants[1]), "hi")
        assert.equal(assistants[1].finish, "stop")
        assert.equal(assistants[1].error, undefined)
        assert.equal(idleMessage(messages)?.outcome, "succeeded")
      },
    },
    {
      name: "unlisted Gemini-4 alias does not retry",
      modelID: "Gemini-4",
      configuredModels: ["my-omni/openai-api-pool"],
      scenario: (index) =>
        index === 1 ? { kind: "nested-error", code: "model_not_found", status: 404 } : { kind: "success" },
      verify({ state, events, messages }) {
        assert.equal(state.chatRequests.length, 1, "unlisted alias must not issue a retry request")
        assert.equal(retryEvents(events).length, 0)
        assert.ok(events.some((event) => event.type === "session.execution.failed"))
        assert.equal(idleMessage(messages)?.outcome, "failed")
      },
    },
    {
      name: "retries are bounded to two extra attempts",
      scenario: () => ({ kind: "nested-error", code: "model_not_found", status: 404 }),
      verify({ state, events, messages }) {
        assert.equal(state.chatRequests.length, 3, "expected initial request plus two retries")
        assert.deepEqual(state.responses.map((r) => r.status), [200, 200, 200])

        const retries = retryEvents(events)
        assert.deepEqual(retries.map((event) => event.data?.attempt), [2, 3], "expected attempts 2 and 3 only")
        const delays = retries.map((event) => event.data.at - event.created)
        assert.ok(delays[0] >= 900 && delays[0] <= 1_300, `expected ~1000ms first delay, got ${delays[0]}ms`)
        assert.ok(delays[1] >= 2_800 && delays[1] <= 3_500, `expected ~3000ms second delay, got ${delays[1]}ms`)

        assert.ok(events.some((event) => event.type === "session.execution.failed"))
        assert.ok(!events.some((event) => event.type === "session.execution.succeeded"))
        const assistants = assistantMessages(messages)
        assert.equal(assistants.length, 1, "expected one failed assistant message")
        assert.equal(assistants[0].finish, "error")
        assert.equal(assistants[0].error?.type, "provider.invalid-request")
        assert.equal(assistants[0].error?.status, 200)
        assert.ok(assistants[0].error?.response?.body.includes('"code":"model_not_found"'))
        assert.ok(assistants[0].error?.response?.body.includes('"status":404'))
        assert.equal(idleMessage(messages)?.outcome, "failed")
      },
    },
    {
      name: "wrong nested code does not retry",
      scenario: (index) =>
        index === 1 ? { kind: "nested-error", code: "invalid_parameter", status: 404 } : { kind: "success" },
      verify({ state, events, messages }) {
        assert.equal(state.chatRequests.length, 1, "expected no retry request")
        assert.deepEqual(state.responses.map((r) => r.status), [200])
        assert.equal(state.responses[0].code, "invalid_parameter")
        assert.equal(retryEvents(events).length, 0, "wrong nested code must not trigger retry")

        assert.ok(events.some((event) => event.type === "session.execution.failed"))
        const assistants = assistantMessages(messages)
        assert.equal(assistants.length, 1)
        assert.equal(assistants[0].finish, "error")
        assert.equal(assistants[0].error?.type, "provider.invalid-request")
        assert.equal(assistants[0].error?.status, 200)
        assert.ok(assistants[0].error?.response?.body.includes('"code":"invalid_parameter"'))
        assert.ok(assistants[0].error?.response?.body.includes('"status":404'))
        assert.equal(idleMessage(messages)?.outcome, "failed")
      },
    },
    {
      name: "partial SSE error retries safely and succeeds",
      scenario: (index) =>
        index === 1
          ? { kind: "partial-error", code: "model_not_found", status: 404, partialText: "partial" }
          : { kind: "success" },
      verify({ state, events, messages }) {
        assert.equal(state.chatRequests.length, 2, "expected initial request plus one retry")
        assert.deepEqual(state.responses.map((r) => r.status), [200, 200])
        assert.equal(state.responses[0].kind, "partial-error")
        assert.equal(state.responses[0].code, "model_not_found")
        assert.equal(state.responses[0].nestedStatus, 404)

        const retries = retryEvents(events)
        assert.deepEqual(retries.map((event) => event.data?.attempt), [2], "expected one retry attempt")
        const retryDelay = retries[0].data.at - retries[0].created
        assert.ok(retryDelay >= 900 && retryDelay <= 1_300, `expected ~1000ms retry delay, got ${retryDelay}ms`)

        assert.ok(events.some((event) => event.type === "session.execution.succeeded"))
        assert.ok(!events.some((event) => event.type === "session.execution.failed"))
        const textEnded = events
          .filter((event) => event.type === "session.text.ended")
          .map((event) => event.data?.text)
        assert.deepEqual(textEnded, ["partial", "hi"], "expected partial text then final text")

        const assistants = assistantMessages(messages)
        assert.equal(assistants.length, 2, "expected failed partial assistant message plus final reply")
        assert.equal(messageText(assistants[0]), "partial")
        assert.equal(assistants[0].finish, "error")
        assert.equal(assistants[0].error?.type, "provider.invalid-request")
        assert.ok(assistants[0].error?.response?.body.includes('"code":"model_not_found"'))
        assert.equal(messageText(assistants[1]), "hi")
        assert.equal(assistants[1].finish, "stop")
        assert.equal(assistants[1].error, undefined)
        assert.equal(idleMessage(messages)?.outcome, "succeeded")
      },
    },
  ]

  const results = []
  for (const testCase of cases) {
    const result = await runCase(testCase)
    results.push(result)
    if (result.ok) {
      console.log(`PASS ${result.name} (${result.detail})`)
    } else {
      console.log(`FAIL ${result.name}`)
      console.log(result.detail)
    }
  }

  const failed = results.filter((result) => !result.ok)
  console.log(`Summary: ${results.length - failed.length}/${results.length} passed`)
  if (failed.length > 0) process.exitCode = 1
}

try {
  await main()
} finally {
  cleanupAll()
}
