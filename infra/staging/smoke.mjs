// `pnpm staging test`: checks staging the way a browser would, through its
// public addresses, including a real sign-in. Runs inside the API container,
// where those addresses always resolve.
const { APP_URL, API_URL, MINIO_USE_SSL, MINIO_ENDPOINT, MINIO_PORT, SEED_PASSWORD, REALM_URL } = process.env
const FILES_URL = `${MINIO_USE_SSL === 'true' ? 'https' : 'http'}://${MINIO_ENDPOINT}:${MINIO_PORT}`

let failed = 0
async function check(name, fn) {
  try {
    const note = await fn()
    console.log(`  ok    ${name}${note ? ` (${note})` : ''}`)
  } catch (err) {
    failed++
    console.log(`  FAIL  ${name}: ${err.message}${err.cause ? ` (${err.cause.message ?? err.cause})` : ''}`)
  }
}
const expect = (cond, message) => { if (!cond) throw new Error(message) }

// A minimal browser: follows redirects and keeps cookies per host.
function browser() {
  const jar = new Map()
  return async function go(url, init = {}) {
    for (let hop = 0; hop < 10; hop++) {
      const host = new URL(url).host
      const cookies = jar.get(host) ?? new Map()
      jar.set(host, cookies)
      const res = await fetch(url, {
        ...init,
        redirect: 'manual',
        signal: AbortSignal.timeout(20000),
        headers: { ...init.headers, cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; ') },
      })
      for (const line of res.headers.getSetCookie()) {
        const [pair] = line.split(';')
        const at = pair.indexOf('=')
        if (/max-age=0/i.test(line)) cookies.delete(pair.slice(0, at))
        else cookies.set(pair.slice(0, at), pair.slice(at + 1))
      }
      const next = res.headers.get('location')
      if (!next || res.status < 300 || res.status > 399) return { res, url, text: await res.text() }
      url = new URL(next, url).href
      init = {}
    }
    throw new Error('too many redirects')
  }
}

async function openSignIn(go) {
  const form = await go(`${APP_URL}/api/auth/login`)
  const action = form.text.match(/<form[^>]*action="([^"]+)"/)?.[1]?.replace(/&amp;/g, '&')
  expect(action, `no sign-in form at ${form.url} (${form.res.status})`)
  return (username, password) => go(action, { method: 'POST', body: new URLSearchParams({ username, password }) })
}
async function signIn(go, email) {
  const submit = await openSignIn(go)
  const done = await submit(email, SEED_PASSWORD)
  expect(done.url.startsWith(`${APP_URL}/dashboard`), `ended at ${done.url} (${done.res.status})`)
}
async function query(go, path, input = {}) {
  const { res, text } = await go(`${APP_URL}/api/trpc/${path}?input=${encodeURIComponent(JSON.stringify(input))}`)
  expect(res.ok, `${path} answered ${res.status}: ${text.slice(0, 200)}`)
  return JSON.parse(text).result.data
}

await check('API is healthy', async () => {
  const res = await fetch(`${API_URL}/health`)
  const body = await res.json()
  expect(res.ok, JSON.stringify(body.services))
})

await check('Home page loads, with its styles and scripts', async () => {
  const res = await fetch(`${APP_URL}/`)
  expect(res.ok, `page answered ${res.status}`)
  const assets = [...new Set((await res.text()).match(/\/_next\/static\/[^"'\\ ]+\.(?:css|js)/g) ?? [])]
  expect(assets.length, 'the page names no styles or scripts')
  for (const a of assets) {
    const r = await fetch(APP_URL + a)
    expect(r.ok, `${a} answered ${r.status}`)
  }
  return `${assets.length} files`
})

await check('Search engines are told to stay out', async () => {
  const res = await fetch(`${APP_URL}/`)
  expect(/noindex/.test(res.headers.get('x-robots-tag') ?? ''), 'no X-Robots-Tag header')
})

await check('Stored files are private', async () => {
  const res = await fetch(`${FILES_URL}/pubflow-files/`)
  expect(res.status === 403, `expected 403, got ${res.status}`)
})

await check('Author signs in and sees their own account', async () => {
  const go = browser()
  await signIn(go, 'author@demo-journal.local')
  const me = await query(go, 'user.me')
  expect(me.role === 'AUTHOR', `role is ${me.role}`)
})

await check('Editor signs in and lists submissions', async () => {
  const go = browser()
  await signIn(go, 'editor@demo-journal.local')
  await query(go, 'submission.list')
})

await check('A wrong password is refused', async () => {
  const submit = await openSignIn(browser())
  const { url } = await submit('reviewer@demo-journal.local', 'wrong')
  expect(!url.startsWith(APP_URL), 'it signed in')
})

await check('The development-only password client is absent', async () => {
  const res = await fetch(`${REALM_URL}/protocol/openid-connect/token`, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'password', client_id: 'pubflow-test-cli', client_secret: 'pubflow-test-cli-secret-local-dev-only',
      username: 'author@demo-journal.local', password: SEED_PASSWORD,
    }),
  })
  expect(res.status === 401, `expected 401, got ${res.status}`)
})

const converters = Object.entries(process.env).filter(([k]) => k.endsWith('_SERVICE_URL') || k === 'LANGUAGETOOL_URL')
for (const [key, url] of converters) {
  const name = key.replace(/(_SERVICE)?_URL$/, '').toLowerCase()
  await check(`${name} answers`, async () => {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) })
    expect(res.status < 500, `answered ${res.status}`)
  })
}

console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed')
process.exit(failed ? 1 : 0)
