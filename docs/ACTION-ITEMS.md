# PubFlow — Action Items

**As of 2026-12-11.** Replaces the 2026-07-19 list. Since then, the workflow has been through several rounds of browser testing and fixes: login/SSO, uploads, versioning, artwork QA, proof review, labels, and citation tags. The fixes are pushed to master and CI is green.

Status key: ✅ done · 🟡 partly done · ⏳ open · ⏸ on hold by decision · ❓ needs your confirmation

---

## 1. Previous list compared with today

| # (old) | Item | Then | Now |
|---|---|---|---|
| 1 | Activate AI bots | Dev key live; prod key needs `ANTHROPIC_API_KEY_PROD` repo secret | ❓ Dev key is still set. I couldn't confirm the repo secret because the `gh` CLI isn't logged in on this machine. Check under GitHub → Settings → Secrets. |
| 2 | Similarity (Copyleaks) | Login and submit verified; webhook leg unverified | ⏳ Unchanged. The callback still needs a public URL: a tunnel or a real deployment, with `COPYLEAKS_SANDBOX=true`. |
| 3 | DOAJ / Portico / CLOCKSS memberships | Not started | ⏳ Unchanged. All three env vars are unset. The deposit adapters themselves aren't built either (see §4). |
| 4.1 | Crossref | Credentials needed | ⏳ `CROSSREF_LOGIN_ID` is unset and `CROSSREF_TEST_MODE=true`. |
| 4.2 | PubMed Central | Agreement needed | ⏳ `PMC_FTP_HOST` is unset. |
| 4.3 | Lulu POD | Keys needed | ⏳ `LULU_CLIENT_KEY` is unset. |
| 4.4 | Stripe live | Keys needed | ⏳ `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` are still placeholders, so APC invoicing has never reached the real Stripe API. |
| 4.5 | Production SMTP | Replace Mailpit | ⏳ `SMTP_HOST` is still localhost, so no real email is delivered. |
| 5 | Go-live deployment | Not started | 🟡 Pre-go-live audit done (2026-11-07): Docker boot, Keycloak self-heal, migrations hook, health checks. Still open: `infra/helm/values.yaml` has `CHANGEME` hosts, no cluster exists, and the Helm first-install hook fix hasn't been tested on a real cluster. |
| 6.1 | Style profiles per journal | Screens built | 🟡 **Screens built 2026-12-09:** journal page › Production Setup lets editors create profiles (style manual, reference style, house rules), per journal or for all journals, and pick the default. **You** still need to set one up for each journal; until then the copyedit bot uses built-in in-house style. |
| 6.2 | IDML templates | Screens built | 🟡 **Upload screen built 2026-12-09** (same tab): upload IDML or a LaTeX `.cls`, watch the conversion, choose the default per engine. The 4 templates in the dev DB are test leftovers, not real layouts. **You** still need the publishers' IDML/`.cls` files for each journal. Fixed along the way: making a Scribus template the default no longer clears the LaTeX default, and a `.tex` document uploaded as a template now fails with advice instead of breaking typesetting. |
| 6.3 | Reviewer affiliations | Screens built | 🟡 **Built 2026-12-09:** affiliation on the invite form and editable in Settings › Team Members. The Assign Reviewer dialog now shows ranked suggestions, and assignment enforces conflicts: author, co-author or a duplicate open invitation is refused; a shared institution with the author **or a co-author** is a warning the editor confirms. **You** still need to fill in the 3 reviewers' affiliations. |
| 6.4 | Review AI drafts before use | Working practice | Unchanged. This is a standing rule, not a task. |
| 6.5 | Publisher production setup | New 2026-12-09 | 🟡 **Built 2026-12-09:** a new **Production Editor** role, and a **Publishers** page where production editors, chief editors and admins set each publisher's colour/CMYK and ICC profile, artwork dpi and formats, trim size and bleed, PDF preflight rules, JATS tag set and XML/EPUB validation strictness, licences and copyright holder, body fonts, layout templates, copyediting style, logos, author kits and ICC files. Journals inherit and can customise any section; issues can have their own cover. Since 6.1 and 6.2 are now production setup, section editors can see style profiles and templates but no longer change them. **You** still need to create the real publishers, attach their journals and enter each one's specs. |
| 6.6 | Publishing roles | New 2026-12-09 | 🟡 **Built 2026-12-09:** Managing Editor, Guest Editor (special issues), vendor organisations with their own PM/copyeditor/typesetter/QC scoped to assigned journals, Research Integrity Officer (reports + correction/concern/retraction notices on the public article), co-author confirm/decline, Finance (waivers, institutional agreements applied at invoicing, journal APCs), Marketing (promo kits, journal descriptions) and Board Member (statistics). Demo logins are in `docs/bots-architecture.md`. Closed on the way: section editors could reach ACCEPTED/REJECTED via the plain status move without the chief's decision; any author could open any manuscript; readers could list all submissions; every user could list every colleague's email. **You** still need to invite the real people and set up the real vendors. Not built: image-integrity checks (the integrity page shows screening and similarity only), notifying editors when a co-author declines (it shows on the submission and its timeline). |
| 7.1 | APC model | Done | ✅ Built. Still needs a live Stripe test (4.4). |
| 7.2 | Compliance bots | Done | ✅ |
| 7.3 | Social auto-posting | Drafts only | ⏸ Unchanged. The promo kit produces drafts; nothing is posted automatically. |
| 8 | Staging environment | Built 2026-12-10 | 🟡 Runs on this machine, separate from development: `pnpm staging up`, see `docs/staging-environment.md`. Not yet on a server, which Copyleaks (item 2) needs because it calls back to a public address. |
| — | Known untested paths | 4 listed | 🟡 DOCX→PDF typesetting now works and is tested. Still untested: live AI behaviour, Scribus end to end, live similarity and archival. |

