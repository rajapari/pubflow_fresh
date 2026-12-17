import { adapterMode } from '@pubflow/types'
// Slim text-only Anthropic client for interactive API endpoints (reviewer
// ranking, decision-letter drafts). Mirrors apps/worker/src/lib/ai.ts minus
// vision; both are dependency-free fetch wrappers.
const API_URL = process.env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com/v1/messages'
const MODEL   = process.env.ANTHROPIC_MODEL    ?? 'claude-sonnet-5'
const VERSION = process.env.ANTHROPIC_VERSION  ?? '2023-06-01'
const TIMEOUT = Number(process.env.ANTHROPIC_TIMEOUT_MS ?? 60_000)

// Two separate console.anthropic.com API keys ("pubflow-dev-worker" /
// "pubflow-prod-worker") so dev usage/spend never shares a budget or rate
// limit with production. Selected by NODE_ENV, read fresh on every call
// (not cached at module load) so tests can flip it at runtime.
function resolveApiKey(): string | undefined {
  return process.env.NODE_ENV === 'production'
    ? process.env.ANTHROPIC_API_KEY_PROD
    : process.env.ANTHROPIC_API_KEY_DEV
}

/** live: a key and nothing forcing another mode; mock: fixed results
 *  (ADAPTER_AI=mock or ADAPTER_DEFAULT=mock), nothing sent; off: none. */
export function aiMode(): 'live' | 'mock' | 'off' {
  const mode = adapterMode('ai', { configured: true })
  if (mode === 'mock') return 'mock'
  if (mode === 'off') return 'off'
  return resolveApiKey() ? 'live' : 'off'
}

export function aiEnabled(): boolean {
  return aiMode() !== 'off'
}

export function aiMocked(): boolean {
  return aiMode() === 'mock'
}

/** Put into every mock result, so nobody mistakes it for the AI's reading. */
export const AI_MOCK_NOTE = 'Mock result: no AI was called (the AI service is set to mock).'

export async function aiText(
  prompt: string,
  /** mock: the answer when AI is mocked; null keeps the caller's own fallback. */
  opts: { system?: string; maxTokens?: number; mock: string | null },
): Promise<string> {
  if (aiMocked()) {
    if (opts.mock === null) throw new Error('AI is mocked: no mock answer for this call')
    return opts.mock
  }
  const apiKey = aiMode() === 'live' ? resolveApiKey() : undefined
  if (!apiKey) throw new Error('AI unavailable: set ANTHROPIC_API_KEY_DEV (or ANTHROPIC_API_KEY_PROD when NODE_ENV=production)')

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT)
  try {
    const res = await fetch(API_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': VERSION,
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: opts.maxTokens ?? 2048,
        // No sampling params (rejected with 400 on claude-sonnet-5+); thinking
        // disabled so small max_tokens budgets aren't spent on reasoning.
        thinking: { type: 'disabled' },
        ...(opts.system ? { system: opts.system } : {}),
        messages: [{ role: 'user', content: prompt }],
      }),
      signal: controller.signal,
    })
    const json = await res.json() as {
      content?: Array<{ type: string; text?: string }>
      error?: { message: string }
    }
    if (!res.ok || json.error) throw new Error(`AI request failed: ${json.error?.message ?? res.status}`)
    return (json.content ?? [])
      .filter((b) => b.type === 'text' && b.text)
      .map((b) => b.text as string)
      .join('')
      .trim()
  } finally {
    clearTimeout(timer)
  }
}
