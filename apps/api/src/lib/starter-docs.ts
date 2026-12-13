// Starter documents for the online editor (X4). A journal article opens
// blank, as it always has; a book proposal, a book, a chapter, a reference
// entry and a volume's front matter open with the headings to write under.
// Headings use Word's built-in styles (Title, Heading 1, Heading 2) so the
// conversion pipeline reads the structure.
import type { StarterDocument } from '@pubflow/types'

export type StarterParagraph = { style: 'Title' | 'Heading1' | 'Heading2' | 'Normal'; text: string }

const title = (text: string): StarterParagraph => ({ style: 'Title', text })
const h1 = (text: string): StarterParagraph => ({ style: 'Heading1', text })
const h2 = (text: string): StarterParagraph => ({ style: 'Heading2', text })
const note = (text: string): StarterParagraph => ({ style: 'Normal', text: `[${text}]` })

export function starterParagraphs(kind: StarterDocument, workTitle: string): StarterParagraph[] {
  switch (kind) {
    case 'blank':
      return []
    case 'proposal':
      return [
        title(workTitle),
        h1('Summary'), note('What the book is about and why it matters, in a page or less'),
        h1('Author'), note('Who you are and why you are the person to write it'),
        h1('Planned contents'), note('One line or a short paragraph per chapter'),
        h1('Readership and market'), note('Who will read it, courses it suits, competing titles and how this one differs'),
        h1('Length and schedule'), note('Expected words, figures and tables, and when you can deliver the manuscript'),
        h1('Sample chapter'), note('A chapter or extract, if you have one'),
      ]
    case 'fiction-proposal':
      return [
        title(workTitle),
        h1('Pitch'), note('The book in two or three sentences'),
        h1('Synopsis'), note('The whole story, including the ending, in one or two pages'),
        h1('About the author'), note('Previous writing, prizes, what draws you to this story'),
        h1('Comparable titles'), note('Two or three recent books readers of this one also enjoy'),
        h1('Length'), note('Approximate word count, and whether the manuscript is complete'),
        h1('Opening chapters'), note('The first chapters, as they will appear in the book'),
      ]
    case 'volume-proposal':
      return [
        title(workTitle),
        h1('Summary'), note('What the collection covers and why it is needed now'),
        h1('Editors'), note('Who is editing it and their part in the field'),
        h1('Planned contents and contributors'), note('Each chapter, entry or volume with its intended contributor and whether they have agreed'),
        h1('Readership and market'), note('Who will read it and the titles it competes with'),
        h1('Length and schedule'), note('Expected length, deadlines for contributors and for delivery'),
      ]
    case 'book':
      return [
        title(workTitle),
        h1('Contents'), note('The editor fills this in from the chapter headings'),
        h1('Preface'), note('Optional'),
        h1('Chapter 1'), h2('Section heading'), note('Start writing here. Use Heading 1 for each chapter and Heading 2 for its sections'),
        h1('Chapter 2'),
        h1('Bibliography'),
      ]
    case 'chapter':
      return [
        title(workTitle),
        note('Author name, affiliation, ORCID'),
        h1('Abstract'), note('150 to 250 words'),
        h1('Keywords'),
        h1('Introduction'), note('Start writing here. Use Heading 1 for sections and Heading 2 for subsections'),
        h1('References'),
      ]
    case 'entry':
      return [
        title(workTitle),
        note('Contributor name and affiliation'),
        h1('Summary'), note('A definition or short summary in a sentence or two'),
        h1('Entry'), note('The body of the entry'),
        h1('See also'), note('Related entries in this work'),
        h1('Further reading'),
      ]
    case 'front-matter':
      return [
        title(workTitle),
        h1('Contents'), note('The editor fills this in as parts are accepted'),
        h1('List of contributors'),
        h1('Preface'),
        h1('Introduction'), note('The editors’ introduction to the collection'),
      ]
  }
}

const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** word/document.xml body paragraphs for a starter outline. */
export function starterBodyXml(paras: StarterParagraph[]): string {
  return paras.map(p => {
    const ppr = p.style === 'Normal' ? '' : `<w:pPr><w:pStyle w:val="${p.style}"/></w:pPr>`
    const rpr = p.style === 'Normal' ? '<w:rPr><w:i/><w:color w:val="808080"/></w:rPr>' : ''
    return `<w:p>${ppr}<w:r>${rpr}<w:t xml:space="preserve">${esc(p.text)}</w:t></w:r></w:p>`
  }).join('')
}

/** Styles for the headings (Word's built-in ids, so they map on export). */
export const STARTER_STYLES_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
  '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:pPr><w:spacing w:after="160"/></w:pPr><w:rPr><w:sz w:val="24"/></w:rPr></w:style>' +
  '<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:pPr><w:spacing w:after="240"/></w:pPr><w:rPr><w:b/><w:sz w:val="48"/></w:rPr></w:style>' +
  '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="360" w:after="120"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style>' +
  '<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="80"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:sz w:val="28"/></w:rPr></w:style>' +
  '</w:styles>'
