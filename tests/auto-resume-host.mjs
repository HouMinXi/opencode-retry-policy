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
const SERVER_PASSWORD = ["local", "host", "resume", "test"].join("-")
const PROVIDER_ID = "my-omni"
const MODEL_ID = "openai-api-pool"
const ALIAS = `${PROVIDER_ID}/${MODEL_ID}`
const RESUME_TEXT = "Resume instruction from plugin for tests"
const TEMP_BASE = fs.existsSync("/tmp/opencode") ? "/tmp/opencode" : os.tmpdir()

const activeChildren = new Set()
const tempDirs = new Set()

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function killGroup(pid, signal) {
  try {
    process.kill(-pid, signal)
  } catch {
    try {
      process.kill(pid, signal)
    } catch {}
  }
}

function cleanupAll() {
  for (const child of activeChildren) killGroup(child.pid, "SIGKILL")
  activeChildren.clear()
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true })
  tempDirs.clear()
}
process.once("SIGINT", () => { cleanupAll(); process.exit(130) })
process.once("SIGTERM", () => { cleanupAll(); process.exit(143) })

function cleanEnv(home) {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    LANG: "C.UTF-8",
    TERM: "dumb",
    TZ: "UTC",
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_STATE_HOME: path.join(home, ".local", "state"),
    TMPDIR: home,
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

function sendSuccess(res, text) {
  const base = { id: "m", object: "chat.completion.chunk", created: 1, model: MODEL_ID }
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" })
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`)
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`)
  res.write("data: [DONE]\n\n")
  res.end()
}

function createMock(onChat) {
  const state = { chat: 0, times: [] }
  const server = http.createServer((req, res) => {
    let raw = ""
    req.on("data", (c) => { raw += c })
    req.on("end", () => {
      let body = {}
      try { body = JSON.parse(raw) } catch {}
      const sys = Array.isArray(body.messages)
        ? body.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n")
        : ""
      if (sys.includes("You name conversations")) return sendSuccess(res, "Title")
      if (!String(req.url).endsWith("/chat/completions")) {
        res.writeHead(404, { "content-type": "application/json" })
        res.end("{}")
        return
      }
      state.chat += 1
      state.times.push(Date.now())
      onChat({ index: state.chat, body, res, ok: (t) => sendSuccess(res, t), now: Date.now() })
    })
  })
  return { server, state }
}

async function requestJson(base, auth, p, body, method) {
  const m = method || (body ? "POST" : "GET")
  const res = await fetch(base + p, {
    method: m,
    headers: { authorization: auth, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json
  try { json = JSON.parse(text) } catch {}
  return { status: res.status, json, text }
}

async function runScenario({ name, modelID, extraModel, scenarioOpts, onChat, verify }) {
  const { server, state } = createMock(onChat)
  const tempHome = fs.mkdtempSync(path.join(TEMP_BASE, "retry-resume-host-"))
  tempDirs.add(tempHome)
  const logs = []
  let child
  const ac = new AbortController()
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", resolve)
    })
    const port = server.address().port
    const cfgDir = path.join(tempHome, ".config", "opencode")
    fs.mkdirSync(cfgDir, { recursive: true })
    const models = { [MODEL_ID]: { name: MODEL_ID, limit: { context: 100_000 } } }
    if (extraModel) models[extraModel] = { name: extraModel, limit: { context: 100_000 } }
    const config = {
      $schema: "https://opencode.ai/config.json",
      model: `${PROVIDER_ID}/${modelID}`,
      providers: {
        [PROVIDER_ID]: {
          name: "Local mock",
          env: ["MOCK_API_KEY"],
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: `http://127.0.0.1:${port}/v1` },
          models,
        },
      },
      plugins: [{ package: REPO_ROOT, options: scenarioOpts }],
    }
    fs.writeFileSync(path.join(cfgDir, "opencode.json"), JSON.stringify(config, null, 2))

    child = spawn(CLI_PATH, ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
      env: cleanEnv(tempHome), cwd: tempHome, detached: true, stdio: ["ignore", "pipe", "pipe"],
    })
    activeChildren.add(child)
    let spawnError
    child.on("error", (err) => {
      spawnError = err
      logs.push(`spawn error: ${err.message}`)
    })
    const append = (c) => logs.push(String(c))
    child.stdout.on("data", append)
    child.stderr.on("data", append)

    const deadline = Date.now() + 20_000
    while (!/server listening on http:\/\/127\.0\.0\.1:\d+/.test(logs.join(""))) {
      if (spawnError) throw new Error(`${name}: failed to spawn ${CLI_PATH}: ${spawnError.message}`)
      if (Date.now() > deadline) throw new Error(`${name}: server did not start: ${logs.join("").slice(-1500)}`)
      await delay(50)
    }
    const base = /server listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(logs.join(""))[1]
    const auth = `Basic ${Buffer.from(`opencode:${SERVER_PASSWORD}`).toString("base64")}`

    // Event subscription via SSE to observe terminal execution events.
    const events = []
    const sseTask = (async () => {
      try {
        const r = await fetch(base + "/api/event", { headers: { authorization: auth, accept: "text/event-stream" }, signal: ac.signal })
        const reader = r.body.getReader()
        const dec = new TextDecoder()
        let buf = ""
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          buf += dec.decode(value, { stream: true })
          let m
          while ((m = /\r?\n\r?\n/.exec(buf)) !== null) {
            const block = buf.slice(0, m.index)
            buf = buf.slice(m.index + m[0].length)
            for (const line of block.split(/\r?\n/)) {
              if (!line.startsWith("data:")) continue
              try { const e = JSON.parse(line.slice(5).trim()); if (e?.type) events.push(e) } catch {}
            }
          }
        }
      } catch {}
    })()

    const created = await requestJson(base, auth, "/api/session", { title: name })
    assert.equal(created.status, 200, `${name}: session create failed ${created.status}`)
    const sessionID = created.json?.data?.id
    assert.ok(sessionID, `${name}: no session id`)

    await verify({ base, auth, sessionID, state, events, delay })

    ac.abort()
    try { await sseTask } catch {}
  } finally {
    ac.abort()
    if (child) {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((resolve) => child.once("exit", resolve))
        killGroup(child.pid, "SIGTERM")
        await Promise.race([exited, delay(2_000)])
      }
      if (child.exitCode === null && child.signalCode === null) killGroup(child.pid, "SIGKILL")
      activeChildren.delete(child)
    }
    server.closeAllConnections?.()
    server.close()
    fs.rmSync(tempHome, { recursive: true, force: true })
  }
}

