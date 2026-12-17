import { test, expect, type Page } from '@playwright/test'

// W1: the workspace shell in a real browser, for the demo logins that have
// files to work on. Each opens their task list, then their first task in
// the shell: left, the work's files at their level; centre, the editor for
// the file; right, the queries, (for staff) bot reports and history. What
// each role may do is proven per stage by apps/api/test/workspace.test.ts;
// this checks the pages themselves work.

async function signIn(page: Page, email: string, password: string) {
  await page.goto('/login')
  await page.getByRole('button', { name: /sign in/i }).click()
  await page.waitForURL('**/realms/pubflow/protocol/openid-connect/**', { timeout: 15_000 })
  await page.locator('#username, input[name="username"]').fill(email)
  await page.locator('#password, input[name="password"]').fill(password)
  await page.locator('#kc-login, button[type="submit"], input[type="submit"]').first().click()
  await page.waitForURL('**/dashboard', { timeout: 20_000 })
}

const LOGINS: Array<[label: string, email: string, password: string, staff: boolean]> = [
  ['editor-in-chief', 'editor@demo-journal.local', 'Editor@Demo2025!', true],
  ['author', 'author@demo-journal.local', 'Author@Demo2025!', false],
  ['copy editor', 'copyeditor@demo-journal.local', 'CopyEditor@Demo2025!', false],
  ['typesetter', 'typesetter@demo-journal.local', 'Typesetter@Demo2025!', false],
  ['production editor', 'production@demo-journal.local', 'Production@Demo2025!', true],
]

for (const [label, email, password, staff] of LOGINS) {
  test(`the ${label} opens their first task in the workspace`, async ({ page }) => {
    test.setTimeout(90_000)
    const errors: string[] = []
    page.on('pageerror', e => errors.push(e.message))
    await signIn(page, email, password)
    await page.getByRole('link', { name: 'Workspace', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Workspace', exact: true })).toBeVisible({ timeout: 30_000 })
    const list = page.locator('main ul').first()
    const empty = page.getByText('Nothing waits for you at the moment.')
    await expect(list.or(empty)).toBeVisible({ timeout: 30_000 })
    if (await empty.isVisible()) test.skip(true, `the ${label} has no tasks in this database`)

    await list.locator('a').first().click()
    await page.waitForURL('**/dashboard/workspace/**', { timeout: 30_000 })
    await expect(page.getByText('This work')).toBeVisible({ timeout: 30_000 })
    // The editor's bar names the file, its editor and the level.
    await expect(page.locator('section').getByText(/^in the /)).toBeVisible({ timeout: 30_000 })
    await expect(page.locator('section .border-amber-200')).toHaveCount(0)
    // The right panel.
    await expect(page.getByRole('button', { name: 'Queries' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Bot reports' })).toHaveCount(staff ? 1 : 0)
    await page.getByRole('button', { name: 'History' }).click()
    await expect(page.getByText(/stage history on the submission page/)).toBeVisible()
    expect(errors).toEqual([])
  })
}