---

## 2. Fixes still open in the existing workflow

Found by reading the code against the workflow; none of these is fixed yet.

| Priority | Issue | Effect | Where |
|---|---|---|---|
| ✅ Fixed 2026-12-08 | ~~**XML/EPUB validation doesn't gate publishing.**~~ Issue publishing now refuses while an article's newest JATS XML or EPUB failed validation or hasn't finished it. The generic status change can't publish either. | | |
| ✅ Fixed 2026-12-08 | ~~**No way to withdraw a submission.**~~ There's now a Withdraw button on the submission page for the author or the editor-in-chief, any time before acceptance. Open reviews are cancelled, and editors and reviewers are emailed. | | |
| ✅ Fixed 2026-12-09 | ~~**Double-blind review only hides names in the app.**~~ Reviewers on double-blind journals now get an anonymized copy made by the Anonymizer, and never the original. The author is also hidden in the submission data, list, history and statements. Found and fixed at the same time, for every journal: authors could see their reviewers' names, and anyone in the tenant could read any paper's reviews, including confidential notes. | | |
| ✅ Fixed 2026-12-10 | ~~**Copyediting work was thrown away.**~~ Approving a copy edit now adds the edited file as the next manuscript version, which artwork and typesetting use. Edited files must be .docx, .odt, .tex, .md, .txt, .zip or .7z. A browser-editor tab left open from an older version can no longer overwrite the newer one. Papers published before this fix still carry the uncopyedited text. | | |
| ✅ Fixed 2026-12-10 | ~~**Vendor staff could see editorial and peer-review data.**~~ They now see only papers in production (Accepted to Approved) in their journals, with no reviews, decisions, editorial reports or editorial history. Issue contents are closed to them too. Fixed with it: authors and in-house production staff received reviewers' names and confidential notes in the submission data. | | |
| Medium | Old binary Word (.doc) and 7-Zip manuscripts can't be anonymized automatically. On double-blind journals an editor has to upload the anonymized copy. Supplementary files aren't anonymized, but reviewers can't download them either. | An extra manual step for those formats. | `services/preflight/anonymize.py` |
| ✅ Fixed 2026-12-09 | ~~**The public journal pages leaked private data.**~~ The unauthenticated portal returned the whole tenant settings row (Crossref, PMC and Lulu credentials) and the Stripe customer id. Article pages returned whole submission rows, including screening, similarity, rebuttal and APC reports and co-authors' email addresses. Every portal query now selects only public fields. | | |
| ✅ Fixed 2026-12-09 | ~~PDF preflight never recognised RGB images whose colour space is an indirect reference (how PyMuPDF and many tools write them).~~ | | |
| ✅ Fixed 2026-12-08 | ~~Artwork editors are emailed using the **copy-edit assignment** template.~~ They now get their own "Artwork ready for review" email. | | |
| ✅ Fixed 2026-12-11 | ~~SVG and EPS figures got no quality check.~~ They are now checked and converted to PDF. | | |
| ✅ Fixed 2026-12-10 | ~~**Login tokens kept in `localStorage`.**~~ Tokens are now in cookies that page scripts can't read. Sign-in, renewal and sign-out run on the web server, and the browser reaches the API through `/api/trpc`. Everyone has to sign in once more after the update. | | |
| ✅ Fixed 2026-12-10 | ~~**API errors returned stack traces.**~~ Never sent now, in any environment, and unexpected failures show a plain message. The full error goes to the server log. All three Docker images set `NODE_ENV=production`. | | |
| ✅ Fixed 2026-12-10 | ~~**Authors could get the bot reports.**~~ Screening, similarity, rebuttal and compliance reports, and bot entries in the paper's history, no longer reach authors or reviewers, or an editor on their own paper. Authors still see their APC invoice. | | |
| ✅ Fixed 2026-12-10 | ~~**The image-check bot overrode people.**~~ It never approves a file now: a pass waits for a person. Once someone approves a file or asks for a revision, the bot only updates its measurements. **Expect more files waiting on Artwork Review.** | | |
| ✅ Fixed 2026-12-10 | ~~**No alt text was drafted.**~~ The bot sent PNG previews labelled as JPEG, and the AI refused them. Fixed; it also works for TIFF now. Drafts show on Artwork Review, marked for checking. | | |
| ✅ Fixed 2026-12-10 | ~~**Vendor project managers couldn't assign proofreaders.**~~ The proof review page left their role out. | | |
| ✅ Fixed 2026-12-10 | ~~**The copyediting style report was never shown.**~~ It's on the copy edit page, with a button to run it again. | | |
| ✅ Fixed 2026-12-10 | ~~**Supplementary files were missing from public articles.**~~ Approved ones are listed there for download. | | |
| ✅ Fixed 2026-12-10 | ~~**An issue could be published only once.**~~ Papers approved later can be added to a published issue and published. Each article keeps its own publication date. A special issue's call stays open after its first articles come out, until the deadline or until an editor closes it. | | |
| ✅ Fixed 2026-12-10 | ~~**Interface fixes from the demo run.**~~ Confirmations before an integrity notice, a copy edit approval or approving a file with warnings; "No access" instead of empty lists; readable labels and dates; no regenerating a published article's files. The similarity check says "Not set up" when it has no public address to receive results. | | |
| ✅ Fixed 2026-12-10 | ~~**Any editor could withdraw an author's paper.**~~ Only the author and the editor-in-chief (and super admins) can now. | | |
| Low | The promo kit's SEO tags use the **submission** date as the publication date and don't put authors in "Last, First" form. They don't match the portal's own tags, fixed 2026-12-08. | Unused today. Wrong if anyone uses them. | `apps/worker/src/processors/marketing.ts` (`buildSeoTags`) |
| Low | The output-format list includes `WEASYPRINT` (engine), `BIBTEX` and `JSON_LD`, which can't actually be produced from the UI. | Dead options in the data model. | `schema.prisma`, typesetting |
| Low | `docs/bots-architecture.md` roadmap table is out of date: Phase C/D still show 🔜 for things that are built. `PUBFLOW_AGENT_SPEC.md` still says "Phase 1 complete, 2–4 pending". | Misleading for anyone onboarding. | docs |

