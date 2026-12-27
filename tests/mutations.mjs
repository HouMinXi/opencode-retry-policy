import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync, spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

// Reproducible mutation checks: each entry injects one defect into a temporary copy of
// the plugin and asserts that the named test fails for the expected reason. Nothing in
// the repository is modified; temporary copies are removed on every exit path.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const BASE_TMP = fs.existsSync("/tmp/opencode") ? "/tmp/opencode" : os.tmpdir()

export const UNIT_MUTATIONS = [
  { name: "U1-drop-resume-true", from: "    resume: true,\n", to: "", expect: "exact payload contract" },
  { name: "U2-ignore-maxConcurrent", from: "    if (this.activeResumes >= this.config.maxConcurrent) {", to: "    if (false) {", expect: "maxConcurrent defers extra resumes" },
  { name: "U3-ignore-jitter", from: "    const factor = 1 - jitter + this.random() * 2 * jitter", to: "    const factor = 1", expect: "proportional jitter" },
  {
    name: "U4-no-pump-dispose",
    from: "        log({ event: \"event-stream-ended\", message: \"disabling auto-resume until plugin reload\" })\n        controller.dispose()",
    to: "        log({ event: \"event-stream-ended\", message: \"disabling auto-resume until plugin reload\" })",
    expect: "event stream dies unexpectedly",
  },
  { name: "U5-drop-on-anchor-mismatch", from: "    } else if (anchor !== state.anchorID) {", to: "    } else if (false) {", expect: "DIFFERENT failed assistant reschedules" },
  { name: "U6-flat-ladder", from: "    const index = Math.min(attempts, delays.length - 1)\n    return delays[index]", to: "    return delays[0]", expect: "escalating delay ladder" },
  { name: "U7-cancel-on-synthetic-inbox", from: '      if (itemType !== "synthetic") {\n        this.resetSession(sessionID)', to: '      if (true) {\n        this.resetSession(sessionID)', expect: "synthetic inbox events from our own resume do not cancel" },
  {
    name: "U8-no-context-retry-on-schedule",
    from: "        if (anchor === null) {\n          this.scheduleContextRetry(sessionID, state, generation)\n          return\n        }",
    to: "        if (anchor === null) {\n          this.resetSession(sessionID)\n          return\n        }",
    expect: "context retry gives up after bounded retries",
  },
  { name: "U9-drop-user-inbox-cancel", from: "      if (itemType !== \"synthetic\") {\n        this.resetSession(sessionID)\n        this.triggerSlotCheck(sessionID)", to: "      if (itemType !== \"synthetic\") {\n        void itemType\n        this.triggerSlotCheck(sessionID)", expect: "a user message cancels a pending resume and resets" },
  {
    name: "U10-keep-budget-on-started",
    from: "      this.cancelPending(sessionID)\n      return",
    to: "      return",
    expect: "execution started or interrupted cancels a pending resume",
  },
  { name: "U11-slot-never-finished", from: "  const finished = after.some(\n    (m) => m && m.type === \"assistant\" && typeof m.finish === \"string\" && m.finish.length > 0,\n  )", to: "  const finished = false", expect: "resumed turn failing transiently releases its slot" },
  { name: "U11b-blind-release-on-succeeded", from: "    if (\n      type === \"session.execution.succeeded\" ||\n      type === \"session.execution.interrupted\"\n    ) {\n      this.triggerSlotCheck(sessionID)", to: "    if (\n      type === \"session.execution.succeeded\" ||\n      type === \"session.execution.interrupted\"\n    ) {\n      this.releaseSlot(sessionID)\n      this.triggerSlotCheck(sessionID)", expect: "user turn queued ahead of our synthetic" },
  { name: "U11c-slot-released-without-finish", from: "        if (turn.finished) {\n          this.releaseSlot(sessionID)\n          return\n        }", to: "        if (turn.materialized || turn.finished) {\n          this.releaseSlot(sessionID)\n          return\n        }", expect: "user turn queued ahead of our synthetic" },
  { name: "U12-unbounded-context-retry", from: "    if (state.contextRetries >= MAX_CONTEXT_RETRIES) {", to: "    if (false) {", expect: "context retry gives up after bounded retries" },
  { name: "U13-budget-lost-on-prune", from: "  readBudgetAttempts(sessionID) {\n    this.pruneBudgets()\n    const entry = this.budgets.get(sessionID)", to: "  readBudgetAttempts(sessionID) {\n    this.pruneBudgets()\n    return 0\n    const entry = this.budgets.get(sessionID)", expect: "budget survives idle scheduling-state TTL pruning" },
  { name: "U14-acquire-not-idempotent", from: "  acquireSlot(sessionID) {\n    if (this.slots.has(sessionID)) return false", to: "  acquireSlot(sessionID) {", expect: "slot release is idempotent and dispose releases all slots" },
  { name: "U15-release-slot-on-user-inbox", from: "      if (itemType !== \"synthetic\") {\n        this.resetSession(sessionID)\n        this.triggerSlotCheck(sessionID)", to: "      if (itemType !== \"synthetic\") {\n        this.resetSession(sessionID)\n        this.releaseSlot(sessionID)\n        this.triggerSlotCheck(sessionID)", expect: "user message during an active resumed turn keeps the slot held" },
  { name: "U16-no-missing-start-retry", from: "    this.log({ event: \"resume-start-missing-retry\", sessionID, retry: retries + 1 })\n    this.releaseSlot(sessionID)\n    this.scheduleResume(sessionID)", to: "    this.log({ event: \"resume-start-missing-retry\", sessionID, retry: retries + 1 })\n    this.releaseSlot(sessionID)", expect: "missing start event after synthetic admission" },
  { name: "U17-no-defer-cap", from: "      if (state.deferrals >= MAX_DEFERRALS) {", to: "      if (false) {", expect: "deferral loop is bounded by MAX_DEFERRALS" },
  { name: "U18-context-recovery-extra-delay", from: "    if (state.anchorID === undefined) {", to: "    if (false) {", expect: "context read failure retries with the exact backoff ladder and then succeeds" },
  { name: "U19-no-sort", from: "  list.sort((a, b) => {\n    const ta = ts(a.message)", to: "  list.sort((a, b) => {\n    return a.index - b.index\n    const ta = ts(a.message)", expect: "findResumeAnchor sorts by time.created when present" },
  { name: "U20-ignore-overlap-removal", from: "  if (hasRetryHookAliases && errorTypes.includes(PERMANENT_REQUEST_ERROR_TYPE)) {", to: "  if (false) {", expect: "drops overlapping invalid-request from autoResume" },
  { name: "U21-release-without-deleting-slot-entry", from: "    this.slots.delete(sessionID)\n    this.activeResumes = Math.max(0, this.activeResumes - 1)", to: "    this.activeResumes = Math.max(0, this.activeResumes - 1)", expect: "slot release is idempotent and dispose releases all slots" },
  { name: "U22-disable-sessions-cap", from: "    if (this.sessions.size <= MAX_TRACKED_SESSIONS) return", to: "    if (true) return", expect: "2000-entry sessions map cap" },
  { name: "U23-checkslot-no-fallback", from: '        if (!entry.msgID && typeof entry.fallbackCreatedAt !== "number") return', to: "        if (!entry.msgID) return", expect: "fallbackCreatedAt timestamp fallback works in checkSlot" },
  { name: "U24-fallback-matches-any-text", from: "        (typeof entry.instruction !== \"string\" || m.text === entry.instruction || m.payload?.text === entry.instruction),", to: "        true,", expect: "ignores an earlier unrelated synthetic inside the 2s window" },
]

