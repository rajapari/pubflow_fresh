// Email templates (L5): one default per email, editable per organisation,
// publisher or journal. Shared by the worker (sends), the API (validates
// saved wording) and the web app (editor and live preview), so all three
// agree on the variables and on how a template renders.
//
// Template format, kept small on purpose so tenants can't inject HTML:
//   - a blank line starts a new paragraph; single line breaks stay
//   - "# " at the start of a paragraph makes it a heading
//   - **bold**
//   - [link text]({{someUrl}}) — links only to http(s) addresses
//   - {{variable}} — replaced by its value, always escaped
//   - a paragraph whose variables are all filled in is shown; a paragraph
//     using an empty variable is left out (e.g. "Reason: {{reason}}")
//   - list variables (marked as lists below) go on a line of their own
import { articleUrl } from './public-url.js'

export const EMAIL_TEMPLATE_KEYS = [
  'USER_INVITED',
  'SUBMISSION_RECEIVED', 'SUBMISSION_ACKNOWLEDGED', 'RETURNED_TO_AUTHOR', 'COMPLETENESS_REPORT', 'AUTHORSHIP_CONFIRMATION', 'COAUTHOR_ACCESS', 'SUBMISSION_WITHDRAWN',
  'REVIEW_INVITED', 'REVIEW_DECLINED', 'REVIEW_REMINDER', 'REVIEW_OVERDUE', 'REVIEW_SUBMITTED',
  'DECISION_MADE', 'REVISION_REQUESTED', 'REVISION_RECEIVED', 'REVISION_ACKNOWLEDGED',
  'COPYEDIT_READY', 'COPY_EDIT_ASSIGNED', 'COPYEDIT_SUBMITTED', 'AUTHOR_QUERIES', 'AUTHOR_QUERIES_ANSWERED',
  'MANUSCRIPT_VERSION_PROPOSED', 'MANUSCRIPT_VERSION_DECIDED',
  'ARTWORK_READY', 'ARTWORK_REPLACEMENT_REQUESTED', 'ARTWORK_REPLACED',
  'TYPESETTING_READY', 'OUTPUT_VALIDATION_ISSUES',
  'PROOF_READY', 'PROOF_CHANGES_REQUESTED', 'PROOF_APPROVED',
  'PUBLISHED', 'NOTICE_PUBLISHED',
  'ALERT_CONFIRM', 'ARTICLE_ALERT',
] as const
export type EmailTemplateKey = typeof EMAIL_TEMPLATE_KEYS[number]

export const EMAIL_STAGES = [
  'Accounts', 'Submission', 'Peer review', 'Decision', 'Copyediting', 'Artwork',
  'Typesetting', 'Proofs', 'Publication', 'Reader alerts',
] as const
export type EmailStage = typeof EMAIL_STAGES[number]

export type EmailVariable = { name: string; description: string; example: string }

export type EmailTemplateDef = {
  key: EmailTemplateKey
  stage: EmailStage
  label: string
  /** Who receives it, in plain words (shown in the editor). */
  recipients: string
  subject: string
  body: string
  variables: EmailVariable[]
  /** List variables: pre-built HTML lists, on a line of their own. */
  lists?: EmailVariable[]
}

export const SUBJECT_MAX = 250
export const BODY_MAX = 10_000

// Variables every email can use (filled in when the email is about an
// article or a journal; empty otherwise).
const COMMON: EmailVariable[] = [
  { name: 'journal', description: 'Journal title', example: 'Journal of Applied Botany' },
  { name: 'appUrl', description: 'Address of PubFlow', example: 'https://pubflow.example.org' },
]
const TITLE: EmailVariable = { name: 'title', description: 'Article title', example: 'Leaf growth under drought stress' }
const SUBMISSION_URL: EmailVariable = { name: 'submissionUrl', description: 'Link to the submission', example: 'https://pubflow.example.org/dashboard/submissions/123' }
const v = (name: string, description: string, example: string): EmailVariable => ({ name, description, example })

const list = (items: string[]) => `<ul>${items.map(i => `<li>${i}</li>`).join('')}</ul>`

function def(d: Omit<EmailTemplateDef, 'variables'> & { variables?: EmailVariable[] }): EmailTemplateDef {
  return { ...d, variables: [...COMMON, ...(d.variables ?? [])] }
}

