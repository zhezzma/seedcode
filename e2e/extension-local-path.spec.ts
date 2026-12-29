import { test, expect } from './fixtures'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

test('install a server-local archive from the extension market', async ({ page, stack, isMobile }, testInfo) => {
    const dir = join(stack.workspaceDir, 'archive-fixture')
    const pkg = join(dir, 'package')
    mkdirSync(pkg, { recursive: true })
    const id = 'server-path-e2e'
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: id, version: '1.0.0', pi: { id, name: 'Server Path Fixture', extensions: ['./index.cjs'] } }))
    writeFileSync(join(pkg, 'index.cjs'), 'module.exports = { activate() { return {}; } };')
    const archive = join(dir, 'fixture with spaces.tgz')
    execFileSync('tar', ['-czf', archive, '-C', dir, 'package'])
    await stack.open(page, '/extensions?tab=market')
    if (isMobile) {
        await page.getByRole('button', { name: 'More actions', exact: true }).click()
        await page.getByRole('menuitem', { name: 'Install', exact: true }).click()
    } else {
        await page.getByRole('button', { name: 'Install from npm / GitHub / .tgz', exact: true }).click()
    }
    const field = page.getByLabel('npm package, GitHub URL or server archive path')
    await field.fill(archive)
    await page.screenshot({ path: testInfo.outputPath('server-path.png'), animations: 'disabled' })
    const preview = page.waitForResponse(r => r.url().includes('/api/extensions/install/preview') && r.request().method() === 'POST')
    await page.getByRole('button', { name: 'Preview', exact: true }).click()
    expect((await preview).status()).toBe(200)
    await expect(page.getByText('Server Path Fixture', { exact: true })).toBeVisible()
    const installed = page.waitForResponse(r => r.url().endsWith('/api/extensions/install') && r.request().method() === 'POST')
    await page.getByRole('button', { name: 'Confirm Install', exact: true }).click()
    expect((await installed).status()).toBe(200)
    await expect(page.getByRole('heading', { name: 'Install External Extension' })).not.toBeVisible()
})