export const HOST_MUTATIONS = [
  { name: "H1-drop-model-allowlist", marker: "no synthetic message may exist", only: 3, pairs: [["  if (!alias || !config.models.includes(alias)) return undefined", "  if (!alias) return undefined"]] },
  {
    name: "H2-allow-any-error-type",
    marker: "expected exactly one chat request",
    only: 2,
    pairs: [['  return Boolean(error && typeof error === "object" && Array.isArray(errorTypes) && errorTypes.includes(error.type))', '  return Boolean(error && typeof error === "object")']],
  },
  { name: "H4-wrong-instruction-text", marker: "resume message must carry the configured instruction", only: 1, pairs: [["        text: this.config.instruction,", '        text: "wrong text",']] },
  { name: "H5-ignore-delaysMs", marker: "expected resume to wait", only: 1, pairs: [["    const base = this.rawDelayForAttempt(attempts)", "    const base = 0"]] },
  {
    name: "H6-leak-slot-on-completion",
    marker: "Timed out waiting for event: third resumed turn succeeded",
    only: 5,
    pairs: [["  const finished = after.some(\n    (m) => m && m.type === \"assistant\" && typeof m.finish === \"string\" && m.finish.length > 0,\n  )", "  const finished = false"]],
  },
  {
    name: "H3-blind-send-after-user",
    marker: "no synthetic message may exist",
    only: 4,
    blindSend: true,
  },
]

function applyPairs(source, pairs) {
  let out = source
  for (const [from, to] of pairs) {
    const count = out.split(from).length - 1
    if (count !== 1) throw new Error(`Anchor expected once, found ${count}: ${from.slice(0, 70)}`)
    out = out.replace(from, to)
  }
  return out
}