**Please retest in the browser** (I verified these with API tests only, not by clicking through):
- Artwork Review: reasons shown; approving supplementary files.
- The typesetting warning, which now includes supplementary files.
- The proof-review assign dialog and the decision confirmations.
- The copy editor's note and filename.
- Labels and date formats.

**New working practice:** supplementary files (data, code, documents) now stay "not reviewed yet" until an editor approves them on Artwork Review. Moving to Typesetting warns until they're approved.

---

## 3. On hold (deliberately deferred)

| Item | Why it's on hold | What unblocks it |
|---|---|---|
| Fake publisher/journal catalog cleanup (38/94 rows, 2 tenants) in dev DB | Your decision: keep it until dev/testing is finished | You say testing is done |
| Social auto-posting | Drafts only by design | Platform API credentials + your explicit approval |
| Copyleaks shareable report (PDF/link) | Skipped for v1; the score and matched sources are enough | A real need for linkable reports |
| Archival deposits (DOAJ/Portico/CLOCKSS) | Untested deposits to real archives were judged unacceptable | Memberships + credentials (item 3) |
| Search (Meilisearch) | Container exists (`search` profile) but isn't wired into the app; portal/list search uses the database | Decide whether full-text search is needed for launch |
| Production cluster test of Helm | No Kubernetes on this machine | A staging cluster |

