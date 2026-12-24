import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Locator, Page } from '@playwright/test'
import { expect, test } from './fixtures'

const bom = Buffer.from([0xef, 0xbb, 0xbf])

function git(cwd: string, args: string[]) {
    execFileSync('git', ['-C', cwd, '-c', 'core.fsmonitor=false', ...args], { timeout: 15_000 })
}

async function workspaceTab(page: Page, name: 'Files' | 'Git') {
    const tab = page.getByRole('tab', { name, exact: true })
    if (!await tab.isVisible()) await page.getByTitle('Workspace (Ctrl+B)', { exact: true }).click()
    await expect(tab).toBeVisible()
    await tab.click()
}

async function editAndSave(page: Page, viewer: Locator, editor: Locator, marker: string) {
    await expect(editor.locator('.view-lines')).toBeVisible({ timeout: 20_000 })
    await editor.locator('.view-lines').click()
    await page.keyboard.press('Control+End')
    await page.keyboard.press('End')
    await page.keyboard.type(' ' + marker)
    const save = viewer.getByTitle('Save (Ctrl+S)', { exact: true })
    await expect(save).toBeEnabled()
    await save.click()
    await expect(save).toBeDisabled()
}

test('workspace and Git diff editors retain UTF-8 BOM without adding it to plain files', async ({ stack, page }) => {
    test.setTimeout(90_000)
    const root = stack.workspaceDir
    const withBom = 'with-bom.ps1'
    const plain = 'plain.ps1'
    writeFileSync(join(root, withBom), Buffer.concat([bom, Buffer.from('# BOM fixture \u4e2d\u6587')]))
    writeFileSync(join(root, plain), '# plain fixture \u4e2d\u6587')
    const hooks = join(dirname(root), 'encoding-empty-hooks')
    mkdirSync(hooks)
    git(root, ['init', '-q', '--template=' + hooks])
    git(root, ['config', 'core.hooksPath', hooks])
    git(root, ['config', 'user.name', 'Isolated E2E'])
    git(root, ['config', 'user.email', 'e2e@example.invalid'])
    git(root, ['config', 'commit.gpgsign', 'false'])
    git(root, ['add', '.'])
    git(root, ['commit', '-q', '--no-gpg-sign', '-m', 'Encoding fixtures'])

    await stack.open(page)
    for (const [file, expectedBom] of [[withBom, true], [plain, false]] as const) {
        await workspaceTab(page, 'Files')
        await page.getByTitle(file, { exact: true }).click()
        const viewer = page.getByRole('region', { name: new RegExp(file.replace('.', '\\.') + '$') })
        await expect(viewer).toBeVisible()
        await editAndSave(page, viewer, viewer.locator('.monaco-editor').first(), 'NORMAL-EDIT')
        const bytes = readFileSync(join(root, file))
        expect(bytes.subarray(0, 3).equals(bom)).toBe(expectedBom)
        expect(bytes.toString('utf8')).toContain('NORMAL-EDIT')
        expect(bytes.toString('utf8')).toContain('\u4e2d\u6587')
        await viewer.getByRole('button', { name: 'Close', exact: true }).click()
        await expect(viewer).not.toBeVisible()
    }

    await workspaceTab(page, 'Git')
    await page.getByTitle(withBom, { exact: true }).click()
    const diff = page.getByRole('region', { name: /with-bom\.ps1$/ })
    await expect(diff).toBeVisible()
    await editAndSave(page, diff, diff.locator('.monaco-diff-editor .editor.modified .monaco-editor'), 'DIFF-EDIT')
    const bytes = readFileSync(join(root, withBom))
    expect(bytes.subarray(0, 3).equals(bom)).toBe(true)
    expect(bytes.toString('utf8')).toContain('NORMAL-EDIT')
    expect(bytes.toString('utf8')).toContain('DIFF-EDIT')
})