export const EMAIL_TEMPLATES: Record<EmailTemplateKey, EmailTemplateDef> = {
  USER_INVITED: def({
    key: 'USER_INVITED', stage: 'Accounts', label: 'Invitation to join',
    recipients: 'A new team member',
    subject: 'You have been invited to PubFlow',
    body: `# Welcome to PubFlow

Hello {{firstName}},

You have been invited to join as **{{role}}**.

Check your inbox for a separate email to set your password, then sign in at:
[{{dashboardUrl}}]({{dashboardUrl}})

If you did not expect this invitation, you can safely ignore this email.`,
    variables: [v('firstName', 'First name', 'Priya'), v('role', 'Their role', 'Copy editor'), v('dashboardUrl', 'Link to sign in', 'https://pubflow.example.org/dashboard')],
  }),

  SUBMISSION_RECEIVED: def({
    key: 'SUBMISSION_RECEIVED', stage: 'Submission', label: 'New submission',
    recipients: 'Chief, section and managing editors (and guest editors of the special issue)',
    subject: 'New submission: {{title}}',
    body: `# New submission received

**{{title}}**

[View the submission →]({{submissionUrl}})`,
    variables: [TITLE, SUBMISSION_URL],
  }),
  SUBMISSION_ACKNOWLEDGED: def({
    key: 'SUBMISSION_ACKNOWLEDGED', stage: 'Submission', label: 'Submission received (to the author)',
    recipients: 'The author',
    subject: 'We have received your submission: {{title}}',
    body: `# Thank you for your submission

We have received **{{title}}** for **{{journal}}**. The editorial office will check it and let you know the next steps.

You can follow its progress at any time:
[View your submission →]({{submissionUrl}})`,
    variables: [TITLE, SUBMISSION_URL],
  }),
  RETURNED_TO_AUTHOR: def({
    key: 'RETURNED_TO_AUTHOR', stage: 'Submission', label: 'Returned to the author before review',
    recipients: 'The author',
    subject: 'Changes needed before review: {{title}}',
    body: `# Your submission needs some changes before review

The editorial office has returned **{{title}}** to you before sending it for review.

What needs to change: {{reason}}

Make the changes and submit it again. This doesn't count as a revision round.

[Open your submission →]({{submissionUrl}})`,
    variables: [TITLE, SUBMISSION_URL, v('reason', 'What the author needs to change', 'Please add the data availability statement and number the figures.')],
  }),
  COMPLETENESS_REPORT: def({
    key: 'COMPLETENESS_REPORT', stage: 'Submission', label: 'Submission incomplete',
    recipients: 'The author',
    subject: 'Action needed: your submission "{{title}}" is incomplete',
    body: `# Your submission needs attention

Our automated completeness check found problems with **{{title}}** that will delay editorial review:
{{problems}}

Also worth reviewing:
{{suggestions}}

[Fix your submission →]({{submissionUrl}})`,
    variables: [TITLE, SUBMISSION_URL],
    lists: [
      v('problems', 'Problems that must be fixed', list(['The manuscript has no abstract'])),
      v('suggestions', 'Smaller points worth checking', list(['Keywords: only 2 given, 4 to 6 expected'])),
    ],
  }),
  AUTHORSHIP_CONFIRMATION: def({
    key: 'AUTHORSHIP_CONFIRMATION', stage: 'Submission', label: 'Confirm authorship',
    recipients: 'Each co-author listed on a new submission',
    subject: 'Please confirm your authorship — {{title}}',
    body: `# Are you an author of this paper?

**{{authorName}}** has submitted **{{title}}** to **{{journal}}** and listed you as a co-author.

Please sign in to confirm (or decline) your authorship:
[{{coauthorUrl}}]({{coauthorUrl}})

If you don't have an account yet, reply to the editorial office and they'll invite you with this email address.`,
    variables: [TITLE, v('authorName', 'Submitting author', 'Dr Asha Menon'), v('coauthorUrl', 'Link to the co-authored papers page', 'https://pubflow.example.org/dashboard/coauthor')],
  }),
  COAUTHOR_ACCESS: def({
    key: 'COAUTHOR_ACCESS', stage: 'Submission', label: 'Co-author given access',
    recipients: 'The co-author',
    subject: 'You can now {{access}} a paper — {{title}}',
    body: `# You have been given access to a paper

**{{authorName}}** has given you {{access}} access to **{{title}}**, which lists you as a co-author.

[Open your co-authored papers →]({{coauthorUrl}})

If you don't have an account yet, reply to the editorial office and they'll invite you with this email address.`,
    variables: [TITLE, v('authorName', 'Corresponding author', 'Dr Asha Menon'), v('access', '"edit" or "view"', 'view'), v('coauthorUrl', 'Link to the co-authored papers page', 'https://pubflow.example.org/dashboard/coauthor')],
  }),
  SUBMISSION_WITHDRAWN: def({
    key: 'SUBMISSION_WITHDRAWN', stage: 'Submission', label: 'Submission withdrawn',
    recipients: 'Editors and reviewers of the paper',
    subject: 'Submission withdrawn: {{title}}',
    body: `# A submission has been withdrawn

**{{title}}** was withdrawn {{withdrawnBy}}.

**Reason:** {{reason}}

Any outstanding review for it has been cancelled — no further action is needed.`,
    variables: [TITLE, v('withdrawnBy', '"by its author" or "by the editorial office"', 'by its author'), v('reason', 'Reason given (may be empty)', 'Submitted elsewhere')],
  }),

  REVIEW_INVITED: def({
    key: 'REVIEW_INVITED', stage: 'Peer review', label: 'Review invitation',
    recipients: 'The invited reviewer',
    subject: 'Review invitation: {{title}}',
    body: `# You have been invited to review a manuscript

**{{title}}**

[View the invitation →]({{reviewsUrl}})`,
    variables: [TITLE, v('reviewsUrl', 'Link to the reviewer’s reviews page', 'https://pubflow.example.org/dashboard/reviews')],
  }),
  REVIEW_REMINDER: def({
    key: 'REVIEW_REMINDER', stage: 'Peer review', label: 'Review due soon',
    recipients: 'The reviewer',
    subject: 'Reminder: review due {{dueDate}} — {{title}}',
    body: `# Review due soon

A reminder that your review for **{{title}}** is due on **{{dueDate}}**.

[Submit your review →]({{reviewsUrl}})`,
    variables: [TITLE, v('dueDate', 'Due date', '20 December 2026'), v('reviewsUrl', 'Link to the reviewer’s reviews page', 'https://pubflow.example.org/dashboard/reviews')],
  }),
  REVIEW_OVERDUE: def({
    key: 'REVIEW_OVERDUE', stage: 'Peer review', label: 'Review overdue',
    recipients: 'The reviewer',
    subject: 'OVERDUE: review still pending — {{title}}',
    body: `# Review overdue

Your review for **{{title}}** was due on **{{dueDate}}** and is now overdue. Please submit as soon as possible.

[Submit your review →]({{reviewsUrl}})`,
    variables: [TITLE, v('dueDate', 'Due date', '20 December 2026'), v('reviewsUrl', 'Link to the reviewer’s reviews page', 'https://pubflow.example.org/dashboard/reviews')],
  }),
  REVIEW_DECLINED: def({
    key: 'REVIEW_DECLINED', stage: 'Peer review', label: 'Review invitation declined',
    recipients: 'Chief, section and managing editors (and guest editors of the special issue)',
    subject: 'Review declined: {{title}}',
    body: `# A reviewer has declined

**{{reviewerName}}** declined the invitation to review **{{title}}**.

Their reason: {{reason}}

You may want to invite another reviewer.

[View the submission →]({{submissionUrl}})`,
    variables: [TITLE, SUBMISSION_URL, v('reviewerName', 'The reviewer’s name', 'Carol Diaz'), v('reason', 'Their reason, if they gave one', 'Travelling until March')],
  }),

  REVIEW_SUBMITTED: def({
    key: 'REVIEW_SUBMITTED', stage: 'Peer review', label: 'Review completed',
    recipients: 'Chief, section and managing editors (and guest editors of the special issue)',
    subject: 'Review completed: {{title}}',
    body: `# A peer review has been submitted

**{{title}}** now has a new completed review.

[View the submission →]({{submissionUrl}})`,
    variables: [TITLE, SUBMISSION_URL],
  }),

  DECISION_MADE: def({
    key: 'DECISION_MADE', stage: 'Decision', label: 'Editorial decision',
    recipients: 'The author',
    subject: 'Editorial decision: {{decision}}',
    body: `# Decision on your submission

**{{title}}**

**Decision:** {{decision}}

{{letter}}

[View the decision →]({{submissionUrl}})`,
    variables: [TITLE, SUBMISSION_URL, v('decision', 'The decision', 'Minor revision'), v('letter', 'The editor’s letter, with the reviewers’ points', 'Dear Dr Rao,\nThank you for your submission…')],
  }),
  REVISION_REQUESTED: def({
    key: 'REVISION_REQUESTED', stage: 'Decision', label: 'Revision requested',
    recipients: 'The author',
    subject: 'Revision requested: {{title}}',
    body: `# Revision requested

The editor has asked for a revised version of **{{title}}**.

[Read the comments →]({{submissionUrl}})`,
    variables: [TITLE, SUBMISSION_URL],
  }),
  REVISION_RECEIVED: def({
    key: 'REVISION_RECEIVED', stage: 'Decision', label: 'Revised manuscript received',
    recipients: 'Chief, section and managing editors (and guest editors of the special issue)',
    subject: 'Revised manuscript received: {{title}}',
    body: `# A revised manuscript has been submitted

**{{title}}**

A comparison with the reviewed version and a check that every reviewer point was addressed are being prepared.

[View the submission →]({{submissionUrl}})`,
    variables: [TITLE, SUBMISSION_URL],
  }),

  REVISION_ACKNOWLEDGED: def({
    key: 'REVISION_ACKNOWLEDGED', stage: 'Decision', label: 'Revised manuscript received (to the author)',
    recipients: 'The author',
    subject: 'We have received your revised manuscript: {{title}}',
    body: `# Thank you for your revision

We have received the revised version of **{{title}}** for **{{journal}}**. The editors will review it and let you know their decision.

[View your submission →]({{submissionUrl}})`,
    variables: [TITLE, SUBMISSION_URL],
  }),

  COPYEDIT_READY: def({
    key: 'COPYEDIT_READY', stage: 'Copyediting', label: 'Ready for copyediting',
    recipients: 'Copy editors (a vendor’s copy editors only for the vendor’s journals)',
    subject: 'Ready for copyediting: {{title}}',
    body: `# A manuscript is waiting for copyediting

**{{title}}** has been accepted and is waiting for a copy editor to be assigned.

[Open copyediting →]({{copyeditingUrl}})`,
    variables: [TITLE, v('copyeditingUrl', 'Link to the copyediting page', 'https://pubflow.example.org/dashboard/copyediting')],
  }),
  COPY_EDIT_ASSIGNED: def({
    key: 'COPY_EDIT_ASSIGNED', stage: 'Copyediting', label: 'Copyediting assignment',
    recipients: 'The assigned copy editor',
    subject: 'Copyediting assignment: {{title}}',
    body: `# You have been assigned to copy edit a manuscript

**{{title}}**

Please send it back by {{dueDate}}.

[View the assignment →]({{copyeditingUrl}})`,
    variables: [TITLE,
      v('dueDate', 'When the edit is due (the paragraph is left out when there is no date)', '16 Dec 2026'),
      v('copyeditingUrl', 'Link to the copyediting page', 'https://pubflow.example.org/dashboard/copyediting')],
  }),
  COPYEDIT_SUBMITTED: def({
    key: 'COPYEDIT_SUBMITTED', stage: 'Copyediting', label: 'Copy edit submitted',
    recipients: "Production editors and the publisher's manager (else the editor-in-chief), and the copy editor's vendor managers",
    subject: 'Copy edit ready to approve: {{title}}',
    body: `# The copy edit is ready for your approval

{{copyEditorName}} has submitted the copyedited manuscript of **{{title}}**.

{{comments}}

[Open copyediting →]({{copyeditingUrl}})`,
    variables: [TITLE,
      v('copyEditorName', 'The copy editor', 'Cora Lee'),
      v('comments', "The copy editor's note (the paragraph is left out when there is none)", 'Two author questions are still open.'),
      v('copyeditingUrl', 'Link to the copyediting page', 'https://pubflow.example.org/dashboard/copyediting')],
  }),
  AUTHOR_QUERIES: def({
    key: 'AUTHOR_QUERIES', stage: 'Copyediting', label: 'Questions for the author',
    recipients: 'The author',
    subject: '{{reminderPrefix}}{{questions}} about your article "{{title}}"',
    body: `# The copy editor has {{questions}} for you

Your article **{{title}}** is being copyedited, and it can't move on until {{theyAre}} answered.

[Answer now →]({{queriesUrl}})`,
    variables: [
      TITLE,
      v('questions', '"a question" or "3 questions"', '2 questions'),
      v('theyAre', '"this is" or "these are"', 'these are'),
      v('reminderPrefix', '"Reminder: " on reminders, empty otherwise', ''),
      v('queriesUrl', 'Link to the questions', 'https://pubflow.example.org/dashboard/submissions/123#queries'),
    ],
  }),
  AUTHOR_QUERIES_ANSWERED: def({
    key: 'AUTHOR_QUERIES_ANSWERED', stage: 'Copyediting', label: 'Author has answered',
    recipients: 'The copy editor',
    subject: 'Author has answered: {{title}}',
    body: `# All your questions have been answered

**{{title}}**

[Open copyediting →]({{copyeditingUrl}})`,
    variables: [TITLE, v('copyeditingUrl', 'Link to the copyediting page', 'https://pubflow.example.org/dashboard/copyediting')],
  }),

  MANUSCRIPT_VERSION_PROPOSED: def({
    key: 'MANUSCRIPT_VERSION_PROPOSED', stage: 'Copyediting', label: 'Author proposes a new manuscript in production',
    recipients: "Production editors, and the publisher's manager",
    subject: 'New manuscript to approve: {{title}}',
    body: `# A new manuscript is waiting for your approval

**{{uploaderName}}** uploaded a new version of **{{title}}** ({{journal}}), which is in {{stage}}.

The manuscript in use stays as it is until a production editor or the publisher manager approves the new one.

[Review the new version →]({{submissionUrl}})`,
    variables: [TITLE, SUBMISSION_URL, v('uploaderName', 'Who uploaded it', 'Dr Asha Menon'), v('stage', 'The stage the work is at', 'copyediting')],
  }),
  MANUSCRIPT_VERSION_DECIDED: def({
    key: 'MANUSCRIPT_VERSION_DECIDED', stage: 'Copyediting', label: 'New manuscript approved or declined',
    recipients: 'Whoever uploaded the new version',
    subject: 'Your new manuscript was {{outcome}}: {{title}}',
    body: `# Your new manuscript was {{outcome}}

The new version you uploaded for **{{title}}** ({{journal}}) was {{outcome}} by the production team.

{{note}}

[Open the submission →]({{submissionUrl}})`,
    variables: [TITLE, SUBMISSION_URL, v('outcome', '"approved" or "declined"', 'approved'), v('note', "The production team's note, if any", 'Thank you, we will use this version.')],
  }),
  ARTWORK_REPLACEMENT_REQUESTED: def({
    key: 'ARTWORK_REPLACEMENT_REQUESTED', stage: 'Artwork', label: 'Replacement artwork requested',
    recipients: 'The author',
    subject: 'Please send a new version of {{figure}}: {{title}}',
    body: `# A figure needs replacing

The artwork editor has asked for a new version of **{{figure}}** in **{{title}}**.

Reason: {{reason}}

[Upload the replacement →]({{assetsUrl}})`,
    variables: [TITLE, v('figure', 'The figure’s label or file name', 'Figure 2'), v('reason', 'Why it needs replacing', 'The resolution is too low for print (150 dpi)'), v('assetsUrl', 'Link to the submission’s artwork page', 'https://pubflow.example.org/dashboard/submissions/123/assets')],
  }),
  ARTWORK_READY: def({
    key: 'ARTWORK_READY', stage: 'Artwork', label: 'Ready for artwork',
    recipients: 'Artwork editors (a vendor’s only for the vendor’s journals)',
    subject: 'Artwork ready for review: {{title}}',
    body: `# A manuscript has entered artwork processing

**{{title}}**

Automatic image checks are running on its figures. Review the results and approve or flag each file.

[Open artwork review →]({{artworkUrl}})`,
    variables: [TITLE, v('artworkUrl', 'Link to the artwork page', 'https://pubflow.example.org/dashboard/artwork')],
  }),

  ARTWORK_REPLACED: def({
    key: 'ARTWORK_REPLACED', stage: 'Artwork', label: 'Replacement artwork uploaded',
    recipients: 'Artwork editors (a vendor’s only for the vendor’s journals)',
    subject: 'Replacement uploaded: {{figure}}, {{title}}',
    body: `# A replacement file has been uploaded

The author has uploaded a new file for **{{figure}}** of **{{title}}**. The image checks run again; it is waiting for your review.

[Open artwork review →]({{artworkUrl}})`,
    variables: [TITLE,
      v('figure', 'The figure (its label, else its file name)', 'Figure 2'),
      v('artworkUrl', 'Link to the artwork page', 'https://pubflow.example.org/dashboard/artwork')],
  }),

  TYPESETTING_READY: def({
    key: 'TYPESETTING_READY', stage: 'Typesetting', label: 'Ready for typesetting',
    recipients: 'Typesetters (a vendor’s only for the vendor’s journals)',
    subject: 'Ready for typesetting: {{title}}',
    body: `# A manuscript has moved to typesetting

**{{title}}**

Choose the layout engine and template and generate the proof. If it came back from proof review, the corrections are listed on the proofing page.

[Open typesetting →]({{typesettingUrl}})`,
    variables: [TITLE, v('typesettingUrl', 'Link to the typesetting page', 'https://pubflow.example.org/dashboard/typesetting')],
  }),
  OUTPUT_VALIDATION_ISSUES: def({
    key: 'OUTPUT_VALIDATION_ISSUES', stage: 'Typesetting', label: 'XML or EPUB validation problems',
    recipients: 'Whoever generated the file, and production editors',
    subject: '{{outcome}}: {{format}} for "{{title}}"',
    body: `# {{headline}}

The {{format}} generated for **{{title}}** ({{journal}}) was checked against the journal's XML and EPUB rules.

**Errors** (must be fixed before publishing):
{{errors}}

**Warnings**{{warningsNote}}:
{{warnings}}

Fix the source or the layout template and generate the file again.

[Open typesetting →]({{typesettingUrl}})`,
    variables: [
      TITLE,
      v('format', '"JATS XML" or "EPUB"', 'JATS XML'),
      v('outcome', '"Validation failed" or "Validation warnings"', 'Validation failed'),
      v('headline', '"The file failed validation" or "The file passed with warnings"', 'The file failed validation'),
      v('warningsNote', 'Note when the journal does not publish with warnings', ' (this journal does not publish with warnings)'),
      v('typesettingUrl', 'Link to the typesetting page', 'https://pubflow.example.org/dashboard/typesetting'),
    ],
    lists: [
      v('errors', 'Errors found', list(['Missing article title'])),
      v('warnings', 'Warnings found', list(['No funding statement'])),
    ],
  }),

  PROOF_READY: def({
    key: 'PROOF_READY', stage: 'Proofs', label: 'Proof ready',
    recipients: 'The author, proofreaders and the chief editor',
    subject: 'Proof ready for review: {{title}}',
    body: `# The proof is ready for review

**{{title}}**

[Review the proof →]({{submissionUrl}})`,
    variables: [TITLE, SUBMISSION_URL],
  }),
  PROOF_CHANGES_REQUESTED: def({
    key: 'PROOF_CHANGES_REQUESTED', stage: 'Proofs', label: 'Proof corrections being made',
    recipients: 'The author',
    subject: 'Corrections are being made to your proof: {{title}}',
    body: `# Your proof is being corrected

The proof of **{{title}}** has gone back to typesetting with the corrections asked for. You'll get a new proof to check.

[View your article →]({{submissionUrl}})`,
    variables: [TITLE, SUBMISSION_URL],
  }),
  PROOF_APPROVED: def({
    key: 'PROOF_APPROVED', stage: 'Proofs', label: 'Proof approved',
    recipients: 'Chief and production editors',
    subject: 'Proof approved, ready to publish: {{title}}',
    body: `# The proof has been approved

**{{title}}** is ready to be published or added to an issue.

[View the submission →]({{submissionUrl}})`,
    variables: [TITLE, SUBMISSION_URL],
  }),

  PUBLISHED: def({
    key: 'PUBLISHED', stage: 'Publication', label: 'Article published',
    recipients: 'The author',
    subject: 'Your article has been published',
    body: `# Congratulations!

**{{title}}** is now published in {{journal}}.

DOI: {{doi}}

[Read it online →]({{articleUrl}})`,
    variables: [TITLE,
      v('doi', 'The DOI (the paragraph is left out when there is none)', '10.1234/pubflow.2026.1'),
      v('articleUrl', "Link to the article's public page", 'https://pubflow.example.org/press/articles/10.1234/pubflow.2026.1')],
  }),
  NOTICE_PUBLISHED: def({
    key: 'NOTICE_PUBLISHED', stage: 'Publication', label: 'Correction or retraction published',
    recipients: 'The authors and the editors',
    subject: '{{noticeKind}}: {{articleTitle}}',
    body: `# {{noticeKind}} published

{{journal}} has published this notice about **{{articleTitle}}**:

**{{noticeTitle}}**
{{noticeBody}}

[View the article →]({{articleUrl}})`,
    variables: [
      v('noticeKind', 'Correction, Expression of concern or Retraction', 'Correction'),
      v('articleTitle', 'Title of the article it concerns', 'Leaf growth under drought stress'),
      v('noticeTitle', 'Title of the notice', 'Correction to Figure 2'),
      v('noticeBody', 'Text of the notice', 'The y-axis label of Figure 2 was wrong.'),
      v('articleUrl', 'Link to the article (may be empty)', 'https://pubflow.example.org/acme/articles/10.1234/abc'),
    ],
  }),

  ALERT_CONFIRM: def({
    key: 'ALERT_CONFIRM', stage: 'Reader alerts', label: 'Confirm article alerts',
    recipients: 'A reader who signed up for alerts',
    subject: 'Confirm: new articles from {{journal}}',
    body: `# Confirm your article alerts

Someone asked for new articles from **{{journal}}** to be sent to this address.

[Yes, send them →]({{confirmUrl}})

If it wasn't you, ignore this email and you won't hear from us again.`,
    variables: [v('confirmUrl', 'Link to confirm', 'https://pubflow.example.org/alerts?action=confirm&token=abc')],
  }),
  ARTICLE_ALERT: def({
    key: 'ARTICLE_ALERT', stage: 'Reader alerts', label: 'New articles alert',
    recipients: 'Readers subscribed to the journal',
    subject: 'New in {{journal}}: {{firstArticle}}',
    body: `# {{journal}}

New articles:
{{articles}}

And {{more}} more.

Corrections and retractions:
{{notices}}

You asked for these emails. [Stop them]({{unsubscribeUrl}}).`,
    variables: [
      v('firstArticle', 'Title of the first new article', 'Leaf growth under drought stress'),
      v('more', 'Number of new articles not listed (empty when none)', '3'),
      v('unsubscribeUrl', 'Link to stop the alerts', 'https://pubflow.example.org/alerts?action=unsubscribe&token=abc'),
    ],
    lists: [
      v('articles', 'New articles with authors and links', list(['<a href="https://pubflow.example.org/a">Leaf growth under drought stress</a><br>A. Menon, R. Iyer'])),
      v('notices', 'New corrections and retractions', list(['Correction: <a href="https://pubflow.example.org/b">Soil carbon in paddy fields</a>'])),
    ],
  }),
}

