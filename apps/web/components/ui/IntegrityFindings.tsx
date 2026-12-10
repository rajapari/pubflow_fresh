'use client'

// What integrity screening found, for editors. Every line is a reason to
// look, not a verdict.
import Link from 'next/link'

type Finding = { text: string; note?: string }
type ImageFinding = {
  kind: 'repeated' | 'copied-area' | 'edited' | 'generated' | 'other-paper'
  name: string; other?: string; how?: string; software?: string; submissionId?: string
  area?: { from: { x: number; y: number }; to: { x: number; y: number } }
}

const TEXT_GROUPS: Array<[string, string, string]> = [
  ['hiddenInstructions', 'Hidden text, or instructions aimed at AI reviewers', 'text-red-600'],
  ['chatbot', 'Phrases a chatbot leaves behind', 'text-red-600'],
  ['tortured', 'Odd wording typical of paraphrasing software', 'text-amber-700'],
]
const READING: Record<string, string> = {
  unlikely: 'no particular signs', possible: 'some signs', likely: 'several signs',
}

function imageLine(i: ImageFinding) {
  switch (i.kind) {
    case 'repeated': return <>{i.name} and {i.other} look like the same picture{i.how && i.how !== 'same' ? ` (${i.how}°)` : ''}.</>
    case 'copied-area': return <>{i.name}: an area about {i.area?.from.x}% across and {i.area?.from.y}% down also appears {i.area?.to.x}% across and {i.area?.to.y}% down.</>
    case 'generated': return <>{i.name} appears to come from an image generator ({i.software}).</>
    case 'edited': return <>{i.name} was saved by {i.software}. Common, and only worth asking about with other signs.</>
    case 'other-paper': return <>{i.name} looks the same as a picture in <Link className="text-blue-600 hover:underline" href={`/dashboard/submissions/${i.submissionId}`}>another submission</Link>.</>
  }
}

export function IntegrityFindings({ report }: { report: any }) {
  const text = report.text ?? {}
  const images = (report.images ?? []) as ImageFinding[]
  return (
    <div className="mt-1.5 space-y-1.5 text-xs text-gray-600">
      <p>{report.picturesChecked} picture{report.picturesChecked === 1 ? '' : 's'} checked.</p>
      {TEXT_GROUPS.filter(([k]) => text[k]?.length > 0).map(([k, label, tone]) => (
        <details key={k}>
          <summary className={`cursor-pointer font-medium ${tone}`}>{label} ({text[k].length})</summary>
          <ul className="mt-1 space-y-1 border-l-2 border-gray-100 pl-2">
            {text[k].map((f: Finding, n: number) => (
              <li key={n}><p className="break-words">“{f.text}”</p>{f.note && <p className="text-gray-500">{f.note}</p>}</li>
            ))}
          </ul>
        </details>
      ))}
      {images.map((i, n) => (
        <p key={n} className={i.kind === 'edited' ? '' : i.kind === 'other-paper' || i.kind === 'generated' ? 'text-red-600' : 'text-amber-700'}>{imageLine(i)}</p>
      ))}
      {text.aiStatement && <p><span className="font-medium">The authors&apos; statement on AI use:</span> “{text.aiStatement}”</p>}
      {text.aiReading && (
        <details>
          <summary className="cursor-pointer"><span className="font-medium">Reads as machine-written:</span> {READING[text.aiReading.impression]}</summary>
          <p className="mt-1">{text.aiReading.reason}</p>
          {text.aiReading.examples?.map((e: string, n: number) => <p key={n} className="text-gray-500">“{e}”</p>)}
          <p className="mt-1 text-gray-500">An impression only. No tool can tell reliably, so never act on this alone.</p>
        </details>
      )}
      {report.notes?.map((n: string) => <p key={n} className="text-gray-500">{n}</p>)}
    </div>
  )
}
