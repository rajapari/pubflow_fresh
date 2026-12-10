// Reference styler and author queries (copyediting).
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import type { Job } from 'bullmq'
import { prisma } from '../src/lib/prisma.js'
import { writeZip, encodeXml } from '../src/lib/docx.js'
import { cleanCsl, sameFacts, styleReferences } from '../src/processors/reference-style.js'
import { floatQueries, referenceQueries } from '../src/processors/author-queries.js'
import { copyeditProcessor } from '../src/processors/copyedit.js'
import { remindAuthors } from '../src/processors/scheduler.js'
import { createFixture, uploadFixture, type Fixture } from './helpers.js'

const P = (text: string, style = '') => ({ text, style })
const docx = (paragraphs: string[]) => writeZip([{
  name: 'word/document.xml',
  data: Buffer.from(`<w:document><w:body>${paragraphs.map(t => `<w:p><w:r><w:t>${encodeXml(t)}</w:t></w:r></w:p>`).join('')}</w:body></w:document>`),
}])

describe('reference styling rules', () => {
  it('keeps what a reference needs from a registry record', () => {
    const r = cleanCsl({
      type: 'article-journal', title: ' A  title ', author: [{ family: 'WATSON', given: 'J. D.', sequence: 'first' }, { family: 'de Vries' }],
      editor: [], 'article-number': 'e123', DOI: '10.1/x', 'reference-count': 9,
    }, 'r1')
    expect(r).toEqual({
      id: 'r1', type: 'article-journal', title: 'A title', DOI: '10.1/x', page: 'e123',
      author: [{ family: 'Watson', given: 'J. D.' }, { family: 'de Vries' }],
    })
    expect(cleanCsl({ type: 'book' }, 'r1')).toBeNull()
  })

  it('lets AI re-punctuate a reference but not change it', () => {
    const ref = 'Brown, Laura. Growing rice. Oxford: Oxford University Press; 2001. pp. 10-20'
    expect(sameFacts(ref, 'Brown, L. (2001). Growing rice (pp. 10–20). Oxford University Press, Oxford.')).toBe(true)
    expect(sameFacts(ref, 'Brown, L. (2011). Growing rice (pp. 10–20). Oxford University Press, Oxford.')).toBe(false)
    expect(sameFacts(ref, 'Brown, L. (2001). Growing rice, 2nd ed. (pp. 10–20). Oxford University Press, Oxford.')).toBe(false)
    expect(sameFacts(ref, 'Brown, L. (2001). Growing rice. Oxford University Press, Oxford.')).toBe(false)
  })
})

describe('author query rules', () => {
  it('asks about references that do not add up', () => {
    const q = referenceQueries({
      references: [
        { n: 1, text: 'Fine', result: 'ok' }, { n: 2, text: 'Gone', result: 'retracted' }, { n: 3, text: 'A book', result: 'not-found' },
      ],
      missingReferences: [7, 8], uncitedReferences: [4],
    }).map(x => x.question)
    expect(q).toHaveLength(3)
    expect(q[1]).toMatch(/References 7 and 8 are cited/)
    expect(q[2]).toMatch(/Reference 4 is in the list/)
  })

  it('compares figure mentions with captions', () => {
    const q = floatQueries([
      P('Growth increased (Figures 1–2) as Fig. 4 and Fig. S1 show. See Table 1.'),
      P('Figure 1 shows that growth increased in every plot.'),
      P('Figure 1. Growth over time.'), P('Figure 2. Yield by plot.'), P('Figure 3. Rainfall.'),
    ]).map(x => x.question)
    expect(q).toHaveLength(2)
    expect(q[0]).toMatch(/Figure 4 is mentioned/)
    expect(q[1]).toMatch(/Figure 3 is never mentioned/)
  })
})

describe('the bots', () => {
  let f: Fixture
  let copyEditId: string
  beforeAll(async () => {
    f = await createFixture('copyeditbots')
    copyEditId = (await prisma.copyEdit.create({ data: { submissionId: f.submissionId, editorId: f.copyEditorId } })).id
  })
  afterAll(async () => { await f.cleanup() })
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

  it('formats references from the publisher record and flags the rest', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY_DEV', '')
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/references')) {
        const { items } = JSON.parse(String(init!.body))
        return new Response(JSON.stringify({ entries: items.map((i: any) => ({ id: i.id, numbered: true, runs: [{ text: 'Styled ' }, { text: i.title, italic: true }] })) }))
      }
      return new Response(JSON.stringify({ type: 'article-journal', title: 'A real paper' }))
    }))
    const refs = [
      'Smith J. A real paper about rice. Journal. 2020. doi:10.1000/real',
      'Brown L. A book nobody has indexed. Oxford; 2001.',
    ]
    const r = await styleReferences([P('References'), ...refs.map(t => P(t))], 'vancouver', [
      { n: 1, text: refs[0]!, doi: '10.1000/real', result: 'ok' },
      { n: 2, text: refs[1]!, result: 'not-found' },
    ]) as any
    expect(r.status).toBe('warn')
    expect(r.order).toEqual([1, 2])
    expect(r.items[0]).toMatchObject({ source: 'record', runs: [{ text: 'Styled ' }, { text: 'A real paper', italic: true }] })
    expect(r.items[1]).toMatchObject({ source: null, original: refs[1] })
  })

  it('suggests queries once, and not again after one is dismissed', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY_DEV', '')
    const key = await uploadFixture(`test/${f.submissionId}/aq.docx`, docx([
      'Rice grew well (Figure 2). This work was supported by a grant. All data are available on request.',
      'Figure 1. Growth.',
    ]))
    await prisma.manuscript.create({ data: { submissionId: f.submissionId, format: 'DOCX', minioPath: key, minioKey: key, fileSizeBytes: 1 } })
    const run = () => copyeditProcessor({ data: { type: 'AUTHOR_QUERIES', submissionId: f.submissionId, copyEditId } } as Job)
    expect(await run()).toEqual({ suggested: 3 }) // figure 2, figure 1, conflict of interest
    const one = await prisma.authorQuery.findFirstOrThrow({ where: { submissionId: f.submissionId } })
    await prisma.authorQuery.update({ where: { id: one.id }, data: { status: 'DISMISSED' } })
    expect(await run()).toEqual({ suggested: 2 })
    expect(await prisma.authorQuery.count({ where: { submissionId: f.submissionId } })).toBe(3)
  })

  it('reminds the author after three days, then a week later', async () => {
    const day = 86_400_000, now = Date.now()
    await prisma.submission.update({ where: { id: f.submissionId }, data: { status: 'COPY_EDITING' } })
    const q = await prisma.authorQuery.create({ data: { submissionId: f.submissionId, question: 'Is this right?', status: 'OPEN', sentAt: new Date(now - 2 * day) } })
    const reminded = async () => (await prisma.authorQuery.findUniqueOrThrow({ where: { id: q.id } })).lastReminderSentAt?.getTime()
    await remindAuthors(new Date(now))
    expect(await reminded()).toBeUndefined()
    await remindAuthors(new Date(now + 2 * day))
    expect(await reminded()).toBe(now + 2 * day)
    await remindAuthors(new Date(now + 4 * day))
    expect(await reminded()).toBe(now + 2 * day)
  })
})
