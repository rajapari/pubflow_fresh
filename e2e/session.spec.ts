import { test, expect, type Page } from '@playwright/test'

// Login tokens live in HttpOnly cookies: nothing a page script can read.

async function signIn(page: Page) {
  await page.goto('/login')
  await page.getByRole('button', { name: /sign in/i }).click()
  await page.waitForURL('**/realms/pubflow/protocol/openid-connect/**', { timeout: 15_000 })
  await page.locator('#username, input[name="username"]').fill('editor@demo-journal.local')
  await page.locator('#password, input[name="password"]').fill('Editor@Demo2025!')
  await page.locator('#kc-login, button[type="submit"], input[type="submit"]').first().click()
  await page.waitForURL('**/dashboard', { timeout: 20_000 })
  await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible({ timeout: 20_000 })
}

test('page scripts cannot read the login tokens, even leftovers from an older version', async ({ page, context }) => {
  await page.goto('/login')
  await page.evaluate(() => {
    localStorage.setItem('pubflow_token', 'old'); localStorage.setItem('pubflow_refresh_token', 'old')
    document.cookie = 'pubflow_token=old; path=/'
  })
  await signIn(page)

  const visible = await page.evaluate(() => JSON.stringify([document.cookie, { ...localStorage }, { ...sessionStorage }]))
  expect(visible).not.toMatch(/pubflow_token|pubflow_session|pubflow_refresh|eyJ/)
  const cookies = await context.cookies('http://localhost:3000')
  for (const name of ['pubflow_session', 'pubflow_refresh'])
    expect(cookies.find(c => c.name === name)).toMatchObject({ httpOnly: true, sameSite: 'Lax' })
  expect(cookies.find(c => c.name === 'pubflow_login')).toBeUndefined()
})

test('an expired access token is renewed without signing in again', async ({ page, context }) => {
  await signIn(page)
  await context.clearCookies({ name: 'pubflow_session' })
  await page.goto('/dashboard/submissions')
  await expect(page.getByRole('heading', { name: /submissions/i }).first()).toBeVisible({ timeout: 20_000 })
  expect((await context.cookies('http://localhost:3000')).some(c => c.name === 'pubflow_session')).toBe(true)
})

test('signing out ends the Keycloak session too', async ({ page, context }) => {
  await signIn(page)
  const res = await page.evaluate(async () => (await fetch('/api/auth/logout', { method: 'POST' })).json())
  expect(res.url).toBe('/')
  expect((await context.cookies('http://localhost:3000')).filter(c => c.name.startsWith('pubflow_'))).toEqual([])
  await page.goto('/dashboard')
  await expect(page).toHaveURL(/\/login/)
  await page.getByRole('button', { name: /sign in/i }).click()
  await expect(page.locator('input[name="password"]')).toBeVisible({ timeout: 15_000 })
})

test('another website cannot act with the signed-in cookies', async ({ page, context }) => {
  await signIn(page)
  const post = (headers: Record<string, string>) =>
    context.request.post('/api/trpc/user.updateProfile', { headers: { 'content-type': 'application/json', ...headers }, data: {} })
  expect((await post({ origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' })).status()).toBe(403)
  expect((await post({ origin: 'https://evil.example' })).status()).toBe(403)
  expect((await post({})).status()).toBe(403)
})

test('a forged sign-in return is refused', async ({ page }) => {
  await page.goto('/auth/callback?code=forged&state=forged')
  await expect(page).toHaveURL(/\/login\?error/)
  await expect(page.getByText('Sign-in did not finish')).toBeVisible()
})

test('errors from the API carry no stack trace', async ({ request }) => {
  const body = await (await request.get('/api/trpc/user.me')).text()
  expect(body).toContain('UNAUTHORIZED')
  expect(body).not.toMatch(/"stack"|\.ts:\d/)
})
