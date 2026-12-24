const ERROR_TYPE = "provider.invalid-request"

export function normalizeModelAliases(value) {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter((entry) => typeof entry === "string" && /^[^/\s]+\/\S+$/.test(entry)))]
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

export default {
  id: "opencode-retry-policy",
  async setup(ctx) {
    const modelAliases = normalizeModelAliases(ctx.options?.models)
    if (modelAliases.length === 0) return

    await ctx.session.hook("retry", (event) => {
      if (!shouldRetryNestedModelNotFound(event, modelAliases)) return
      const delay = retryDelayForAttempt(event.attempt)
      if (delay === undefined) return
      event.decision = { retry: true, delay }
    })
  },
}
