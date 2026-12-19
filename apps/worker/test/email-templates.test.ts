// L5: email templates per stage, editable per organisation, publisher and journal.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import {
  EMAIL_TEMPLATES, EMAIL_TEMPLATE_KEYS, EMAIL_STAGES, renderEmailTemplate, validateEmailTemplate, exampleValues,
  emailValues, emailTemplateFor, humanDate,
} from '@pubflow/types'
import { prisma } from '../src/lib/prisma.js'
import { composeEmail } from '../src/processors/notification.js'
import { createFixture, type Fixture } from './helpers.js'

const vals = (vars: Record<string, string>, lists: Record<string, string> = {}) => ({ vars, lists })

describe('template format', () => {
  it('escapes values and literal text, so wording can never inject HTML', () => {
    const { html, subject } = renderEmailTemplate('About {{title}}', 'Hello <b>there</b>\n\n**{{title}}**', vals({ title: '<img src=x onerror=alert(1)>' }))
    expect(html).toBe('<p>Hello &lt;b&gt;there&lt;/b&gt;</p>\n<p><strong>&lt;img src=x onerror=alert(1)&gt;</strong></p>')
    expect(subject).toBe('About <img src=x onerror=alert(1)>') // a subject is plain text, not HTML
  })

  it('links only to web addresses', () => {
    const r = (url: string) => renderEmailTemplate('s', '[Open]({{u}})', vals({ u: url })).html
    expect(r('https://pubflow.test/a?b=1&c=2')).toBe('<p><a href="https://pubflow.test/a?b=1&amp;c=2">Open</a></p>')
    expect(r('javascript:alert(1)')).toBe('<p>Open</p>')
    expect(renderEmailTemplate('s', '[Home](https://pubflow.test)', vals({})).html).toBe('<p><a href="https://pubflow.test">Home</a></p>')
    expect(renderEmailTemplate('s', '[x](javascript:alert(1))', vals({})).html).not.toContain('href')
  })

  it('leaves out a paragraph whose variable is empty, keeps headings and line breaks', () => {
    const { html } = renderEmailTemplate('s', '# Hi {{name}}\n\nLine one\nline two\n\n**Reason:** {{reason}}', vals({ name: 'Ann', reason: '' }))
    expect(html).toBe('<h2>Hi Ann</h2>\n<p>Line one<br>line two</p>')
  })

  it('puts lists on their own, between the text around them', () => {
    const { html } = renderEmailTemplate('s', 'Problems:\n{{problems}}\nPlease fix them.', vals({}, { problems: '<ul><li>A</li></ul>' }))
    expect(html).toBe('<p>Problems:</p>\n<ul><li>A</li></ul>\n<p>Please fix them.</p>')
  })

  it('explains what is wrong with edited wording', () => {
    expect(validateEmailTemplate('COMPLETENESS_REPORT', 'Hi {{problems}}', 'Fix {{problems}} now {{nope}}')).toEqual([
      '{{problems}} is a list and can\'t go in the subject.',
      '{{nope}} is not a variable of this email.',
      '{{problems}} is a list and must be on a line of its own.',
    ])
    expect(validateEmailTemplate('PUBLISHED', ' ', '')).toEqual(['The subject is empty.', 'The message is empty.'])
    expect(validateEmailTemplate('PUBLISHED', 'Out: {{title}}', '{{journal}} published **{{title}}**.')).toEqual([])
  })
})

describe('built-in templates', () => {
  it('cover every stage, and every default is valid and renders fully', () => {
    const stages = new Set(EMAIL_TEMPLATE_KEYS.map(k => EMAIL_TEMPLATES[k].stage))
    expect([...stages].sort()).toEqual([...EMAIL_STAGES].sort())
    for (const key of EMAIL_TEMPLATE_KEYS) {
      const def = EMAIL_TEMPLATES[key]
      expect(def.key).toBe(key)
      expect(validateEmailTemplate(key, def.subject, def.body), key).toEqual([])
      const out = renderEmailTemplate(def.subject, def.body, exampleValues(key))
      expect(out.subject, key).not.toMatch(/\{\{|\}\}/)
      expect(out.html, key).not.toMatch(/\{\{|\}\}/)
      expect(out.html, key).toMatch(/^<h2>/)
    }
  })

  it('fills every variable a template uses from a real job', () => {
    // Each key's variables must be produced by emailValues (an unfilled
    // variable would silently drop its paragraph).
    for (const key of EMAIL_TEMPLATE_KEYS) {
      const v = emailValues(key, { submissionId: 's1', title: 'T', token: 't' }, { appUrl: 'https://app.test', journal: 'J' })
      const produced = new Set([...Object.keys(v.vars), ...Object.keys(v.lists)])
      for (const x of [...EMAIL_TEMPLATES[key].variables, ...(EMAIL_TEMPLATES[key].lists ?? [])]) {
        expect(produced.has(x.name), `${key}: {{${x.name}}}`).toBe(true)
      }
    }
  })

  it('writes due dates as people read them, however the job sent them', () => {
    expect(humanDate('2026-12-16')).toBe('16 Dec 2026')
    expect(humanDate('2026-12-16T00:00:00.000Z')).toBe('16 Dec 2026')
    expect(humanDate('16 Dec 2026')).toBe('16 Dec 2026')
    expect(humanDate('(no due date)')).toBe('(no due date)')
    const v = emailValues('REVIEW_OVERDUE', { dueDate: '2026-12-16T00:00:00.000Z' }, { appUrl: 'https://p.example' })
    expect(v.vars['dueDate']).toBe('16 Dec 2026')
  })

  it('leaves out the reason line of a declined review when none was given', () => {
    const t = EMAIL_TEMPLATES.REVIEW_DECLINED
    const html = (reason: string) => renderEmailTemplate(t.subject, t.body,
      emailValues('REVIEW_DECLINED', { reviewerName: 'Carol Diaz', reason, title: 'T', submissionId: 's' }, { appUrl: 'https://p.example' })).html
    expect(html('Travelling until March')).toContain('Their reason: Travelling until March')
    expect(html('')).not.toContain('Their reason')
    expect(html('')).toContain('Carol Diaz')
  })

  it('uses the overdue wording for an overdue review reminder', () => {
    expect(emailTemplateFor('REVIEW_REMINDER', { isOverdue: true })).toBe('REVIEW_OVERDUE')
    expect(emailTemplateFor('REVIEW_REMINDER', { isOverdue: false })).toBe('REVIEW_REMINDER')
    expect(emailTemplateFor('NOT_A_TEMPLATE', {})).toBeNull()
  })
})

