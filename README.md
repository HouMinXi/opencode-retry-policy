# opencode-retry-policy

An OpenCode V2 plugin with two independent, opt-in features: bounded `session.hook("retry")` retries for a structured `model_not_found` response, and an automatic session resume after OpenCode's own retry budget is exhausted on transient network or timeout failures.

## What it matches

By default, the model allowlist is empty and the plugin does not register a retry hook. Configure exact OpenCode model aliases in the plugin's `options.models` array, for example `my-omni/openai-api-pool` or `my-omni/Gemini-4`. Model IDs containing slashes are supported after the first separator. Duplicate entries are removed, and malformed entries (not `provider/model` strings) are ignored. Only configured aliases are considered. Every matched alias must also satisfy all of these fields:

- Session error type: `provider.invalid-request`
- outer session error status is numeric `200`
- `error.response.body` is a single JSON envelope containing a nested error with `type: "invalid_request_error"`, `code: "model_not_found"`, and numeric `status: 404`
- the UTF-8 encoded response body is at most 16 KiB

This covers the observed OmniRoute response where the outer streaming request was HTTP 200 but its SSE error payload reported an upstream model-not-found 404. It does not retry a bare HTTP 404, ordinary invalid requests, authentication or quota failures, malformed bodies, or aliases not explicitly listed in `options.models`.

The plugin requests at most two extra attempts, after 1 second and 3 seconds. OpenCode's own hard retry ceiling remains in force. Unmatched failures keep OpenCode's original decision. In OpenCode 2.6.7, this covers the normal `session.prompt` runner; `session.generate` and auxiliary requests do not call this plugin hook.

## Upgrading from 0.1.0

Version 0.1.0 matched `my-omni/openai-api-pool` without configuration. Version 0.2.0 intentionally starts with an empty allowlist, so an existing string entry or an entry without `options.models` will load without enabling retries. Add the `options.models` array shown below when upgrading.

## Important behavior

The plugin only overrides the retry decision. OpenCode does not expose whether a failed stream already emitted assistant text or tool interactions in the retry event. In OpenCode 2.6.7's localhost host test, the runner retries the matching structured `model_not_found` error even after a partial text delta, retains the failed partial assistant under its own message ID, then writes the successful retry under a new message ID. The UI shows both messages; partial text can appear duplicated. Tool interactions follow a separate runner gate verified against OpenCode 2.6.7; this plugin does not independently inspect or test tool side effects. The plugin does not retry generic transport/stream interruptions. Use this only if recovering the transient 404 is worth retaining partial text in the session.

## Install

Add the package to the `plugins` array in `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-retry-policy",
      "options": {
        "models": ["my-omni/openai-api-pool", "my-omni/Gemini-4"]
      }
    }
  ]
}
```

Restart OpenCode to load a newly installed package. Only aliases listed in `options.models` are eligible; other providers and model IDs are untouched.

## Development

```sh
npm test
npm run test:host # requires OpenCode CLI 2.6.7; set OPENCODE_CLI_BIN to its path if needed
npm run check
```

The tests use synthetic retry-hook events and a localhost-only OpenCode mock-provider harness. They do not connect to an upstream gateway or use credentials.

## License

MIT. See [LICENSE](LICENSE).

## Automatic resume after OpenCode stops retrying (opt-in, `options.autoResume`)

Measured on OpenCode 2.6.7 (real `serve` against a localhost mock provider with a record-only plugin): `ECONNRESET` (`provider.transport`) is retried natively, including after partial output, for **10 retries (attempts 2-11)** over **roughly 85 seconds** of backoff (85,189 ms measured from the first mock request to `session.execution.failed` in the clean record-only run; backoff is jittered so runs vary), and then the session ends with `session.execution.failed`. After the final attempt the `session.hook("retry")` hook is **not** called again - a hook forcing `decision = { retry: true }` on every call was still invoked only for attempts 2-11. So no retry-hook plugin can extend that budget.