// ── Rendering ────────────────────────────────────────────

const VAR = /\{\{\s*([a-zA-Z][a-zA-Z0-9]*)\s*\}\}/g

export function escapeHtml(v: unknown): string {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export type EmailValues = { vars: Record<string, string>; lists: Record<string, string> }

const isHttp = (u: string) => /^https?:\/\/[^\s]+$/i.test(u)

function inline(text: string, values: EmailValues): string {
  let s = escapeHtml(text)
  s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (_m, label: string, url: string) => {
    const one = /^\{\{\s*([a-zA-Z][a-zA-Z0-9]*)\s*\}\}$/.exec(url)
    const href = one ? (values.vars[one[1]!] ?? '') : url.replace(/&amp;/g, '&')
    if (!isHttp(href)) return label
    return `<a href="${escapeHtml(href)}">${label}</a>`
  })
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
  return s.replace(VAR, (_m, n: string) => escapeHtml(values.vars[n] ?? '').replace(/\r?\n/g, '<br>'))
}

/** Variable names used in a piece of template text. */
export function templateVariableNames(text: string): string[] {
  return [...new Set([...text.matchAll(VAR)].map(m => m[1]!))]
}

/** Problems with edited wording, in plain words; empty when it can be saved. */
export function validateEmailTemplate(key: EmailTemplateKey, subject: string, body: string): string[] {
  const def = EMAIL_TEMPLATES[key]
  const known = new Set(def.variables.map(x => x.name))
  const lists = new Set((def.lists ?? []).map(x => x.name))
  const problems: string[] = []
  if (!subject.trim()) problems.push('The subject is empty.')
  if (subject.length > SUBJECT_MAX) problems.push(`The subject is longer than ${SUBJECT_MAX} characters.`)
  if (/[\r\n]/.test(subject)) problems.push('The subject must be one line.')
  if (!body.trim()) problems.push('The message is empty.')
  if (body.length > BODY_MAX) problems.push(`The message is longer than ${BODY_MAX} characters.`)
  for (const n of templateVariableNames(subject)) {
    if (lists.has(n)) problems.push(`{{${n}}} is a list and can't go in the subject.`)
    else if (!known.has(n)) problems.push(`{{${n}}} is not a variable of this email.`)
  }
  for (const n of templateVariableNames(body)) {
    if (!known.has(n) && !lists.has(n)) problems.push(`{{${n}}} is not a variable of this email.`)
  }
  for (const line of body.split(/\r?\n/)) {
    for (const n of templateVariableNames(line)) {
      if (lists.has(n) && line.trim().replace(VAR, '').trim() !== '') {
        problems.push(`{{${n}}} is a list and must be on a line of its own.`)
      }
    }
  }
  return [...new Set(problems)]
}