describe('sending with a tenant’s own wording', () => {
  let f: Fixture
  let publisherId: string
  let otherJournalId: string
  beforeAll(async () => {
    f = await createFixture('emails')
    publisherId = (await prisma.publisher.create({ data: { tenantId: f.tenantId, name: `P ${f.tenantId}` } })).id
    await prisma.publication.update({ where: { id: f.publicationId }, data: { publisherId, title: 'Leaf Journal' } })
    otherJournalId = (await prisma.publication.create({ data: { tenantId: f.tenantId, title: 'Other Journal', publisherId } })).id
    await prisma.submission.update({ where: { id: f.submissionId }, data: { title: 'Roots & <shoots>' } })
  })
  afterAll(async () => {
    await prisma.emailTemplate.deleteMany({ where: { tenantId: f.tenantId } })
    await f.cleanup()
  })

  const send = (data: Record<string, unknown>) => composeEmail('PUBLISHED', { submissionId: f.submissionId, ...data })
  const save = (scope: { publisherId?: string; publicationId?: string }, subject: string) =>
    prisma.emailTemplate.create({ data: { tenantId: f.tenantId, key: 'PUBLISHED', subject, body: '# {{journal}}\n\n{{title}}', ...scope } })

  it('uses the built-in wording, with the title and journal looked up', async () => {
    const e = await send({})
    expect(e!.subject).toBe('Your article has been published')
    expect(e!.html).toContain('<strong>Roots &amp; &lt;shoots&gt;</strong> is now published in Leaf Journal.')
  })

  it('prefers the journal’s wording, then the publisher’s, then the organisation’s', async () => {
    await save({}, 'Org: {{title}}')
    expect((await send({}))!.subject).toBe('Org: Roots & <shoots>')
    await save({ publisherId }, 'Publisher: {{journal}}')
    expect((await send({}))!.subject).toBe('Publisher: Leaf Journal')
    await save({ publicationId: f.publicationId }, 'Journal own')
    const e = await send({})
    expect(e!.subject).toBe('Journal own')
    expect(e!.html).toBe('<h2>Leaf Journal</h2>\n<p>Roots &amp; &lt;shoots&gt;</p>')
    // A sister journal of the same publisher still gets the publisher's.
    expect((await composeEmail('ALERT_CONFIRM', { publicationId: otherJournalId, journal: 'Other Journal', token: 'x' }))!.subject)
      .toBe('Confirm: new articles from Other Journal')
  })

  it('never uses another tenant’s wording', async () => {
    await prisma.emailTemplate.create({ data: { tenantId: f.outsiderTenantId, key: 'USER_INVITED', subject: 'Outsider', body: 'x' } })
    expect((await composeEmail('USER_INVITED', { tenantId: f.tenantId, role: 'COPY_EDITOR' }))!.subject).toBe('You have been invited to PubFlow')
    expect((await composeEmail('USER_INVITED', { tenantId: f.outsiderTenantId, role: 'COPY_EDITOR' }))!.subject).toBe('Outsider')
    await prisma.emailTemplate.deleteMany({ where: { tenantId: f.outsiderTenantId } })
  })

  it('keeps the unsubscribe header on article alerts', async () => {
    const e = await composeEmail('ARTICLE_ALERT', {
      publicationId: f.publicationId, journal: 'Leaf Journal', token: 'tok',
      articles: [{ title: 'A', authors: 'B', url: 'https://x.test/a' }], notices: [], more: 0,
    })
    expect(e!.headers!['List-Unsubscribe']).toMatch(/action=unsubscribe&token=tok>$/)
    expect(e!.html).toContain('<a href="https://x.test/a">A</a><br>B')
    expect(e!.html).not.toContain('more.')
  })
})
