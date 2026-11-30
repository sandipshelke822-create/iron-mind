import Anthropic from "@anthropic-ai/sdk"
import OpenAI from "openai"
import { createClient } from "@/lib/supabase/server"

export type AIProvider = "anthropic" | "gemini" | "deepseek" | "openai" | "groq"

export interface AIClientResult {
  client: Anthropic | OpenAI
  provider: AIProvider
  model: string
}

export const PROVIDER_BASE_URLS: Record<Exclude<AIProvider, "anthropic" | "openai">, string> = {
  gemini: "https://generativelanguage.googleapis.com/v1beta/openai/",
  deepseek: "https://api.deepseek.com",
  groq: "https://api.groq.com/openai/v1",
}

export const PROVIDER_MODELS: Record<AIProvider, string> = {
  anthropic: "claude-3-5-sonnet-20241022",
  gemini: "gemini-2.5-flash",
  deepseek: "deepseek-chat",
  openai: "gpt-4o-mini",
  groq: "llama-3.3-70b-versatile",
}

export const PROVIDER_FALLBACK_MODELS: Record<AIProvider, string[]> = {
  gemini: ["gemini-2.5-flash", "gemini-2.0-flash", "gemini-1.5-flash"],
  openai: ["gpt-4o", "gpt-3.5-turbo"],
  anthropic: ["claude-3-5-haiku-20241022", "claude-3-haiku-20240307"],
  deepseek: ["deepseek-reasoner"],
  groq: ["llama-3.1-8b-instant", "mixtral-8x7b-32768"],
}