/** Renders a subject and body with the given values. */
export function renderEmailTemplate(subject: string, body: string, values: EmailValues): { subject: string; html: string } {
  const filled = (n: string) => !!(values.lists[n] ?? values.vars[n])
  const outSubject = subject
    .replace(VAR, (_m, n: string) => values.vars[n] ?? '')
    .replace(/\s+/g, ' ').trim().slice(0, SUBJECT_MAX)

  const html: string[] = []
  for (const para of body.replace(/\r\n?/g, '\n').split(/\n[ \t]*\n/)) {
    const lines = para.split('\n').map(l => l.trim()).filter(Boolean)
    if (!lines.length) continue
    if (!templateVariableNames(para).every(filled)) continue
    if (lines.length === 1 && /^#\s+/.test(lines[0]!)) {
      html.push(`<h2>${inline(lines[0]!.replace(/^#\s+/, ''), values)}</h2>`)
      continue
    }
    let text: string[] = []
    const flush = () => { if (text.length) html.push(`<p>${text.join('<br>')}</p>`); text = [] }
    for (const line of lines) {
      const only = /^\{\{\s*([a-zA-Z][a-zA-Z0-9]*)\s*\}\}$/.exec(line)
      if (only && values.lists[only[1]!] !== undefined) { flush(); html.push(values.lists[only[1]!]!) }
      else text.push(inline(line, values))
    }
    flush()
  }
  return { subject: outSubject, html: html.join('\n') }
}

