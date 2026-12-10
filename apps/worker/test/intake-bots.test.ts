// Metadata extraction and the reference validator (Stage 1).
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import type { Job } from 'bullmq'
import { prisma } from '../src/lib/prisma.js'
import { writeZip, encodeXml } from '../src/lib/docx.js'
import type { Paragraph } from '../src/lib/manuscript-text.js'
import { bylineNames, extractMetadata, onlyFromText } from '../src/processors/metadata.js'
import { citedNumbers, extractReferences, titleMatch } from '../src/processors/references.js'
import { intakeProcessor } from '../src/processors/intake.js'
import { editorialProcessor } from '../src/processors/editorial.js'
import { createFixture, uploadFixture, type Fixture } from './helpers.js'

const P = (text: string, style = ''): Paragraph => ({ text, style })

function docx(paragraphs: Paragraph[]): Buffer {
  const body = paragraphs.map(p =>
    `<w:p>${p.style ? `<w:pPr><w:pStyle w:val="${p.style}"/></w:pPr>` : ''}<w:r><w:t>${encodeXml(p.text)}</w:t></w:r></w:p>`).join('')
  return writeZip([{
    name: 'word/document.xml',
    data: Buffer.from(`<w:document><w:body>${body}</w:body></w:document>`),
  }])
}

const PAPER: Paragraph[] = [
  P('Original Article'),
  P('Soil microbes and drought tolerance in upland rice'),
  P('Jane A. Doe¹,²*, María de la Cruz¹ and Wei Zhang2'),
  P('1 Department of Biology, Example University, Utrecht'),
  P('*Correspondence: jane.doe@example.org. ORCID 0000-0002-1825-0097'),
  P('Abstract'),
  P('Background: Drought limits rice. We tested whether soil microbes change how upland rice copes with it, across two seasons.'),
  P('Keywords: rice; drought; soil microbiome.'),
  P('1. Introduction', 'Heading1'),
  P('Rice feeds half the world [1]. Others disagree [2,3].'),
  P('Trial number NCT01234567 was registered.'),
  P('Funding', 'Heading1'),
  P('This work was supported by the Example Foundation (grant 42).'),
  P('Conflict of interest: The authors declare no conflict of interest.'),
  P('References', 'Heading1'),
  P('[1] Smith J. A real paper about growing rice. Journal of Rice. 2020;1:1-2. doi:10.1000/real.'),
  P('[2] Jones K. An entirely different reference on water. Water. 2019;3:4-5. (doi:10.1000/other)'),
  P('3. Brown L. A book nobody has indexed. Oxford: Press; 2001.'),
  P('Appendix A', 'Heading1'),
  P('This appendix is definitely not a reference at all.'),
]

describe('metadata rules', () => {
  const m = extractMetadata(PAPER)

  it('reads title, abstract and keywords', () => {
    expect(m.title).toBe('Soil microbes and drought tolerance in upland rice')
    expect(m.abstract).toMatch(/^Background: Drought limits rice/)
    expect(m.keywords).toEqual(['rice', 'drought', 'soil microbiome'])
  })

  it('reads the byline, matching an email only by surname', () => {
    expect(m.authors?.map(a => a.name)).toEqual(['Jane A. Doe', 'María de la Cruz', 'Wei Zhang'])
    expect(m.authors?.[0]?.email).toBe('jane.doe@example.org')
    expect(m.authors?.[1]?.email).toBeUndefined()
    expect(m.authors?.[0]?.affiliation).toBe('Department of Biology, Example University, Utrecht')
  })

  it('reads statements under a heading or on one line', () => {
    expect(m.fundingStatement).toBe('This work was supported by the Example Foundation (grant 42).')
    expect(m.coiStatement).toBe('The authors declare no conflict of interest.')
    expect(m.trialRegistrationNumber).toBe('NCT01234567')
    expect(m.ethicsStatement).toBeUndefined()
  })

  it('keeps a structured abstract whole, and stops at the introduction', () => {
    const { abstract } = extractMetadata([
      P('A paper about something important'), P('Abstract', 'Heading1'),
      P('Background'), P('Why we did this study in the first place, in one long line.'),
      P('Results'), P('What we found when we had finished doing it.'),
      P('Introduction', 'Heading1'), P('Not part of the abstract.'),
    ])
    expect(abstract).toContain('What we found')
    expect(abstract).not.toContain('Not part')
  })

  it('prefers the Title style, and survives an empty or shapeless file', () => {
    expect(extractMetadata([P('Some header line that is long'), P('The actual title of it', 'Title')]).title).toBe('The actual title of it')
    expect(extractMetadata([])).toEqual({})
    expect(extractMetadata([P('x')])).toEqual({})
  })

  it('does not take sentences or institutions for names', () => {
    expect(bylineNames('We studied rice and wheat in two places')).toEqual([])
    expect(bylineNames('Department of Biology, Example University')).toEqual([])
    expect(bylineNames('Jane Doe, PhD; Wei Zhang, MD')).toEqual(['Jane Doe', 'Wei Zhang'])
  })
})

describe('AI answers are checked against the manuscript', () => {
  it('drops anything that is not in the text', () => {
    const kept = onlyFromText({
      title: 'Soil Microbes and Drought Tolerance in Upland Rice', // case may differ
      authors: [{ name: 'Wei Zhang', email: 'made.up@example.org' }, { name: 'Invented Person' }],
      fundingStatement: 'Supported by a funder that does not appear.',
      keywords: ['drought', 'blockchain'],
    }, PAPER)
    expect(kept.title).toMatch(/Soil Microbes/)
    expect(kept.authors).toEqual([{ name: 'Wei Zhang' }])
    expect(kept.fundingStatement).toBeUndefined()
    expect(kept.keywords).toEqual(['drought'])
  })
})