function isValidProvider(value: string): value is AIProvider {
  return ["anthropic", "gemini", "deepseek", "openai", "groq"].includes(value)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function extractStatusCode(error: unknown): number | null {
  if (!error || typeof error !== "object") return null
  const err = error as Record<string, unknown>

  const candidates: unknown[] = [
    err.status,
    err.statusCode,
    (err.response as Record<string, unknown> | undefined)?.status,
    (err.error as Record<string, unknown> | undefined)?.code,
    (err.error as Record<string, unknown> | undefined)?.status,
  ]

  for (const c of candidates) {
    if (typeof c === "number" && !isNaN(c)) return c
    if (typeof c === "string" && !isNaN(Number(c)) && c.trim() !== "") {
      return Number(c)
    }
  }

  return null
}

function isRetryableError(error: unknown): boolean {
  const status = extractStatusCode(error)
  if (
    status === 503 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 504 ||
    status === 529
  ) {
    return true
  }

  const err = error as Record<string, unknown>
  const message = String(err?.message || "").toLowerCase()
  const code = String(
    err?.code || (err?.error as Record<string, unknown> | undefined)?.code || ""
  ).toLowerCase()
  const statusStr = String(
    (err?.error as Record<string, unknown> | undefined)?.status || ""
  ).toLowerCase()

  const retryKeywords = [
    "503",
    "429",
    "unavailable",
    "overloaded",
    "rate limit",
    "rate_limit",
    "ratelimit",
    "resource_exhausted",
    "too many requests",
    "temporarily unavailable",
    "server error",
    "internal server error",
    "bad gateway",
    "gateway timeout",
  ]

  return retryKeywords.some(
    (kw) =>
      message.includes(kw) || code.includes(kw) || statusStr.includes(kw)
  )
}

function isAuthError(error: unknown): boolean {
  const status = extractStatusCode(error)
  if (status === 401 || status === 403) return true

  const err = error as Record<string, unknown>
  const message = String(err?.message || "").toLowerCase()
  const code = String(
    err?.code || (err?.error as Record<string, unknown> | undefined)?.code || ""
  ).toLowerCase()

  return (
    message.includes("invalid api key") ||
    message.includes("unauthorized") ||
    message.includes("authentication") ||
    message.includes("api key not valid") ||
    code.includes("invalid_api_key") ||
    code.includes("permission_denied")
  )
}

function formatCleanErrorMessage(provider: AIProvider, lastError: unknown): string {
  if (!lastError) {
    return `AI service (${provider}) is currently unavailable. Please try again.`
  }

  const status = extractStatusCode(lastError)
  const err = lastError as Record<string, unknown>
  const message = String(err?.message || "").toLowerCase()

  if (status === 401 || status === 403 || isAuthError(lastError)) {
    return `Invalid or unauthorized API key for ${provider}. Please verify your key in Settings.`
  }

  if (
    status === 429 ||
    message.includes("429") ||
    message.includes("rate limit") ||
    message.includes("quota") ||
    message.includes("resource_exhausted")
  ) {
    return `${provider.toUpperCase()} rate limit reached or quota exhausted. Please wait a moment or check your API account.`
  }

  if (
    status === 503 ||
    status === 502 ||
    status === 504 ||
    message.includes("503") ||
    message.includes("unavailable") ||
    message.includes("overloaded")
  ) {
    return `${provider.toUpperCase()} service is temporarily overloaded or unavailable (503). Please try again in a few moments.`
  }

  return `${provider.toUpperCase()} AI service failed to respond after multiple retries and model fallbacks. Please try again.`
}

export async function getAIClient(userId: string): Promise<AIClientResult> {
  const supabase = await createClient()

  const { data, error } = await supabase
    .from("user_settings")
    .select("ai_provider, api_key")
    .eq("user_id", userId)
    .maybeSingle()

  if (error) {
    throw new Error(`Failed to retrieve AI settings: ${error.message}`)
  }

  if (!data || !data.api_key || !data.ai_provider) {
    throw new Error(
      "No API key found. Please go to Settings and add your key."
    )
  }

  const rawProvider = String(data.ai_provider).toLowerCase()
  if (!isValidProvider(rawProvider)) {
    throw new Error(
      `Unsupported AI provider: "${data.ai_provider}". Supported providers: anthropic, gemini, deepseek, openai, groq.`
    )
  }

  const provider: AIProvider = rawProvider
  const apiKey: string = data.api_key
  const model = PROVIDER_MODELS[provider]

  if (provider === "anthropic") {
    return { client: new Anthropic({ apiKey }), provider, model }
  }

  // OpenAI-compatible providers (gemini, deepseek, openai)
  const baseURL =
    provider === "openai" ? undefined : PROVIDER_BASE_URLS[provider]

  return {
    client: new OpenAI({ apiKey, ...(baseURL ? { baseURL } : {}) }),
    provider,
    model,
  }
}

async function executeModelCall(
  client: Anthropic | OpenAI,
  provider: AIProvider,
  model: string,
  systemPrompt: string,
  userPrompt: string,
  maxTokens: number
): Promise<string> {
  if (provider === "anthropic") {
    const anthropic = client as Anthropic
    const response = await anthropic.messages.create({
      model,
      max_tokens: maxTokens,
      system: systemPrompt,
      messages: [{ role: "user", content: userPrompt }],
    })

    let text = ""
    for (const block of response.content) {
      if (block.type === "text") {
        text += block.text
      }
    }
    return text.trim()
  }

  // OpenAI-compatible path (gemini, deepseek, openai)
  const openai = client as OpenAI
  const response = await openai.chat.completions.create({
    model,
    max_tokens: maxTokens,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
  })

  return (response.choices[0]?.message?.content ?? "").trim()
}

/**
 * Calls the AI client with a 3-layer resilience strategy:
 * - Layer 1 (Retry): Automatically retry 503/429 errors up to 2 times with exponential backoff (1s, then 2s).
 * - Layer 2 (Fallback): If retries fail, switch to fallback models for the provider.
 * - Layer 3 (Error): If all fallbacks fail, throw a clean, user-friendly error message.
 */
export async function callAI(
  clientResult: AIClientResult,
  systemPrompt: string,
  userPrompt: string,
  maxTokens: number
): Promise<string> {
  const { client, provider, model } = clientResult

  const primaryModel = model || PROVIDER_MODELS[provider]
  const fallbacks = PROVIDER_FALLBACK_MODELS[provider] || []
  const candidateModels = [
    primaryModel,
    ...fallbacks.filter((m) => m !== primaryModel),
  ]

  const maxRetries = 2
  const retryDelaysMs = [1000, 2000] // 1s, then 2s exponential backoff

  let lastError: unknown = null

  // Layer 2: Iterate through candidate models (primary + fallbacks)
  for (let modelIndex = 0; modelIndex < candidateModels.length; modelIndex++) {
    const currentModel = candidateModels[modelIndex]
    const isFallback = modelIndex > 0

    if (isFallback) {
      console.warn(
        `[callAI] Layer 2: Switching to fallback model "${currentModel}" for provider "${provider}".`
      )
    }

    // Layer 1: Retry the same model up to 2 times for 503/429
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const text = await executeModelCall(
          client,
          provider,
          currentModel,
          systemPrompt,
          userPrompt,
          maxTokens
        )

        if (!text) {
          throw new Error(`Model "${currentModel}" returned an empty response.`)
        }

        if (isFallback) {
          console.info(
            `[callAI] Fallback model "${currentModel}" succeeded for provider "${provider}".`
          )
        }

        return text
      } catch (err: unknown) {
        lastError = err

        // Fast-fail if authentication is invalid
        if (isAuthError(err)) {
          throw new Error(
            `Invalid or unauthorized API key for ${provider}. Please verify your key in Settings.`
          )
        }

        const isRetryable = isRetryableError(err)

        if (isRetryable && attempt < maxRetries) {
          const delayMs = retryDelaysMs[attempt] || 2000
          console.warn(
            `[callAI] Layer 1: Call to model "${currentModel}" failed with retryable status (attempt ${
              attempt + 1
            }/${maxRetries + 1}). Retrying in ${delayMs}ms... Error:`,
            err instanceof Error ? err.message : String(err)
          )
          await sleep(delayMs)
          continue
        }

        // If not retryable or retries exhausted for this model, break inner loop to try next fallback model
        console.warn(
          `[callAI] Model "${currentModel}" failed on attempt ${
            attempt + 1
          }. Moving to fallback model if available. Error:`,
          err instanceof Error ? err.message : String(err)
        )
        break
      }
    }
  }

  // Layer 3: If all models and retries fail, throw clean user-friendly message
  const userFriendlyMessage = formatCleanErrorMessage(provider, lastError)
  console.error(
    `[callAI] Layer 3: All models and retries failed for provider "${provider}". Last error:`,
    lastError
  )
  throw new Error(userFriendlyMessage)
}
