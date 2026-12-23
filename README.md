# opencode-retry-policy

A small OpenCode V2 plugin that retries one narrowly identified transient model error through the native `session.retry` hook.

## What it matches

The default policy matches only all of these fields:

- OpenCode provider ID: `my-omni`
- Model ID: `openai-api-pool`
- Session error type: `provider.invalid-request`
- outer session error status is numeric `200`
- `error.response.body` is a single JSON envelope containing a nested error with `type: "invalid_request_error"`, `code: "model_not_found"`, and numeric `status: 404`
- the UTF-8 encoded response body is at most 16 KiB

This covers the observed OmniRoute response where the outer streaming request was HTTP 200 but its SSE error payload reported an upstream model-not-found 404. It does not retry a bare HTTP 404, ordinary invalid requests, authentication or quota failures, malformed bodies, or other models/providers.

The plugin requests at most two extra attempts, after 1 second and 3 seconds. OpenCode's own hard retry ceiling remains in force. Unmatched failures keep OpenCode's original decision. In OpenCode 2.6.7, this covers the normal `session.prompt` runner; `session.generate` and auxiliary requests do not call this plugin hook.

## Important behavior

The plugin only overrides the retry decision. OpenCode does not expose whether a failed stream already emitted assistant text or tool interactions in the retry event. In OpenCode 2.6.7's localhost host test, the runner retries the matching structured `model_not_found` error even after a partial text delta, retains the failed partial assistant under its own message ID, then writes the successful retry under a new message ID. The UI shows both messages; partial text can appear duplicated. Tool interactions follow a separate runner gate verified against OpenCode 2.6.7; this plugin does not independently inspect or test tool side effects. The plugin does not retry generic transport/stream interruptions. Use this only if recovering the transient 404 is worth retaining partial text in the session.

## Install

Add the package to the `plugins` array in `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-retry-policy"]
}
```

Restart OpenCode to load a newly installed package. The current policy is intentionally scoped to `my-omni/openai-api-pool`; other providers and model IDs are untouched.

## Development

```sh
npm test
npm run test:host # requires OpenCode CLI 2.6.7; set OPENCODE_CLI_BIN to its path if needed
npm run check
```

The tests use synthetic retry-hook events and a localhost-only OpenCode mock-provider harness. They do not connect to an upstream gateway or use credentials.

## License

MIT. See [LICENSE](LICENSE).