function makeBlindSend(source) {
  let out = source
  const hStart = out.indexOf("  handleEvent(message) {")
  const hEnd = out.indexOf("  scheduleRetryTimer(")
  if (hStart < 0 || hEnd < 0 || hEnd <= hStart) throw new Error("handleEvent markers missing")
  out = out.slice(0, hStart) + `  handleEvent(message) {
    if (this.closed) return
    if (message?.type === "session.execution.failed") this.scheduleResume(message.data.sessionID)
  }

` + out.slice(hEnd)
  const fStart = out.indexOf("  async fire(sessionID, generation) {")
  const fEnd = out.indexOf("  dispose() {")
  if (fStart < 0 || fEnd < 0 || fEnd <= fStart) throw new Error("fire markers missing")
  out = out.slice(0, fStart) + `  async fire(sessionID, generation) {
    if (this.closed) return
    await this.sessionApi.synthetic({ sessionID, text: this.config.instruction, description: "Auto-resume after temporary network error", resume: true })
  }

` + out.slice(fEnd)
  return out
}

export function preflightAnchors(list) {
  const src = fs.readFileSync(path.join(ROOT, "index.js"), "utf8")
  const bad = []
  for (const item of list) {
    if (item.blindSend) {
      try {
        makeBlindSend(src)
      } catch (e) {
        bad.push(`${item.name}: blindSend markers: ${e.message}`)
      }
      continue
    }
    const pairs = item.pairs || [[item.from, item.to]]
    for (const [from] of pairs) {
      const count = src.split(from).length - 1
      if (count !== 1) bad.push(`${item.name}: anchor count ${count} for ${from.slice(0, 50)}`)
    }
  }
  if (bad.length) throw new Error("Invalid mutation anchors:\n" + bad.join("\n"))
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function parseTapFailures(out) {
  const failing = []
  const lines = out.split("\n")
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*not ok \d+ - (.+)$/.exec(lines[i])
    if (!m) continue
    const title = m[1].trim()
    let detail = ""
    let codeLine = ""
    for (let j = i + 1; j < Math.min(i + 60, lines.length); j++) {
      if (/^\s*(?:not ok|ok) \d+ - /.test(lines[j])) break
      if (/^\s+error:\s*\|/.test(lines[j]) && j + 1 < lines.length) {
        const body = lines[j + 1].trim()
        if (body) detail = body.slice(0, 180)
      } else if (/^\s+error:\s*\S/.test(lines[j])) {
        detail = lines[j].replace(/^\s+error:\s*/, "").trim().slice(0, 180)
      }
      if (/^\s+code:\s*/.test(lines[j])) codeLine = lines[j].trim().slice(0, 60)
    }
    if (codeLine) detail = (detail ? detail + " " : "") + `[${codeLine}]`
    failing.push({ title, detail })
  }
  const failMatch = /^# fail (\d+)\r?$/m.exec(out)
  return { failing, failCount: failMatch ? Number(failMatch[1]) : failing.length }
}

