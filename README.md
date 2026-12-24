# opencode-retry-policy

A small OpenCode V2 plugin that retries narrowly identified transient model errors through the native `session.hook("retry")` hook.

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
