// Tool contract (X2), worker side: every run is recorded as RUNNING, then
// DONE with the tool's { suggestions, report, confidence } — checked against
// the contract, so nothing else gets through — or FAILED with the reason.
import type { Prisma } from '@pubflow/db'
import { ToolResultSchema, toolResultProblem, type ToolManifest, type ToolResult } from '@pubflow/types'
import { prisma } from './prisma.js'

const clip = (s: string, n = 2000) => (s.length > n ? `${s.slice(0, n)}…` : s)

/** Run a tool through the contract on one article. Throws what the tool
 *  threw (after recording it), so callers keep their own error handling. */
export async function runThroughContract(
  manifest: ToolManifest,
  target: { submissionId: string; tenantId: string; external?: boolean },
  run: (runId: string) => Promise<unknown>,
): Promise<ToolResult> {
  const row = await prisma.toolRun.create({
    data: {
      tenantId: target.tenantId, submissionId: target.submissionId,
      toolKey: manifest.key, toolName: manifest.name, toolVersion: manifest.version, vendor: manifest.vendor,
      external: target.external ?? false,
    },
    select: { id: true },
  })
  const fail = (error: string) => prisma.toolRun.update({ where: { id: row.id }, data: { status: 'FAILED', error: clip(error), finishedAt: new Date() } })
  let raw: unknown
  try {
    raw = await run(row.id)
  } catch (err) {
    await fail(err instanceof Error ? err.message : String(err))
    throw err
  }
  const problem = toolResultProblem(raw)
  if (problem) {
    await fail(`Answer refused: ${problem}`)
    throw new Error(`${manifest.name} answered outside the tool contract: ${problem}`)
  }
  const result = ToolResultSchema.parse(raw)
  await prisma.toolRun.update({
    where: { id: row.id },
    data: {
      status: 'DONE', finishedAt: new Date(), confidence: result.confidence,
      suggestions: result.suggestions as Prisma.InputJsonValue,
      report: result.report as Prisma.InputJsonValue,
    },
  })
  return result
}