`autoResume` handles that window by listening to session lifecycle events instead of the retry hook. It is **disabled unless `autoResume.models` is a non-empty allowlist**. `options.models` and `options.autoResume.models` are independent: setting either one does not enable the other.

```json
{
  "package": "opencode-retry-policy",
  "options": {
    "autoResume": {
      "models": ["my-omni/yinhe-thinking", "my-omni/openai-api-pool"],
      "maxAttempts": 3,
      "delaysMs": [30000, 120000, 300000],
      "maxConcurrent": 2,
      "jitter": 0.2
    }
  }
}
```

### Options

| Option | Default | Meaning |
| --- | --- | --- |
| `models` | (required, empty disables) | Exact `provider/model` aliases to resume. |
| `errorTypes` | `["provider.transport", "provider.timeout"]` | Error types eligible for resume. Entries are trimmed; empty/whitespace entries and non-strings are ignored; empty array means the default list. If `options.models` (the 404 retry hook) contains at least one valid `provider/model` alias, `provider.invalid-request` is **removed** from `errorTypes` (logged as `config-warning`) so permanent 404s are not auto-resumed; if nothing remains, auto-resume never fires. **Do not add `provider.invalid-request` or other permanent 4xx types manually** when retrying is unwanted: `maxAttempts` resumes can multiply native retries of a permanent error (this manual-override warning is documented only; code emits `config-warning` solely when dropping `provider.invalid-request` because of the 404 hook overlap). |
| `maxAttempts` | `3` | Resume sends allowed per failure episode. Must be an integer 1-10; other values fall back to `3`. |
| `delaysMs` | `[30000, 120000, 300000]` | Base delays in ms for successive attempts. Non-numeric/non-finite entries are dropped; numbers are rounded and clamped to `0..900000`; if all entries are invalid, defaults are used. The last entry repeats when `maxAttempts` exceeds the list length. |
| `maxConcurrent` | `2` | Maximum concurrent resumed turns in flight per plugin instance (integer 1-20). Extra resumes are deferred (and retried later without consuming an attempt; gives up after 30 consecutive deferrals, resetting timers and that session's attempt budget) so one shared outage does not wake dozens of sessions simultaneously. |
| `jitter` | `0.2` | Proportional jitter (0 to 0.5): each delay is multiplied by a random factor in `[1 - jitter, 1 + jitter]` to spread out synchronized failures. Set `0` to disable. |
| `instruction` | *"The previous model response stopped because of a temporary network or timeout error. Continue from where you left off without repeating completed tool calls."* | Trimmed text of the synthetic resume message; empty or whitespace-only falls back to the default. |

### How it works

1. Subscribes to `session.execution.failed`, `session.execution.succeeded`, `session.execution.interrupted`, `session.execution.started` and `session.inbox.enqueued`.
2. On `session.execution.failed` with `error.type` in `errorTypes`, it reads `session.context` and requires the **last non-idle message** (ordered by `time.created` ascending: messages without a numeric `time.created` sort as `-Infinity` before timestamped ones, ties keep array order) to be an assistant message with `finish: "error"`, an error type in `errorTypes`, and a `provider/model` in `models`.
3. After the computed delay it **re-reads context** and requires the same anchor message id to still be the last failed message before calling `session.synthetic({ sessionID, text: instruction, description: "Auto-resume after temporary network error", resume: true })`.

### Cancellation, budget, and state rules (exact behavior)

| Event | Effect on pending resume | Effect on resume attempt counter |
| --- | --- | --- |
| `session.inbox.enqueued` with `item.type` **other than** `synthetic` (`user`, `compaction`, `move`) | Cancels | Resets to 0 |
| `session.execution.succeeded` | Cancels | Resets to 0 |
| `session.execution.interrupted` | Cancels | Resets to 0 |
| `session.execution.failed` with error type **not** in `errorTypes` | Cancels | Resets to 0 |
| `session.execution.started` | Cancels | **Keeps** (prevents an unbounded loop across repeated turns) |
| `session.inbox.enqueued` with `item.type === "synthetic"` (our resume, background job completions, subagent reports, automation runs) | No effect from this event | Keeps |
| Idle timer bookkeeping pruned after 30 min or >2,000 entries (budget kept in separate map) | No timer was running | **Keeps** (until 24h budget expiry or 5,000-entry cap eviction) |
| `resume-context-giveup` (initial context read fails and then 5 retries all fail) or `resume-defer-giveup` (after 30 deferrals) | Stops trying (all timers cleared) | Resets to 0 |
| Context read succeeded during scheduling or pre-send check, but last non-idle message is NOT a resumable failed assistant (e.g. user message or `finish: "stop"`) | Clears | Resets to 0 |

Consequently `maxAttempts` bounds resume sends **until a reset**, not "consecutive sends separated by non-failure turns": if a resumed turn itself fails with a transient error, the next resume consumes the next attempt and the next delay.

**Budget persistence and cleanup.** Attempt counts live in a separate budget map from timer/slot bookkeeping: idle timer bookkeeping entries (no pending timer in `sessions`) are pruned after 30 minutes OR when `sessions` exceeds **2,000** entries (oldest `touchedAt` first) without resetting that budget (concurrency slots live in a separate map and are never pruned here). Budget entries themselves expire after **24 hours** without activity and the map is capped at **5,000 sessions** (oldest entries evicted first; cleanup runs on budget reads and writes); either expiry or eviction resets that session's budget. Budgets are in memory only (cleared on server restart or plugin reload) and cleared by `dispose()`.

**Context read failures.** If `session.context` throws/rejects during scheduling or pre-send checking, it is retried up to **5 times** with delays `2s`, `5s`, `15s`, `30s`, `60s` without consuming a resume attempt; recovery after a context retry sends without an extra delay. If all 5 retries fail (`resume-context-giveup`), the controller stops trying for that episode, clears its timer/state and resets that session's attempt budget, leaving the session failed.

If the pre-send check finds a **different** failed assistant id than the scheduled anchor (for example a failure whose `started` event was missed), it updates the anchor and reschedules against it instead of dropping recovery.

### Fail-closed behavior

- **Event stream ends or errors unexpectedly**: all pending resume timers and concurrency slots are cancelled, the controller is disposed, and auto-resume stays off until the plugin is reloaded. Rationale: without lifecycle events, cancellations (new user messages, interrupts) cannot be observed, so sending on a blind timer is unsafe. A stderr log line records `event-stream-ended`.
- **Concurrency slot lifecycle**: slots are tracked per session in a dedicated slot table (`activeResumes === slots.size <= maxConcurrent`). A slot is acquired when a synthetic resume is sent. **All slot releases** (every `releaseSlot` call) happen through exactly these paths: (1) context confirms our resumed turn finished (`checkSlot`, `handleMissingStart` when materialized+finished, or `fire` right before the `maxConcurrent` check), (2) `session.synthetic` admission rejection, (3) the 30s missing-start check releasing the slot for a bounded retry or releasing without reschedule on give-up (see below), (4) the 15-minute watchdog, or (5) `dispose()`/plugin reload. Details:
  - We record the `id` returned by `session.synthetic` (fallback: admission timestamp when `id` is absent). On execution/inbox events (via `checkSlot`), inside `fire` right before the `maxConcurrent` check, and via a start-check timer, the controller reads `session.context` and checks `slotTurnState`: our synthetic message (matched by `id`) must have materialized in context AND an assistant message **after** it (ignoring `idle` entries) must carry a non-empty `finish` (`stop`, `error`, etc.). Real OpenCode writes `finish`/`completed` on the assistant message before publishing `session.execution.succeeded`/`failed` (verified).
  - Consequently a **user turn that ran before our queued synthetic turn finished does NOT release our slot** -- its assistant sits before (or our synthetic is not yet in context), so the slot stays held until our own turn completes (or the 15-min watchdog). User/compaction/move inbox items never release the slot early either.
  - **Missing-start check (30s)**: if after 30s our synthetic still has not materialized in context, we re-check context. Two outcomes when it still has NOT materialized and context STILL ends in an allowlisted, resumable failed assistant (`findResumeAnchor`):
    - Retries left (`noStartRetries < 2`): **release the slot** and re-schedule a resume (`resume-start-missing-retry`, budget `noStartRetries` incremented). Each retry consumes a resume attempt via `fire`, so `maxAttempts` bounds total sends.
    - Retries exhausted (`noStartRetries >= 2`): log `resume-start-missing-giveup`, **release the slot and do NOT reschedule** - the session is left failed until a later event. `noStartRetries` is stored in the budget map and reset when our synthetic materializes or on a budget reset.
    If context does NOT end in a resumable failure at that check (another turn is running or the user moved on), nothing is released or retried at that moment: the slot is kept until context later confirms completion, a later event, or the 15-minute watchdog (if OpenCode cancelled our queued synthetic before it ever materialized, no completion message for it can appear, so it stays held up to the 15-minute watchdog, temporarily reducing `maxConcurrent` capacity).

  - **15-minute watchdog and `dispose()`** also release a slot unconditionally as a backstop if context never confirms completion.

- **Plugin reload/dispose**: OpenCode 2.6.7 calls the function returned by plugin `setup` on scope teardown (`acquireRelease`); it cancels timers, releases slots and aborts the event subscription. Calling the disposer twice is safe.

### Observability

When auto-resume is configured, operational events are written to stderr as JSON one-liners prefixed with `[opencode-retry-policy] auto-resume ` (`resume-scheduled`, `resume-sent`, `resume-deferred-concurrency`, `resume-defer-giveup`, `resume-cap-reached`, `resume-context-error`, `resume-context-retry`, `resume-context-giveup`, `resume-anchor-updated`, `resume-failed`, `resume-slot-watchdog`, `resume-start-missing-retry`, `resume-start-missing-giveup`, `resume-internal-error`, `event-stream-ended`, `config-warning`). Fields vary by event and include `sessionID` (except `event-stream-ended`/`config-warning`) plus a subset of `attempt`/`attempts`/`delayMs`/`deferrals`/`retry`/`retries`/`phase`/`message` depending on the event (`message` on error/internal-error events is truncated to 120 chars); prompt text is never logged.

### Limits and risks of auto-resume

- **It resumes by starting a new turn.** The failed assistant stays in history and a synthetic instruction is appended. If the earlier attempt already ran tools (for example a shell command) before the connection dropped, the model may repeat them. Nothing in OpenCode's plugin API exposes "which tools already ran". Only allowlist models/sessions where repeating an in-flight action is acceptable, and prefer an instruction that tells the model not to repeat completed tool calls.
- **Esc on an already-failed session cannot cancel a pending resume.** Verified in the OpenCode 2.6.7 binary: interrupting a session that has no active run (`owner === undefined`) returns `false` and publishes **no** `session.execution.interrupted` event. Esc *during* a run (native retry backoff, or a running resumed turn) does publish it and does cancel. To cancel a resume that is waiting on its delay while the session is idle/failed, **send a new user message** (or compact); that emits an inbox event and cancels immediately.
- **Small residual race window.** OpenCode has no atomic "admit only if session is still in this exact failed state" API. A user prompt submitted in the few-millisecond window between the pre-send context read and `synthetic` admission can be enqueued alongside (after) the resume instruction. The user message is never overwritten; the extra turn is just a wasted model call.
- **Subagent (child) sessions are also covered** if their model alias is allowlisted. Resuming a failed subagent turn can produce an extra result notification to the parent session.
- **Thundering herd is reduced, not eliminated.** `jitter` spreads timer fires and `maxConcurrent` bounds how many resumed turns run at once per OpenCode process; multiple OpenCode processes (e.g. z66 and another host) have independent counters.
- **In-memory only.** Attempt counters, pending timers and active slots live in the plugin process and reset when the OpenCode server restarts or the plugin reloads. OpenCode's own restart recovery (`SessionRestart`) handles server restarts separately.
- **Overlapping with the 404 retry hook**: keep `provider.invalid-request` out of `autoResume.errorTypes` (enforced when `options.models` has at least one valid `provider/model` alias) so a permanent `model_not_found` is never resumed repeatedly.
- **Gateway combos that hide errors**: if a combo failover returns HTTP 200 with no error reaching OpenCode, `autoResume` never sees a failure. It only acts on failures OpenCode actually reports as `session.execution.failed`.

## Tests

Tests live in the repository and are **not** included in the published npm tarball (`package.json` `files` is `index.js`, `README.md`, `LICENSE`). Run them from a **git checkout**:

```sh
npm test                        # unit tests (policy + auto-resume controller, fake timers)
npm run test:host               # OpenCode 2.6.7 host tests for nested 404 retry
npm run test:host:auto-resume   # OpenCode 2.6.7 host tests for auto-resume
npm run test:mutations          # unit defect-injection checks (26 mutations must be caught)
npm run test:mutations:host     # OpenCode 2.6.7 host defect-injection checks (6 scenarios)
```

Set `OPENCODE_CLI_BIN` to the OpenCode 2.6.7 CLI path when it is not `/usr/share/opencode/opencode-cli` (both host scripts use that default and assert `opencode --version` matches 2.6.7 before running). Both host suites start isolated `serve` instances on `127.0.0.1` with a temporary `HOME` and a localhost mock provider; no external network or model credentials are used. `test:host:auto-resume` takes ~3-4 minutes because case 1 waits for OpenCode's real ~85-second native retry budget to run out and case 3 waits for it again on the unlisted model (asserting `chatRequests === 11`). Case 4 uses `errorTypes: ["provider.invalid-request"]` with a localhost HTTP 400 solely to test prompt-supersession in seconds; `provider.transport` is exercised by host cases 1 and 3 (`provider.timeout` is covered by unit tests), and case 2 covers non-transient `provider.invalid-request`. Set `RESUME_HOST_ONLY=1|2|3|4|5` to run a single case (other values fail immediately). Case 5 uses `errorTypes: ["provider.invalid-request"]` (HTTP 400, `maxConcurrent: 1`, `delaysMs` 200/300/400 ms) to verify on a real OpenCode session that three consecutive resumes run to completion with exactly 4 chat requests and 3 synthetic messages, proving each finished turn releases its slot so the next can proceed. `npm run test:mutations:host` runs a temporary copy of the repo with injected defects against the real OpenCode binary. With `--out <file>`: unit runs save JSON entries containing `mutation` (`from`/`to`), `expectedTest`, `exitCode`, `failCount`, TAP `not ok` `failingTests` titles and `failingDetails` assertion excerpts (plus the baseline entry `__baseline-unmodified__`); host runs save JSON entries containing `mutation` (`pairs` or blind-send description), `only`, `expectedMarker`, `exitCode`, `caught` and `failureExcerpt` error lines (host tests are plain scripts, not TAP, so they record `failureExcerpt` rather than `not ok` titles). Host mutations count as CAUGHT only when exit code is non-zero AND the scenario's `expectedMarker` appears in output. Unit mutations run both `policy.test.js` and `auto-resume.test.js` with `--test-reporter=tap` and count as CAUGHT only when the `expect`-named test itself appears in a TAP `not ok` line; a baseline run of unmodified source checks first that both files pass and no mutation expectation matches on the baseline. `--filter name1,name2` runs selected mutation names. Host case 4 tests cancellation as a whole (a user prompt produces both `session.inbox.enqueued` and `session.execution.started`, either of which cancels); unit tests cover each event's cancellation independently.

## Upgrading from 0.2.0

`autoResume` is off unless `options.autoResume.models` is set. Existing `options.models` behavior is unchanged. To use both features, pass both keys.