/** Sample values for previews. */
export function exampleValues(key: EmailTemplateKey): EmailValues {
  const def = EMAIL_TEMPLATES[key]
  return {
    vars: Object.fromEntries(def.variables.map(x => [x.name, x.example])),
    lists: Object.fromEntries((def.lists ?? []).map(x => [x.name, x.example])),
  }
}

// ── From a notification job to template values ───────────

const NOTICE_NAME: Record<string, string> = {
  CORRECTION: 'Correction', EXPRESSION_OF_CONCERN: 'Expression of concern', RETRACTION: 'Retraction',
}

/** Which template a job uses (a review reminder past its date is the overdue one). */
export function emailTemplateFor(template: string, data: Record<string, unknown>): EmailTemplateKey | null {
  if (template === 'REVIEW_REMINDER' && data['isOverdue'] === true) return 'REVIEW_OVERDUE'
  return (EMAIL_TEMPLATE_KEYS as readonly string[]).includes(template) ? template as EmailTemplateKey : null
}

/** "2026-12-16" (or a full ISO time) as "16 Dec 2026"; anything else as given. */
export function humanDate(s: string): string {
  if (!/^\d{4}-\d{2}-\d{2}(T|$)/.test(s)) return s
  const d = new Date(s)
  return isNaN(d.getTime()) ? s : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
}