describe('reference list', () => {
  it('takes the list, its DOIs, and stops at the appendix', () => {
    const { references } = extractReferences(PAPER)
    expect(references.map(r => r.doi)).toEqual(['10.1000/real', '10.1000/other', undefined])
    expect(references[0]!.text).toMatch(/^Smith J\./)
  })

  it('keeps brackets that belong to a DOI', () => {
    const { references } = extractReferences([P('References'), P('Wakefield A. Something. Lancet. 1998. 10.1016/S0140-6736(97)11096-0.')])
    expect(references[0]!.doi).toBe('10.1016/S0140-6736(97)11096-0')
  })

  it('reads numbered citations, ranges included, and ignores stray brackets', () => {
    expect([...citedNumbers('a [1] b [3–5] c [7, 9]')]).toEqual([1, 3, 4, 5, 7, 9])
    expect(citedNumbers('the interval [0,1] and [2]').size).toBe(0)
  })

  it('compares titles regardless of accents and case', () => {
    expect(titleMatch('Étude of Rice Growing', 'DOE, J. étude of rice growing. 2020')).toBe(1)
    expect(titleMatch('Quantum entanglement of photons', 'A paper about rice')).toBe(0)
  })
})

describe('bots, end to end', () => {
  let fx: Fixture
  let manuscriptId: string
  const KEY_BACKUP = process.env.ANTHROPIC_API_KEY_DEV

  beforeAll(async () => {
    delete process.env.ANTHROPIC_API_KEY_DEV
    fx = await createFixture('intake-bots')
    const key = await uploadFixture(`${fx.tenantId}/intake-bots.docx`, docx(PAPER))
    manuscriptId = (await prisma.manuscript.create({
      data: { submissionId: fx.submissionId, format: 'DOCX', minioPath: key, minioKey: key, fileSizeBytes: 1 },
    })).id
  })
  afterAll(async () => {
    await fx.cleanup()
    if (KEY_BACKUP !== undefined) process.env.ANTHROPIC_API_KEY_DEV = KEY_BACKUP
  })
  afterEach(() => vi.unstubAllGlobals())

  /** Crossref and doi.org, answering from a table. */
  function stubCrossref(works: Record<string, unknown>, search: unknown[] = []) {
    const real = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })
      if (url.includes('doi.org/api/handles')) return json(404, { responseCode: 100 })
      if (url.includes('query.bibliographic')) return json(200, { message: { items: search } })
      if (url.includes('api.crossref.org/works/')) {
        const doi = decodeURIComponent(url.split('/works/')[1]!)
        return works[doi] ? json(200, { message: works[doi] }) : json(404, {})
      }
      return real(input, init)
    }))
  }
  const check = () => editorialProcessor({ data: { type: 'REFERENCES', submissionId: fx.submissionId } } as Job) as Promise<any>

  it('stores the details on the submission for the author, changing nothing else', async () => {
    const before = await prisma.submission.findUniqueOrThrow({ where: { id: fx.submissionId } })
    await intakeProcessor({ data: { type: 'METADATA', submissionId: fx.submissionId, manuscriptId } } as Job)
    const after = await prisma.submission.findUniqueOrThrow({ where: { id: fx.submissionId } })
    expect(after.extractedMetadata).toMatchObject({ status: 'done', title: 'Soil microbes and drought tolerance in upland rice' })
    expect(after.title).toBe(before.title)
  })

  it('flags a retraction and a DOI that does not exist', async () => {
    stubCrossref({
      '10.1000/real': { DOI: '10.1000/real', title: ['RETRACTED: A real paper about growing rice'], 'updated-by': [{ type: 'correction' }, { type: 'retraction' }] },
    })
    const r = await check()
    expect(r.status).toBe('fail')
    expect(r.references.map((x: any) => x.result)).toEqual(['retracted', 'bad-doi', 'not-found'])
    expect(r.missingReferences).toEqual([])
    const sub = await prisma.submission.findUniqueOrThrow({ where: { id: fx.submissionId } })
    expect(sub.referenceReport).toMatchObject({ status: 'fail', total: 3 })
  })

  it('a correction is not a retraction; a DOI for another work is a warning; finds a missing DOI', async () => {
    stubCrossref({
      '10.1000/real': { DOI: '10.1000/real', title: ['A real paper about growing rice'], 'updated-by': [{ type: 'correction' }] },
      '10.1000/other': { DOI: '10.1000/other', title: ['Quantum entanglement of distant photons'] },
    }, [
      { DOI: '10.1000/wrong', title: ['A book somebody else indexed entirely'], issued: { 'date-parts': [[2001]] } },
      { DOI: '10.1000/book', title: ['A book nobody has indexed'], author: [{ family: 'Brown' }], issued: { 'date-parts': [[2001]] } },
    ])
    const r = await check()
    expect(r.status).toBe('warn')
    expect(r.references.map((x: any) => x.result)).toEqual(['ok', 'mismatch', 'doi-found'])
    expect(r.references[2].suggestedDoi).toBe('10.1000/book')
  })

  it('says so when Crossref cannot be reached, rather than blaming the author', async () => {
    const real = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes('crossref')) throw new TypeError('fetch failed')
      return real(input, init)
    }))
    expect(await check()).toMatchObject({ status: 'error' })
  })

  it('skips files it cannot read', async () => {
    await prisma.manuscript.update({ where: { id: manuscriptId }, data: { format: 'PDF' } })
    expect(await check()).toMatchObject({ status: 'skipped' })
    await prisma.manuscript.update({ where: { id: manuscriptId }, data: { format: 'DOCX' } })
  })
})
