// UI test round 4 (2026-12-19): the style check judges only prose
// (OBS-11), a proof insertion keeps its anchor (OBS-21), and the two bots
// that count figures no longer contradict each other (OBS-13).
import { describe, it, expect } from 'vitest'
import { maskNonProse, proseFindings } from '../src/processors/copyedit.js'
import { correctionEdit } from '../src/processors/correction.js'
import { floatQueries } from '../src/processors/author-queries.js'

const finding = (text: string, word: string, issueType = 'misspelling') => {
  const offset = text.indexOf(word)
  return { offset, length: word.length, rule: { issueType } }
}

describe('style check sees only prose (OBS-11)', () => {
  const text = [
    'Kharif rice was sown early. The Kharif season ends in October.',
    '',
    'The error term $\\varepsilon_i$ is normal, and $$y = \\beta x$$ holds.',
    '',
    '| Season | Yield |',
    '|--------|------:|',
    '| Kharif | 4.2   |',
    '',
    '![Yield](figures/fig01.png){#fig:1}',
    'Teh results are clear.',
  ].join('\n')
  const { text: prose, masked } = maskNonProse(text)

  it('blanks maths, tables and link targets but keeps every offset', () => {
    expect(prose).toHaveLength(text.length)
    expect(prose).not.toContain('varepsilon')
    expect(prose).not.toContain('|')
    expect(prose).not.toContain('fig01.png')
    expect(prose.split('\n')).toHaveLength(text.split('\n').length)
    expect(prose).toContain('Teh results are clear.')
  })

  it('drops findings on blanked text and on a term the author repeats, keeps real ones', () => {
    const kept = proseFindings(text, masked, [
      finding(text, 'Kharif'),                       // a season, used three times
      finding(text, 'varepsilon'),                   // maths
      { offset: text.indexOf('|--------|'), length: 3, rule: { issueType: 'whitespace' } },
      finding(text, 'Teh'),                          // a real typo
    ])
    expect(kept.map(m => text.slice(m.offset, m.offset + m.length))).toEqual(['Teh'])
  })
})

describe('proof insertions keep their anchor (OBS-21)', () => {
  it('inserts after the anchor text, exactly as typed', () => {
    expect(correctionEdit({ kind: 'INSERT', targetText: 'Methods', newText: ' and Materials' }))
      .toEqual({ target: 'Methods', replacement: 'Methods and Materials' })
  })
  it('an insertion with nowhere to go is left for a person', () => {
    expect(correctionEdit({ kind: 'INSERT', targetText: null, newText: 'x' })).toHaveProperty('manual')
    expect(correctionEdit({ kind: 'MOVE', targetText: 'a', newText: 'b' })).toHaveProperty('manual')
  })
  it('replacements and deletions are unchanged', () => {
    expect(correctionEdit({ kind: 'REPLACE', targetText: 'a', newText: 'b' })).toEqual({ target: 'a', replacement: 'b' })
    expect(correctionEdit({ kind: 'DELETE', targetText: 'a', newText: null })).toEqual({ target: 'a', replacement: '' })
  })
})

describe('figure only captioned (OBS-13)', () => {
  it('the query bot asks where it is cited', () => {
    const q = floatQueries([
      { text: 'Rainwater harvesting raised yields.', style: 'Normal' },
      { text: 'Figure 1. Mean yield by season for harvesting and control farms.', style: 'Caption' },
    ])
    expect(q.map(x => x.question)).toEqual([expect.stringMatching(/^Figure 1 is never mentioned/)])
  })
})
