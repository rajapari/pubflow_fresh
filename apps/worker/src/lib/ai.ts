import { adapterMode } from '@pubflow/types'
// ── Shared AI client ─────────────────────────────────────
// Thin, dependency-free wrapper over the Anthropic Messages API (called with
// the global fetch). Every LLM-powered bot (intake classifier, AI copyeditor,
// alt-text, reviewer matcher, marketing, …) uses this so there is one place to
// configure model, auth, timeouts and error handling.
//
// Bots MUST call `aiEnabled()` first and degrade gracefully when it returns
// false, so the pipeline keeps working in environments without an API key.
//
// Mock (ADAPTER_AI=mock, or ADAPTER_DEFAULT=mock): every call returns the
// fixed result its bot supplies (`mock`), labelled as such, and nothing is
// sent to Anthropic, key or no key.

const API_URL  = process.env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com/v1/messages'
const MODEL    = process.env.ANTHROPIC_MODEL    ?? 'claude-sonnet-5'
const VERSION  = process.env.ANTHROPIC_VERSION  ?? '2023-06-01'
const TIMEOUT  = Number(process.env.ANTHROPIC_TIMEOUT_MS ?? 60_000)

// Two separate console.anthropic.com API keys ("pubflow-dev-worker" /
// "pubflow-prod-worker") so dev usage/spend never shares a budget or rate
// limit with production. Selected by NODE_ENV, read fresh on every call
// (not cached at module load) so tests can flip it at runtime.

export interface AiImage {
  /** e.g. 'image/png', 'image/jpeg', 'image/webp', 'image/gif' */
  mediaType: string
  /** base64-encoded image bytes (no data: prefix) */
  base64: string
}

export interface AiOptions {
  system?: string
  maxTokens?: number
  model?: string
  /** Images to attach for vision tasks (graphical-abstract detection, alt-text). */
  images?: AiImage[]
}

export type AiMode = 'live' | 'mock' | 'off'

/** live: a key and nothing forcing another mode; mock: fixed results; off: none. */
export function aiMode(): AiMode {
  const mode = adapterMode('ai', { configured: true })
  if (mode === 'mock') return 'mock'
  if (mode === 'off') return 'off'
  return resolveApiKey() ? 'live' : 'off'
}

/** True when bots get an answer (real or mock). Bots should check this and fall back. */
export function aiEnabled(): boolean {
  return aiMode() !== 'off'
}

/** True when answers are the bots' fixed mock results. */
export function aiMocked(): boolean {
  return aiMode() === 'mock'
}

/** Put into every mock result, so nobody mistakes it for the AI's reading. */
export const AI_MOCK_NOTE = 'Mock result: no AI was called (the AI service is set to mock).'

function resolveApiKey(): string | undefined {
  return process.env.NODE_ENV === 'production'
    ? process.env.ANTHROPIC_API_KEY_PROD
    : process.env.ANTHROPIC_API_KEY_DEV
}

type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }

interface MessagesResponse {
  content?: Array<{ type: string; text?: string }>
  error?: { type: string; message: string }
}

async function callMessages(prompt: string, opts: AiOptions = {}): Promise<string> {
  if (aiMode() === 'mock') throw new Error('AI is set to mock: callers return their mock result instead')
  const apiKey = aiMode() === 'live' ? resolveApiKey() : undefined
  if (!apiKey) {
    throw new Error('AI unavailable: set ANTHROPIC_API_KEY_DEV (or ANTHROPIC_API_KEY_PROD when NODE_ENV=production)')
  }

  const content: ContentBlock[] = []
  for (const img of opts.images ?? []) {
    content.push({
      type: 'image',
      source: { type: 'base64', media_type: img.mediaType, data: img.base64 },
    })
  }
  content.push({ type: 'text', text: prompt })

  const body = {
    model:       opts.model ?? MODEL,
    max_tokens:  opts.maxTokens ?? 1024,
    // No sampling params: current models (claude-sonnet-5+) reject
    // non-default temperature/top_p with a 400. Thinking is explicitly
    // disabled — these are small deterministic structured calls, and the
    // model's default adaptive thinking would silently spend part of each
    // call's tight max_tokens budget on reasoning, truncating the JSON.
    thinking: { type: 'disabled' },
    ...(opts.system ? { system: opts.system } : {}),
    messages: [{ role: 'user', content }],
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT)
  try {
    const res = await fetch(API_URL, {
      method: 'POST',
      headers: {
        'content-type':      'application/json',
        'x-api-key':         apiKey,
        'anthropic-version': VERSION,
      },
      body:   JSON.stringify(body),
      signal: controller.signal,
    })

    const json = (await res.json()) as MessagesResponse
    if (!res.ok || json.error) {
      const msg = json.error?.message ?? `HTTP ${res.status}`
      throw new Error(`AI request failed: ${msg}`)
    }

    return (json.content ?? [])
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text as string)
      .join('')
      .trim()
  } finally {
    clearTimeout(timer)
  }
}

/** What a call returns when AI is mocked: a value, or made from the prompt. */
export type AiMock<T> = T | ((prompt: string) => T)
const mocked = <T>(mock: AiMock<T>, prompt: string): T =>
  typeof mock === 'function' ? (mock as (p: string) => T)(prompt) : mock

/** Free-text completion. */
export async function aiText(prompt: string, opts: AiOptions & { mock: AiMock<string> }): Promise<string> {
  if (aiMocked()) return mocked(opts.mock, prompt)
  return callMessages(prompt, opts)
}

/**
 * Structured completion. Instructs the model to return JSON, strips any code
 * fences, and parses. Throws if the model does not return valid JSON.
 */
export async function aiJSON<T = unknown>(prompt: string, opts: AiOptions & { mock: AiMock<NoInfer<T>> }): Promise<T> {
  if (aiMocked()) return mocked(opts.mock, prompt)
  const guard =
    '\n\nRespond with ONLY a single valid JSON value and no prose, ' +
    'markdown, or code fences.'
  const raw = await callMessages(prompt + guard, opts)
  const cleaned = raw
    .replace(/^\s*```(?:json)?\s*/i, '')
    .replace(/\s*```\s*$/i, '')
    .trim()
  try {
    return JSON.parse(cleaned) as T
  } catch {
    // Last resort: grab the first {...} or [...] span.
    const match = cleaned.match(/[[{][\s\S]*[\]}]/)
    if (match) return JSON.parse(match[0]) as T
    throw new Error(`AI did not return valid JSON: ${cleaned.slice(0, 200)}`)
  }
}