const words = (s: unknown) => {
  const t = String(s ?? '').replace(/_/g, ' ').toLowerCase().trim()
  return t ? t[0]!.toUpperCase() + t.slice(1) : ''
}

/** Values for one email, from the job's data. `journal` and `title` fill
 *  in what the job itself didn't carry (looked up by the worker). */
export function emailValues(
  key: EmailTemplateKey,
  data: Record<string, unknown>,
  ctx: { appUrl: string; journal?: string | null; title?: string | null },
): EmailValues {
  const app = ctx.appUrl.replace(/\/+$/, '')
  const str = (k: string) => (data[k] === undefined || data[k] === null ? '' : String(data[k]))
  const sid = str('submissionId')
  const submissionUrl = sid ? `${app}/dashboard/submissions/${encodeURIComponent(sid)}` : ''
  const alertLink = (action: string) => `${app}/alerts?action=${action}&token=${encodeURIComponent(str('token'))}`
  const vars: Record<string, string> = {
    journal: str('journal') || (ctx.journal ?? ''),
    appUrl: app,
    title: str('title') || (ctx.title ?? ''),
    submissionUrl,
    dashboardUrl: `${app}/dashboard`,
    reviewsUrl: `${app}/dashboard/reviews`,
    copyeditingUrl: `${app}/dashboard/copyediting`,
    artworkUrl: `${app}/dashboard/artwork`,
    typesettingUrl: `${app}/dashboard/typesetting`,
    coauthorUrl: `${app}/dashboard/coauthor`,
  }
  const lists: Record<string, string> = {}
  const esc = escapeHtml

  switch (key) {
    case 'USER_INVITED':
      vars['firstName'] = str('firstName')
      vars['role'] = words(data['role'])
      break
    case 'COMPLETENESS_REPORT': {
      const fails = Array.isArray(data['fails']) ? data['fails'] as unknown[] : []
      const warns = Array.isArray(data['warns']) ? data['warns'] as unknown[] : []
      lists['problems'] = fails.length ? list(fails.map(f => `<strong>${esc(f)}</strong>`)) : ''
      lists['suggestions'] = warns.length ? list(warns.map(w => esc(w))) : ''
      break
    }
    case 'AUTHORSHIP_CONFIRMATION':
      vars['authorName'] = str('authorName')
      break
    case 'MANUSCRIPT_VERSION_PROPOSED':
      vars['uploaderName'] = str('uploaderName')
      vars['stage'] = words(data['stage']).toLowerCase()
      break
    case 'MANUSCRIPT_VERSION_DECIDED':
      vars['outcome'] = data['approved'] === true ? 'approved' : 'declined'
      vars['note'] = str('note')
      break
    case 'COAUTHOR_ACCESS':
      vars['authorName'] = str('authorName')
      vars['access'] = data['level'] === 'EDIT' ? 'edit' : 'view'
      break
    case 'SUBMISSION_WITHDRAWN':
      vars['withdrawnBy'] = data['byAuthor'] === false ? 'by the editorial office' : 'by its author'
      vars['reason'] = str('reason')
      break
    case 'REVIEW_REMINDER':
    case 'REVIEW_OVERDUE':
      vars['dueDate'] = humanDate(str('dueDate'))
      break
    case 'COPY_EDIT_ASSIGNED':
      vars['dueDate'] = data['dueDate'] ? humanDate(str('dueDate')) : ''
      break
    case 'COPYEDIT_SUBMITTED':
      vars['copyEditorName'] = str('copyEditorName') || 'The copy editor'
      vars['comments'] = str('comments')
      break
    case 'RETURNED_TO_AUTHOR':
      vars['reason'] = str('reason')
      break
    case 'REVIEW_DECLINED':
      vars['reviewerName'] = str('reviewerName') || 'A reviewer'
      vars['reason'] = str('reason')
      break
    case 'PUBLISHED':
      vars['doi'] = str('doi')
      vars['articleUrl'] = str('tenantSlug') && sid ? articleUrl(app, str('tenantSlug'), { id: sid, doi: str('doi') || null }) : ''
      break
    case 'ARTWORK_REPLACED':
      vars['figure'] = str('figure') || 'a figure'
      break
    case 'ARTWORK_REPLACEMENT_REQUESTED':
      vars['figure'] = str('figure') || 'a figure'
      vars['reason'] = str('reason')
      vars['assetsUrl'] = submissionUrl ? `${submissionUrl}/assets` : ''
      break
    case 'DECISION_MADE':
      vars['decision'] = words(data['decision'])
      vars['letter'] = str('letter')
      break
    case 'AUTHOR_QUERIES': {
      const n = Number(data['count']) || 1
      vars['questions'] = n === 1 ? 'a question' : `${n} questions`
      vars['theyAre'] = n === 1 ? 'this is' : 'these are'
      vars['reminderPrefix'] = data['reminder'] ? 'Reminder: ' : ''
      vars['queriesUrl'] = submissionUrl ? `${submissionUrl}#queries` : ''
      break
    }
    case 'OUTPUT_VALIDATION_ISSUES': {
      const issues = Array.isArray(data['issues']) ? data['issues'] as { level?: string; message?: string }[] : []
      const failed = data['status'] === 'fail'
      vars['format'] = str('format')
      vars['outcome'] = failed ? 'Validation failed' : 'Validation warnings'
      vars['headline'] = failed ? 'The file failed validation' : 'The file passed with warnings'
      vars['warningsNote'] = data['warningsBlock'] ? ' (this journal does not publish with warnings)' : ''
      const errs = issues.filter(i => i.level === 'error')
      const warns = issues.filter(i => i.level !== 'error')
      lists['errors'] = errs.length ? list(errs.map(i => esc(i.message))) : ''
      lists['warnings'] = warns.length ? list(warns.map(i => esc(i.message))) : ''
      break
    }
    case 'NOTICE_PUBLISHED':
      vars['noticeKind'] = NOTICE_NAME[str('noticeType')] ?? 'Notice'
      vars['articleTitle'] = str('articleTitle')
      vars['noticeTitle'] = str('title')
      vars['noticeBody'] = str('body')
      vars['articleUrl'] = str('url')
      break
    case 'ALERT_CONFIRM':
      vars['confirmUrl'] = alertLink('confirm')
      break
    case 'ARTICLE_ALERT': {
      const articles = (Array.isArray(data['articles']) ? data['articles'] : []) as { title: string; authors: string; url: string }[]
      const notices = (Array.isArray(data['notices']) ? data['notices'] : []) as { type: string; article: string; url: string }[]
      const more = Number(data['more']) || 0
      vars['firstArticle'] = articles[0]?.title ?? 'updates'
      vars['more'] = more ? String(more) : ''
      vars['unsubscribeUrl'] = alertLink('unsubscribe')
      lists['articles'] = articles.length
        ? list(articles.map(a => `${isHttp(a.url) ? `<a href="${esc(a.url)}">${esc(a.title)}</a>` : esc(a.title)}<br>${esc(a.authors)}`))
        : ''
      lists['notices'] = notices.length
        ? list(notices.map(n => `${esc(NOTICE_NAME[n.type] ?? 'Notice')}: ${isHttp(n.url) ? `<a href="${esc(n.url)}">${esc(n.article)}</a>` : esc(n.article)}`))
        : ''
      break
    }
    default:
      break
  }
  return { vars, lists }
}
