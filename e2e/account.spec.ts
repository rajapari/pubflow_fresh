import { test, expect, type Page } from '@playwright/test'

const PASSWORD = 'Editor@Demo2025!'

async function signIn(page: Page) {
  await page.goto('/login')
  await page.getByRole('button', { name: /sign in/i }).click()
  await page.waitForURL('**/realms/pubflow/protocol/openid-connect/**', { timeout: 15_000 })
  await page.locator('input[name="username"]').fill('editor@demo-journal.local')
  await page.locator('input[name="password"]').fill(PASSWORD)
  await page.locator('#kc-login, button[type="submit"], input[type="submit"]').first().click()
  await page.waitForURL('**/dashboard', { timeout: 20_000 })
  await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible({ timeout: 20_000 })
}

test('the password can be changed from the profile page', async ({ page }) => {
  test.setTimeout(90_000)
  await signIn(page)
  await page.goto('/dashboard/profile')
  await page.getByRole('button', { name: 'Change Password' }).click()
  await page.waitForURL('**/realms/pubflow/**', { timeout: 20_000 })
  // To the same one, so the demo login keeps working.
  await page.locator('input[name="password-new"]').fill(PASSWORD)
  await page.locator('input[name="password-confirm"]').fill(PASSWORD)
  await page.locator('button[type="submit"], input[type="submit"]').first().click()
  await page.waitForURL('**/dashboard/profile*', { timeout: 30_000 })
  await expect(page.getByText('Password changed')).toBeVisible({ timeout: 15_000 })
})

test('backing out of a password change returns to the profile page', async ({ page }) => {
  test.setTimeout(90_000)
  await signIn(page)
  await page.goto('/dashboard/profile')
  await page.getByRole('button', { name: 'Change Password' }).click()
  await page.locator('[name="cancel-aia"]').click({ timeout: 20_000 })
  await page.waitForURL('**/dashboard/profile', { timeout: 30_000 })
  await expect(page.getByText('Password changed')).toHaveCount(0)
})

test('a file is uploaded as the type chosen', async ({ page }) => {
  test.setTimeout(90_000)
  await signIn(page)
  const asked: string[] = []
  await page.route('**/api/trpc/**', async route => {
    const req = route.request()
    if (!req.url().includes('asset.getUploadUrl')) return route.continue()
    asked.push(req.postData() ?? '')
    return route.abort() // nothing is really uploaded
  })
  await page.goto('/dashboard/submissions/00000000-0000-4000-8000-000000000000/assets')
  const pick = (type: RegExp) => page.getByRole('group', { name: 'Asset type' }).getByRole('button', { name: type })
  const file = page.locator('input[type="file"]')
  await expect(pick(/Figure/)).toHaveAttribute('aria-pressed', 'true', { timeout: 30_000 })

  await pick(/Supplementary/).click()
  await expect(pick(/Supplementary/)).toHaveAttribute('aria-pressed', 'true')
  await file.setInputFiles({ name: 'data.csv', mimeType: 'text/csv', buffer: Buffer.from('a,b') })
  await expect(page.getByText('data.csv').first()).toBeVisible()
  // A spreadsheet can't be a table image: switching lets go of it.
  await pick(/Table/).click()
  await expect(page.getByText('data.csv')).toHaveCount(0)

  await file.setInputFiles({ name: 'table.png', mimeType: 'image/png', buffer: Buffer.from('x') })
  await page.getByRole('button', { name: /^upload(?! asset)/i }).last().click()
  await expect.poll(() => asked.join()).toContain('"assetType":"TABLE"')
})
