# Language test sets and golden files (X6)

Six language sets run through the real Pandoc, LaTeX and XML validation
services on every CI run. Each one has an article and a short book:

| Set | Language | Script | Direction |
|-----|----------|--------|-----------|
| `en` | English | Latin | left to right |
| `ta` | Tamil | Tamil | left to right |
| `hi` | Hindi | Devanagari | left to right |
| `ar` | Arabic | Arabic | right to left |
| `ur` | Urdu | Arabic (Nastaliq style expected) | right to left |
| `id` | Indonesian | Latin | left to right |

## What is in a set

`languages/<code>/`:

- `article.md`: headings, a footnote, a numbered list, a table, a quotation,
  a term in another script and the language's own digits;
- `book.md`: an introduction and two chapters;
- `set.json`: the article's and the book's metadata (title, people,
  abstract, keywords, journal or ISBN, licence and `language`).

The texts were written for testing, not by native speakers. Have a native
speaker check a set before relying on it for anything beyond regression
testing.

## What is compared

`expected/<code>/`, for `article` and `book`:

| File | Made by |
|------|---------|
| `*.xml` | Pandoc `/master`: the JATS 1.3 article or BITS 2.1 book |
| `*.validation.json` | xmlvalidate `/validate`, including the official DTDs |
| `*.tex` | the worker's `convertToLatex` (same preamble as production) |
| `*.pdf.json` | a fingerprint of the compiled PDF: pages, page sizes, fonts and the text of each page |
| `*.pdf` | the reference PDF itself, for people to look at (not compared byte for byte, since every compile stamps a new date) |

`expected/tools.json` records the versions that made them: Pandoc, LuaLaTeX,
the TeX Live and font packages, the DTD set, lxml, PyMuPDF and the
content-master tool. A version change alone fails the check.

The masters must also stay valid against their DTD; that is checked on every
run, whatever the approved files say.

## Running

Needs the `pandoc`, `latex` and `xmlvalidate` containers (`pnpm docker:dev:tools`)
and Python with `pip install -r apps/worker/test/golden/requirements.txt`.

```sh
pnpm test:golden       # check: fails on any difference
pnpm golden:approve    # rewrite expected/ from this run
```

After a failed check, the run's own outputs are in `actual/` (ignored by git;
in CI, the `golden-actual` artifact). Compare them with `expected/`.

## Approving a change

A change to a golden file is approved by committing it. Run
`pnpm golden:approve`, look at the diff of `expected/` (and open any
changed reference PDF), and commit it with the change that caused it. The
reviewer of the pull request sees exactly what moved. CI never rewrites the
files.

Expected reasons for a change: a new Pandoc, TeX Live or font package in a
service image, a change to the master builder (`services/pandoc/content.py`)
or to the LaTeX preamble (`apps/worker/src/lib/latex-source.ts`).

## Known flaws recorded as they are

The golden files record today's output, flaws included. Fixing complex-script
and right-to-left typesetting is G3, which changes these files through the
same approval. See the X6 note in the roadmap for the list found when the
files were first made.