---

## 4. Scope items not yet built

Compared against `PUBFLOW_AGENT_SPEC.md` (product spec) and the bot catalog in `docs/bots-architecture.md`. The bots are all built; the product-spec items are still open.

### From the product spec
| Item | Spec section | Status |
|---|---|---|
| In-browser image editing (miniPaint) on Artwork | 3.1 | ⏳ Not built |
| Penpot cover/template design integration | Stack | ⏳ Container only; no app integration |
| IngramSpark print-on-demand (alongside Lulu) | 4.1 | ⏳ Not built (Lulu only) |
| WeasyPrint engine | 5 (enum) | ⏳ Enum value only |
| Book-specific structure (chapters, edited volumes, per-chapter DOIs/ISBN) | 1 ("journals **and book publishers**") | ❓ Books are handled as one submission each, with no chapter model. Decide whether books need more for launch. |

### From the bot catalog
| Stage | Bot | Value | Status |
|---|---|---|---|
| Intake | Metadata Extraction (GROBID) | Auto-fill title/authors/refs | ✅ Built 2026-12-11. Reads the manuscript directly and offers the result to the author; no GROBID server needed. |
| Intake | Reference Validator (Crossref lookups) | Catch broken/fake references | ✅ Built 2026-12-11. On the submission page. Also finds retracted references. |
| Peer review | Anonymizer | Real double-blind review | ✅ Built 2026-12-09 |
| Peer review | Review Quality | Flag thin reviews | ✅ Built 2026-12-11. Editors only. |
| Copyedit | Reference Styler (CSL) | Re-format references to journal style | ✅ Built 2026-12-11. On the copyediting page. |
| Copyedit | Author Query bot | Structured queries at copyedit (proof stage already has them) | ✅ Built 2026-12-11. Author answers in the app, with reminders. |
| Artwork | **Vector Converter** (EPS/SVG) | Closes the unchecked-vector gap in §2 | ✅ Built 2026-12-11. |
| Artwork | Figure Permissions Checker | Third-party figure rights | ✅ Built 2026-12-11. |
| Typesetting | Pagination QA (overfull boxes, widows) | Catch layout faults before proof | ✅ Built 2026-12-11. On Typesetting. Advice only. |
| POD | Cover/Spine bot | Spine width from page count | ✅ Built 2026-12-11. Open an issue on the journal page. The cover is not sent to Lulu automatically. |
| Marketing | Newsletter/alerts | Email new articles to subscribers | ✅ Built 2026-12-11. Sign-up on the public journal and article pages. Needs real SMTP (4.5). |
| Marketing | Lay summary + social drafts | — | ✅ Inside the promo kit. |
| Marketing | SEO/Scholar meta | — | ✅ Portal citation tags complete (2026-12-08) |
| Integrity | AI-content & image-manipulation checks | Research-integrity screening | ✅ Built 2026-12-11. Image and text checks. Nothing guesses whether AI wrote a paper: such detectors are unreliable. |
| Post-publication | Errata, retractions, Crossmark | Needed once articles are live | ✅ Built 2026-12-11. Notices email the authors and chief editors. Sending them to Crossref needs its login (4.1) and `CROSSMARK_POLICY_DOI`. |
| Accessibility | WCAG / PDF-UA checks | Accessibility compliance of outputs | ✅ Built 2026-12-11. On Typesetting: the machine-checkable part, advice only. |

---

## 5. Suggested order

1. ~~**Workflow fixes:** XML/EPUB publish gate, withdraw flow, artwork-editor email template~~ — done 2026-12-08.
2. ~~**Anonymizer**~~ — done 2026-12-09.
3. ~~**Editorial setup in the app:** style profiles, reviewer affiliations, default templates (items 6.1–6.3)~~ — screens done 2026-12-09; entering each journal's real data is yours.
3a. ~~**Publisher production setup** (item 6.5)~~ — built 2026-12-09; creating publishers and entering their specs is yours.
4. **Staging environment** (item 8): running locally since 2026-12-10. Putting it on a server also lets you verify Copyleaks (item 2) and Stripe test mode (4.4).
5. **Go-live credentials and deployment** (items 4 and 5).
6. ~~Remaining scope bots~~ — all built 2026-12-11.
