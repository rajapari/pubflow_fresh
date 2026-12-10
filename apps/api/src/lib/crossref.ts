import { randomUUID } from 'crypto'

export interface CrossRefArticle {
  doi:       string
  title:     string
  firstName: string
  lastName:  string
  orcid?:    string | null
  coAuthors: Array<{ name: string; orcid?: string | null }>
  resourceUrl: string
  pubDate:   Date
  /** A correction or retraction: the DOI it changes (shown by Crossmark). */
  updates?:  { type: 'correction' | 'expression_of_concern' | 'retraction'; doi: string; policyDoi: string }
}

export interface CrossRefIssue {
  doiPrefix:     string
  journalTitle:  string
  issn?:         string | null
  volume?:       number | null
  number?:       number | null
  year:          number
  /** Special issues have a name, and often no volume or number. */
  title?:        string | null
  isSpecial?:    boolean
  /** When the issue first came out. */
  publishedAt?:  Date | null
  articles:      CrossRefArticle[]
}

export interface CrossRefCredentials {
  loginId:       string
  loginPassword: string
  depositorName: string
  depositorEmail: string
  testMode:      boolean
}

// Escape characters not valid in XML text
function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function pad2(n: number) { return String(n).padStart(2, '0') }

function formatTimestamp(d: Date): string {
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}` +
         `${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`
}

// Crossref wants month, day, year in exactly that order, and rejects the
// whole deposit otherwise.
function dateParts(d: Date): string {
  return `<month>${pad2(d.getMonth() + 1)}</month><day>${pad2(d.getDate())}</day><year>${d.getFullYear()}</year>`
}

type Person = { first: string; last: string; orcid?: string | null }

// A surname is required, and an empty given name is invalid.
function personName({ first, last, orcid }: Person, sequence: 'first' | 'additional'): string {
  const surname = last.trim() || first.trim()
  const given   = last.trim() ? first.trim() : ''
  const orcidEl = orcid
    ? `      <ORCID>https://orcid.org/${esc(orcid)}</ORCID>\n`
    : ''
  const givenEl = given ? `      <given_name>${esc(given)}</given_name>\n` : ''
  return `    <person_name sequence="${sequence}" contributor_role="author">
${givenEl}      <surname>${esc(surname)}</surname>
${orcidEl}    </person_name>`
}

function splitName(full: string): [string, string] {
  const parts = full.trim().split(/\s+/)
  if (parts.length === 1) return ['', parts[0]]
  return [parts.slice(0, -1).join(' '), parts[parts.length - 1]]
}

export function buildDepositXml(
  issue: CrossRefIssue, now: Date,
  depositorEmail: string, batchId = `pubflow-${randomUUID()}`,
): string {
  const ts = formatTimestamp(now)
  // A numbered issue keeps its cover year, which can differ from the day it
  // came out; month and day are then left out. Otherwise (special issues
  // without a number) the date is simply when it came out.
  const issueDate = issue.publishedAt ?? now
  const numbered  = issue.volume != null || issue.number != null
  const dateEl    = numbered && issue.year !== issueDate.getFullYear()
    ? `<year>${issue.year}</year>`
    : dateParts(issueDate)

  const issnEl   = issue.issn ? `  <issn media_type="electronic">${esc(issue.issn)}</issn>\n` : ''
  const volumeEl = issue.volume ? `    <journal_volume><volume>${issue.volume}</volume></journal_volume>\n` : ''
  const titleEl  = issue.title && (issue.isSpecial || !numbered)
    ? `        <titles><title>${esc(issue.title)}</title></titles>\n` : ''
  const issueEl  = issue.number ? `    <issue>${issue.number}</issue>\n` : ''

  const articleEls = issue.articles.map(art => {
    const pubD = art.pubDate
    const people: Person[] = [
      { first: art.firstName, last: art.lastName, orcid: art.orcid },
      ...art.coAuthors.map(co => {
        const [first, last] = splitName(co.name ?? '')
        return { first, last, orcid: co.orcid }
      }),
    ].filter(p => p.first.trim() || p.last.trim())
    const contributorsEl = people.length
      ? `    <contributors>\n${people.map((p, i) => personName(p, i === 0 ? 'first' : 'additional')).join('\n')}\n    </contributors>\n`
      : ''

    const crossmarkEl = art.updates
      ? `    <crossmark>
      <crossmark_policy>${esc(art.updates.policyDoi)}</crossmark_policy>
      <updates>
        <update type="${art.updates.type}" date="${pubD.getFullYear()}-${pad2(pubD.getMonth() + 1)}-${pad2(pubD.getDate())}">${esc(art.updates.doi)}</update>
      </updates>
    </crossmark>\n`
      : ''

    return `  <journal_article publication_type="full_text">
    <titles>
      <title>${esc(art.title)}</title>
    </titles>
${contributorsEl}    <publication_date media_type="online">${dateParts(pubD)}</publication_date>
${crossmarkEl}    <doi_data>
      <doi>${esc(art.doi)}</doi>
      <resource>${esc(art.resourceUrl)}</resource>
    </doi_data>
  </journal_article>`
  }).join('\n')

  return `<?xml version="1.0" encoding="UTF-8"?>
<doi_batch version="5.4.0"
  xmlns="http://www.crossref.org/schema/5.4.0"
  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
  xsi:schemaLocation="http://www.crossref.org/schema/5.4.0 https://www.crossref.org/schemas/crossref5.4.0.xsd">
  <head>
    <doi_batch_id>${esc(batchId)}</doi_batch_id>
    <timestamp>${ts}</timestamp>
    <depositor>
      <depositor_name>${esc(issue.journalTitle)}</depositor_name>
      <email_address>${esc(depositorEmail)}</email_address>
    </depositor>
    <registrant>${esc(issue.doiPrefix)}</registrant>
  </head>
  <body>
    <journal>
      <journal_metadata language="en">
        <full_title>${esc(issue.journalTitle)}</full_title>
${issnEl}      </journal_metadata>
      <journal_issue>
${titleEl}        <publication_date media_type="online">${dateEl}</publication_date>
${volumeEl}${issueEl}      </journal_issue>
${articleEls}
    </journal>
  </body>
</doi_batch>`
}

export async function depositToCrossRef(
  issue: CrossRefIssue,
  creds: CrossRefCredentials,
): Promise<{ queued: boolean; batchId: string; rawResponse: string }> {
  const now       = new Date()
  const batchId   = `pubflow-${randomUUID()}`
  const xml       = buildDepositXml(issue, now, creds.depositorEmail, batchId)

  const endpoint  = creds.testMode
    ? 'https://test.crossref.org/servlet/deposit'
    : 'https://doi.crossref.org/servlet/deposit'

  const form = new FormData()
  form.append('operation',    'doMDUpload')
  form.append('login_id',     creds.loginId)
  form.append('login_passwd', creds.loginPassword)
  form.append('fname', new Blob([xml], { type: 'application/xml' }), 'deposit.xml')

  const res         = await fetch(endpoint, { method: 'POST', body: form })
  const rawResponse = await res.text()

  const queued = res.ok && (
    rawResponse.includes('successfully') ||
    rawResponse.includes('queued') ||
    rawResponse.includes('received')
  )

  return { queued, batchId, rawResponse }
}