export function runMutations(kind, { outPath, filterNames, includeBaseline = true } = {}) {
  preflightAnchors(kind === "unit" ? UNIT_MUTATIONS : kind === "host" ? HOST_MUTATIONS : [])
  const tmpRoot = fs.mkdtempSync(path.join(BASE_TMP, `retry-policy-mut-${kind}-`))
  const results = []
  try {
    if (kind === "unit") {
      const selected = UNIT_MUTATIONS.filter((x) => !filterNames || filterNames.includes(x.name))
      // Known-answer baseline: the unmodified source MUST pass all tests, and none
      // of the mutations' expected tests may appear as failing on the baseline.
      if (includeBaseline) {
        const baseDir = path.join(tmpRoot, "baseline")
        fs.mkdirSync(path.join(baseDir, "tests"), { recursive: true })
        fs.copyFileSync(path.join(ROOT, "tests/auto-resume.test.js"), path.join(baseDir, "tests/auto-resume.test.js"))
        fs.copyFileSync(path.join(ROOT, "tests/policy.test.js"), path.join(baseDir, "tests/policy.test.js"))
        fs.copyFileSync(path.join(ROOT, "package.json"), path.join(baseDir, "package.json"))
        fs.copyFileSync(path.join(ROOT, "index.js"), path.join(baseDir, "index.js"))
        let code = 0, out = ""
        try {
          out = execFileSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1", path.join(baseDir, "tests/auto-resume.test.js"), path.join(baseDir, "tests/policy.test.js")], { encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] })
        } catch (e) { code = e.status ?? 1; out = `${e.stdout || ""}${e.stderr || ""}` }
        const base = parseTapFailures(out)
        const falsePositives = selected.filter((m) => new RegExp(`^\\s*not ok \\d+ - .*${escapeRegExp(m.expect)}`, "m").test(out)).map((m) => m.name)
        results.push({
          name: "__baseline-unmodified__",
          isBaseline: true,
          exitCode: code,
          failCount: base.failCount,
          ok: code === 0 && base.failCount === 0 && falsePositives.length === 0,
          falsePositives,
        })
      }
      for (const m of selected) {
        const dir = path.join(tmpRoot, m.name)
        fs.mkdirSync(path.join(dir, "tests"), { recursive: true })
        fs.copyFileSync(path.join(ROOT, "tests/auto-resume.test.js"), path.join(dir, "tests/auto-resume.test.js"))
        fs.copyFileSync(path.join(ROOT, "tests/policy.test.js"), path.join(dir, "tests/policy.test.js"))
        fs.copyFileSync(path.join(ROOT, "package.json"), path.join(dir, "package.json"))
        fs.writeFileSync(path.join(dir, "index.js"), applyPairs(fs.readFileSync(path.join(ROOT, "index.js"), "utf8"), [[m.from, m.to]]))
        const t0 = Date.now()
        let code = 0
        let out = ""
        try {
          out = execFileSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1", path.join(dir, "tests/auto-resume.test.js"), path.join(dir, "tests/policy.test.js")], { encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] })
        } catch (e) {
          code = e.status ?? 1
          out = `${e.stdout || ""}${e.stderr || ""}`
        }
        const tap = parseTapFailures(out)
        const namedRe = new RegExp(`^\\s*not ok \\d+ - .*${escapeRegExp(m.expect)}`, "m")
        const caught = code !== 0 && tap.failCount > 0 && namedRe.test(out)
        results.push({
          name: m.name,
          mutation: { from: m.from, to: m.to },
          expectedTest: m.expect,
          exitCode: code,
          failCount: tap.failCount,
          failingTests: tap.failing.map((f) => f.title),
          failingDetails: tap.failing.map((f) => f.detail).filter(Boolean).slice(0, 4),
          caught,
          seconds: Math.round((Date.now() - t0) / 100) / 10,
        })
      }
    } else if (kind === "host") {
      for (const m of HOST_MUTATIONS.filter((x) => !filterNames || filterNames.includes(x.name))) {
        const dir = path.join(tmpRoot, m.name)
        fs.mkdirSync(dir, { recursive: true })
        fs.cpSync(ROOT, dir, { recursive: true })
        const src = fs.readFileSync(path.join(dir, "index.js"), "utf8")
        fs.writeFileSync(path.join(dir, "index.js"), m.blindSend ? makeBlindSend(src) : applyPairs(src, m.pairs))
        const t0 = Date.now()
        const r = spawnSync(process.execPath, [path.join(dir, "tests/auto-resume-host.mjs")], {
          env: { ...process.env, RESUME_HOST_ONLY: String(m.only) },
          encoding: "utf8",
          timeout: 300_000,
        })
        const out = `${r.stdout || ""}${r.stderr || ""}`
        results.push({
          name: m.name,
          mutation: m.blindSend ? "blind-send-after-user (replaces handleEvent and fire)" : m.pairs,
          only: m.only,
          exitCode: r.status,
          expectedMarker: m.marker,
          caught: r.status !== 0 && out.includes(m.marker),
          seconds: Math.round((Date.now() - t0) / 1000),
          failureExcerpt: out.split("\n").filter((l) => l.includes("AssertionError") || l.includes("Error: ") || l.includes("error:")).slice(0, 4),
        })
      }
    } else {
      throw new Error(`Unknown mutation kind: ${kind}`)
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
  if (outPath) fs.writeFileSync(outPath, JSON.stringify(results, null, 2))
  return results
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const kind = process.argv[2] === "host" ? "host" : "unit"
  const outIndex = process.argv.indexOf("--out")
  const outPath = outIndex >= 0 ? process.argv[outIndex + 1] : undefined
  const filterIndex = process.argv.indexOf("--filter")
  const filterNames = filterIndex >= 0 ? process.argv[filterIndex + 1].split(",").filter(Boolean) : undefined
  const results = runMutations(kind, { outPath, filterNames })
  for (const r of results) {
    if (r.isBaseline) console.log(`${r.ok ? "OK" : "BAD"} ${r.name} (exit=${r.exitCode}, failCount=${r.failCount})`)
    else console.log(`${r.caught ? "CAUGHT" : "MISSED"} ${r.name} (exit=${r.exitCode}, seconds=${r.seconds})`)
  }
  const baseline = results.find((r) => r.isBaseline)
  const mutations = results.filter((r) => !r.isBaseline)
  const missed = mutations.filter((r) => !r.caught)
  const baselineBad = baseline ? !baseline.ok : false
  console.log(`Summary: ${mutations.length - missed.length}/${mutations.length} mutations caught${baseline ? `, baseline ok=${baseline.ok}` : ""}`)
  process.exit(missed.length || baselineBad ? 1 : 0)
}
