// ── Third-party tools (X2) ───────────────────────────────
// Runs a tool an organisation registered, on one article: sends what its
// manifest asks for (metadata, the manuscript file, its text) to the tool's
// address, signed, and records the answer through the tool contract. An
// answer outside the contract — anything but suggestions, a report and a
// confidence — is refused, so a tool can never slip in an edited file.
//
// Request: POST <endpoint>, JSON body (see ToolRequest below), headers
//   X-PubFlow-Tool: <key>   X-PubFlow-Timestamp: <unix seconds>
//   X-PubFlow-Signature: v1=<hex HMAC-SHA256 of "<timestamp>.<body>" with the secret>
// Response: 200 with { suggestions, report, confidence }.
import type { Job } from 'bullmq'
import { createHmac } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { ToolManifestSchema, ToolRunJobSchema } from '@pubflow/types'
import { prisma } from '../lib/prisma.js'
import { downloadFromMinio } from '../lib/storage.js'
import { runThroughContract } from '../lib/tools.js'
import { extractText } from './copyedit.js'

const TIMEOUT_MS = Number(process.env.TOOL_TIMEOUT_MS ?? 120_000)
const MAX_FILE_BYTES = 20 * 1024 * 1024
const MAX_ANSWER_BYTES = 5 * 1024 * 1024
const TEXT_FORMATS: Record<string, 'docx' | 'markdown' | 'latex' | 'odt'> = { DOCX: 'docx', LATEX: 'latex', MARKDOWN: 'markdown', ODT: 'odt' }

export type ToolRequest = {
  tool: { key: string; version: string }
  runId: string
  submission: { id: string; title: string; abstract: string | null; keywords: string[]; journal: string | null }
  manuscript?: { format: string; filename: string; base64: string }
  text?: string
}

const isPrivateIp = (ip: string) =>
  /^(127|10|0|169\.254|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(ip) || ip === '::1' || /^(f[cd]|fe80)/i.test(ip) || /^::ffff:(127|10|192\.168)\./i.test(ip)

/** On a live site, check where the name really points at call time, so a
 *  public name can't be re-pointed at the database or storage. */
async function assertReachableSafely(url: URL): Promise<void> {
  if (process.env.NODE_ENV !== 'production') return
  if (url.protocol !== 'https:') throw new Error('Tool address must use https')
  const addrs = await lookup(url.hostname, { all: true })
  if (!addrs.length || addrs.some(a => isPrivateIp(a.address))) throw new Error('Tool address resolves to an internal network')
}

export function signToolRequest(secret: string, timestamp: string, body: string): string {
  return `v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`
}

export async function toolProcessor(job: Job) {
  const d = ToolRunJobSchema.parse(job.data)
  const reg = await prisma.toolRegistration.findUnique({ where: { id: d.registrationId } })
  if (!reg || !reg.active) return { status: 'skipped', reason: 'Tool removed or paused' }
  const parsed = ToolManifestSchema.safeParse(reg.manifest)
  if (!parsed.success) return { status: 'skipped', reason: 'Tool manifest is no longer valid' }
  const manifest = parsed.data

  const sub = await prisma.submission.findUnique({
    where: { id: d.submissionId },
    select: { id: true, tenantId: true, title: true, abstract: true, keywords: true, publication: { select: { title: true } } },
  })
  if (!sub) return { status: 'skipped', reason: 'Article not found' }
  // An organisation's tool only ever sees that organisation's articles.
  if (sub.tenantId !== reg.tenantId) return { status: 'skipped', reason: 'Tool belongs to another organisation' }

  try {
    const result = await runThroughContract(manifest, { submissionId: sub.id, tenantId: sub.tenantId, external: true }, async (runId) => {
      const payload: ToolRequest = {
        tool: { key: manifest.key, version: manifest.version },
        runId,
        submission: { id: sub.id, title: sub.title, abstract: sub.abstract, keywords: sub.keywords, journal: sub.publication?.title ?? null },
      }
      if (manifest.inputs.includes('manuscript') || manifest.inputs.includes('manuscriptText')) {
        const ms = await prisma.manuscript.findFirst({ where: { submissionId: sub.id, isLatest: true }, orderBy: { uploadedAt: 'desc' } })
        if (!ms) throw new Error('No manuscript uploaded yet')
        if (manifest.inputs.includes('manuscript')) {
          if (ms.fileSizeBytes > MAX_FILE_BYTES) throw new Error('Manuscript is larger than 20 MB, the most a tool is sent')
          const buf = await downloadFromMinio(ms.minioKey)
          payload.manuscript = { format: ms.format, filename: ms.minioKey.split('/').pop() ?? 'manuscript', base64: buf.toString('base64') }
        }
        if (manifest.inputs.includes('manuscriptText')) {
          const fmt = TEXT_FORMATS[ms.format]
          if (!fmt) throw new Error(`Plain text can't be taken from a ${ms.format} manuscript`)
          payload.text = await extractText(ms.minioKey, fmt)
        }
      }

      const url = new URL(reg.endpointUrl)
      await assertReachableSafely(url)
      const body = JSON.stringify(payload)
      const timestamp = String(Math.floor(Date.now() / 1000))
      const res = await fetch(url, {
        method: 'POST',
        redirect: 'manual', // a redirect could lead anywhere; tools answer directly
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: {
          'content-type': 'application/json',
          'x-pubflow-tool': manifest.key,
          'x-pubflow-timestamp': timestamp,
          'x-pubflow-signature': signToolRequest(reg.secret, timestamp, body),
        },
        body,
      })
      const text = await res.text()
      if (!res.ok) throw new Error(`Tool answered HTTP ${res.status}${text ? `: ${text.slice(0, 300)}` : ''}`)
      if (text.length > MAX_ANSWER_BYTES) throw new Error('Tool answer is larger than 5 MB')
      try { return JSON.parse(text) } catch { throw new Error('Tool answer is not JSON') }
    })
    return { status: 'done', suggestions: result.suggestions.length, confidence: result.confidence }
  } catch (err) {
    // Recorded on the article as a failed run; not retried, since a tool
    // may charge per run.
    return { status: 'failed', error: err instanceof Error ? err.message : String(err) }
  }
}
