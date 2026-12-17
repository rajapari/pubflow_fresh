// The AI adapter (X3): live with a key, fixed mock results when set to mock
// (no call is made, key or no key), and off otherwise.
import { describe, it, expect, afterEach, vi } from 'vitest'
import { aiEnabled, aiJSON, aiMocked, aiMode, aiText } from '../src/lib/ai.js'

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })

const env = (vars: Record<string, string>) => {
  for (const k of ['ADAPTER_AI', 'ADAPTER_DEFAULT', 'ANTHROPIC_API_KEY_DEV']) vi.stubEnv(k, '')
  for (const [k, v] of Object.entries(vars)) vi.stubEnv(k, v)
}

describe('AI mode', () => {
  it('is live with a key and off without one, when nothing chooses a mode', () => {
    env({ ANTHROPIC_API_KEY_DEV: 'k' })
    expect(aiMode()).toBe('live')
    env({})
    expect(aiMode()).toBe('off')
    expect(aiEnabled()).toBe(false)
  })

  it('is mock when ADAPTER_AI or ADAPTER_DEFAULT says so, even without a key', () => {
    env({ ADAPTER_AI: 'mock' })
    expect([aiMode(), aiEnabled(), aiMocked()]).toEqual(['mock', true, true])
    env({ ADAPTER_DEFAULT: 'mock', ANTHROPIC_API_KEY_DEV: 'k' })
    expect(aiMode()).toBe('mock')
  })

  it('off wins over a key', () => {
    env({ ADAPTER_AI: 'off', ANTHROPIC_API_KEY_DEV: 'k' })
    expect(aiEnabled()).toBe(false)
  })

  it('mock calls return the caller’s mock without calling out', async () => {
    env({ ADAPTER_AI: 'mock', ANTHROPIC_API_KEY_DEV: 'k' })
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    expect(await aiJSON<{ n: number }>('p', { mock: { n: 1 } })).toEqual({ n: 1 })
    expect(await aiJSON<string[]>('hello', { mock: prompt => [prompt] })).toEqual(['hello'])
    expect(await aiText('p', { mock: 'text' })).toBe('text')
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