async function lastNonIdle(base, auth, sessionID) {
  const r = await requestJson(base, auth, `/api/session/${sessionID}/message?limit=100`)
  // REST endpoint returns newest first (measured on OpenCode 2.6.7).
  return (r.json?.data ?? []).find((m) => m.type !== "idle")
}

async function waitForEvent(events, predicate, timeoutMs, delay, label) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const found = events.find(predicate)
    if (found) return found
    await delay(100)
  }
  throw new Error(`Timed out waiting for event: ${label}`)
}

async function main() {
  const versionHome = fs.mkdtempSync(path.join(TEMP_BASE, "opencode-resume-version-"))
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

  const rawOnly = process.env.RESUME_HOST_ONLY || "0"
  const only = Number(rawOnly)
  if (!/^[0-5]$/.test(rawOnly) || ![0, 1, 2, 3, 4, 5].includes(only)) {
    throw new Error(`Invalid RESUME_HOST_ONLY=${rawOnly}; expected 0, 1, 2, 3, 4 or 5`)
  }
  if (only === 0 || only === 1) {
  console.log("case 1: transient outage past native retry budget is resumed by the plugin")
  // Native budget is 11 attempts (initial + 10 retries); 13 failures forces 2 into the
  // resumed turn, which then succeeds on request 14. If a duplicate resume fired,
  // chatRequests would exceed 14.
  const failFor = 13
  await runScenario({
    name: "transient-resume",
    modelID: MODEL_ID,
    scenarioOpts: {
      autoResume: { models: [ALIAS], maxAttempts: 3, delaysMs: [2_000, 4_000, 8_000], jitter: 0, instruction: RESUME_TEXT },
    },
    onChat: ({ index, res, ok }) => {
      if (index <= failFor) { res.destroy(); return }
      ok("RESUME_WORKED")
    },
    verify: async ({ base, auth, sessionID, state, events, delay }) => {
      await requestJson(base, auth, `/api/session/${sessionID}/prompt`, { text: "do the task" })
      await waitForEvent(
        events,
        (e) => e.type === "session.execution.succeeded" && e.data?.sessionID === sessionID,
        240_000,
        delay,
        "session.execution.succeeded after resume",
      )
      const failedEvents = events.filter((e) => e.type === "session.execution.failed" && e.data?.sessionID === sessionID)
      assert.equal(failedEvents.length, 1, `expected exactly one native-retry exhaustion, got ${failedEvents.length}`)

      const r = await requestJson(base, auth, `/api/session/${sessionID}/message?limit=100`)
      const data = r.json?.data ?? []
      const synthetics = data.filter((m) => m.type === "synthetic" || JSON.stringify(m).includes(RESUME_TEXT))
      assert.equal(synthetics.length, 1, `expected exactly one resume instruction message, got ${synthetics.length}`)
      assert.ok(JSON.stringify(synthetics[0]).includes(RESUME_TEXT), "resume message must carry the configured instruction")

      assert.ok(
        data.some((m) => m.type === "assistant" && JSON.stringify(m).includes("RESUME_WORKED")),
        `expected a successful reply after resume; chatRequests=${state.chat}`,
      )
      assert.equal(state.chat, failFor + 1, `expected exactly ${failFor + 1} chat requests (11 native + 3 resumed turn), got ${state.chat}`)

      // Timing proof: the synthetic message must be created after the configured delay
      // (2s base, minus network/scheduling tolerance) following the failure event.
      const ev0 = failedEvents[0]
      const failedAt = typeof ev0.created === "number" ? ev0.created : ev0.time?.created
      assert.equal(typeof failedAt, "number", "failed event must carry a numeric created timestamp")
      const syntheticTime = synthetics[0].time?.created
      assert.equal(typeof syntheticTime, "number", "synthetic message must carry time.created")
      const gapMs = syntheticTime - failedAt
      assert.ok(gapMs >= 1_500, `expected resume to wait >=1500ms after failure, waited ${gapMs}ms`)
      console.log(`  ok: chatRequests=${state.chat}, native failures=${failedEvents.length}, exactly 1 resume instruction, delay gap ${gapMs}ms`)
    },
  })
  }

  if (only === 0 || only === 2) {
  console.log("case 2: non-transient failure (HTTP 400) is not auto-resumed")
  await runScenario({
    name: "non-transient",
    modelID: MODEL_ID,
    scenarioOpts: { autoResume: { models: [ALIAS], maxAttempts: 2, delaysMs: [500], jitter: 0 } },
    onChat: ({ res }) => {
      res.writeHead(400, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { message: "bad request", type: "invalid_request_error" } }))
    },
    verify: async ({ base, auth, sessionID, state, events, delay }) => {
      await requestJson(base, auth, `/api/session/${sessionID}/prompt`, { text: "bad call" })
      await waitForEvent(events, (e) => e.type === "session.execution.failed" && e.data?.sessionID === sessionID, 15_000, delay, "400 failed event")
      await delay(3_000)
      assert.equal(state.chat, 1, `expected exactly one chat request, got ${state.chat}`)
      const r = await requestJson(base, auth, `/api/session/${sessionID}/message?limit=50`)
      const data = r.json?.data ?? []
      assert.ok(!data.some((m) => m.type === "synthetic"), "no synthetic message may exist")
      const last = await lastNonIdle(base, auth, sessionID)
      assert.equal(last?.type, "assistant")
      assert.equal(last?.finish, "error")
      assert.equal(last?.error?.type, "provider.invalid-request", "failure is still the classified 400 error")
    },
  })
  console.log("  ok: 400 failed, stayed failed, no synthetic message, no extra chat request")
  }

  if (only === 0 || only === 3) {
  console.log("case 3: unlisted model fails with transient transport error and is NOT resumed (allowlist is the filter)")
  await runScenario({
    name: "unlisted-model",
    modelID: "unlisted-model",
    extraModel: "unlisted-model",
    scenarioOpts: { autoResume: { models: [ALIAS], maxAttempts: 2, delaysMs: [500], jitter: 0 } },
    onChat: ({ res }) => { res.destroy() },
    verify: async ({ base, auth, sessionID, state, events, delay }) => {
      await requestJson(base, auth, `/api/session/${sessionID}/prompt`, { text: "go" })
      await waitForEvent(events, (e) => e.type === "session.execution.failed" && e.data?.sessionID === sessionID, 150_000, delay, "transport failed event for unlisted model")
      const failed = events.find((e) => e.type === "session.execution.failed" && e.data?.sessionID === sessionID)
      assert.equal(failed?.data?.error?.type, "provider.transport", "failure must be a default-eligible error type so only the model filter blocks it")
      await delay(3_000)
      const r = await requestJson(base, auth, `/api/session/${sessionID}/message?limit=50`)
      const data = r.json?.data ?? []
      assert.ok(!data.some((m) => m.type === "synthetic"), "no synthetic message may exist")
      const last = await lastNonIdle(base, auth, sessionID)
      assert.equal(last?.model?.id, "unlisted-model", "last failed turn is on the unlisted model")
      assert.equal(state.chat, 11, `expected native budget (11 chat requests) exhausted without resume, got ${state.chat}`)
      console.log(`  ok: error.type=${failed.data.error.type} on model ${last.model.id}, not resumed; chatRequests=${state.chat}`)
    },
  })
  }

  // NOTE: uses a configured error type (invalid-request via HTTP 400) purely so the test
  // runs in seconds instead of waiting 85s for native transport retries.
  // provider.transport is covered by host cases 1 and 3; provider.timeout by unit tests.
  if (only === 0 || only === 4) {
  console.log("case 4: a new user prompt while a resume is pending cancels the resume")
  await runScenario({
    name: "user-supersedes",
    modelID: MODEL_ID,
    scenarioOpts: { autoResume: { models: [ALIAS], maxAttempts: 2, delaysMs: [6_000], jitter: 0, errorTypes: ["provider.invalid-request"] } },
    onChat: ({ index, res, ok }) => {
      if (index === 1) {
        res.writeHead(400, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: { message: "first fails", type: "invalid_request_error" } }))
        return
      }
      ok("USER_TURN_OK")
    },
    verify: async ({ base, auth, sessionID, state, events, delay }) => {
      await requestJson(base, auth, `/api/session/${sessionID}/prompt`, { text: "first" })
      await waitForEvent(events, (e) => e.type === "session.execution.failed" && e.data?.sessionID === sessionID, 15_000, delay, "first failure")
      // Send the user prompt immediately, well inside the 6s resume window.
      await requestJson(base, auth, `/api/session/${sessionID}/prompt`, { text: "second" })
      await waitForEvent(
        events,
        (e) => e.type === "session.execution.succeeded" && e.data?.sessionID === sessionID,
        20_000,
        delay,
        "user prompt succeeded",
      )
      // Wait past the original 6s resume window.
      await delay(8_000)
      const r = await requestJson(base, auth, `/api/session/${sessionID}/message?limit=100`)
      const data = r.json?.data ?? []
      assert.ok(data.some((m) => m.type === "assistant" && JSON.stringify(m).includes("USER_TURN_OK")), "user turn must run")
      assert.ok(!data.some((m) => m.type === "synthetic"), "no synthetic message may exist")
      assert.equal(state.chat, 2, `expected exactly 2 chat requests (failed first + user second), got ${state.chat}`)
      console.log(`  ok: user turn ran, zero synthetic messages, chatRequests=${state.chat}`)
    },
  })
  }

  // NOTE: uses configured errorTypes with HTTP 400 (no native retry) purely so 3 full
  // resume rounds run in seconds on a real OpenCode session. maxConcurrent: 1 makes
  // any leaked slot block all subsequent resumes.
  if (only === 0 || only === 5) {
  console.log("case 5: slots are released after each completed turn so maxConcurrent=1 allows 3 sequential resumes")
  await runScenario({
    name: "sequential-resumes",
    modelID: MODEL_ID,
    scenarioOpts: {
      autoResume: {
        models: [ALIAS],
        maxAttempts: 3,
        delaysMs: [200, 300, 400],
        jitter: 0,
        maxConcurrent: 1,
        errorTypes: ["provider.invalid-request"],
        instruction: RESUME_TEXT,
      },
    },
    onChat: ({ index, ok, res }) => {
      if (index <= 3) {
        res.writeHead(400, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: { message: `turn ${index} fails`, type: "invalid_request_error" } }))
        return
      }
      ok("THIRD_RESUME_WORKED")
    },
    verify: async ({ base, auth, sessionID, state, events, delay }) => {
      await requestJson(base, auth, `/api/session/${sessionID}/prompt`, { text: "start chain" })
      await waitForEvent(
        events,
        (e) => e.type === "session.execution.succeeded" && e.data?.sessionID === sessionID,
        30_000,
        delay,
        "third resumed turn succeeded",
      )
      const failedCount = events.filter((e) => e.type === "session.execution.failed" && e.data?.sessionID === sessionID).length
      assert.equal(failedCount, 3, `expected exactly 3 failed executions (initial + 2 resumes), got ${failedCount}`)
      const r = await requestJson(base, auth, `/api/session/${sessionID}/message?limit=100`)
      const data = r.json?.data ?? []
      const synthetics = data.filter((m) => m.type === "synthetic")
      assert.equal(synthetics.length, 3, `expected exactly 3 synthetic resume messages, got ${synthetics.length}`)
      assert.ok(data.some((m) => m.type === "assistant" && JSON.stringify(m).includes("THIRD_RESUME_WORKED")))
      assert.equal(state.chat, 4, `expected exactly 4 chat requests, got ${state.chat}`)
      console.log(`  ok: 3 sequential resumes completed with maxConcurrent=1, chatRequests=${state.chat}, synthetics=3`)
    },
  })
  }
}

main().then(
  () => { cleanupAll(); console.log("ALL AUTO-RESUME HOST CASES PASSED"); process.exit(0) },
  (err) => { console.error(err); cleanupAll(); process.exit(1) },
)
