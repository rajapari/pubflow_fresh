import { defineConfig } from 'vitest/config'

// X6 language golden files (test/golden). Needs the pandoc, latex and
// xmlvalidate services and Python with PyMuPDF; no database, Redis or MinIO.
//   vitest run -c vitest.golden.config.ts                 check
//   vitest run -c vitest.golden.config.ts --mode approve  rewrite test/golden/expected
export default defineConfig(({ mode }) => ({
  test: {
    include: ['test/golden/**/*.golden.ts'],
    testTimeout: 600_000,
    hookTimeout: 60_000,
    pool: 'forks',
    poolOptions: { forks: { singleFork: true } },
    env: { GOLDEN_APPROVE: mode === 'approve' ? '1' : '' },
  },
}))
