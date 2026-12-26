import type { Locator, Page, TestInfo } from '@playwright/test'
import { test, expect } from './fixtures'

const toast = (page: Page, message: string) => page.locator('.host-toast-layer .alert').filter({ hasText: message })

/** Native modal backdrops can occlude a DOM-visible, laid-out toast. Sample
 * actual composited screenshot pixels at a solid interior region of the card,
 * comparing them to the computed background converted to screenshot sRGB. */
async function expectPaintedAboveModal(page: Page, card: Locator, testInfo: TestInfo, file: string) {
    await expect(card).toBeVisible()
    await expect.poll(() => card.evaluate(el => getComputedStyle(el).opacity)).toBe('1')
    const { x, y, width, height, color } = await card.evaluate(el => {
        const b = el.getBoundingClientRect()
        return { x: b.x, y: b.y, width: b.width, height: b.height, color: getComputedStyle(el).backgroundColor }
    })
    expect(x).toBeGreaterThanOrEqual(0)
    expect(y).toBeGreaterThanOrEqual(0)
    expect(x + width).toBeLessThanOrEqual(page.viewportSize()!.width + 1)
    expect(height).toBeGreaterThan(20)
    await expect(page.locator('.host-toast-layer')).toHaveAttribute('popover', 'manual')
    await expect.poll(() => page.locator('.host-toast-layer').evaluate(el => el.matches(':popover-open'))).toBe(true)
    const pixels = await page.screenshot({ path: testInfo.outputPath(file), scale: 'css', animations: 'disabled' })
    // Take a patch near the top edge but outside the border/inset shadow, away
    // from the icon, text, and button. Screenshot coordinates are CSS pixels.
    const result = await page.evaluate(async ({ data, x, y, width, color }) => {
        const img = new Image()
        img.src = `data:image/png;base64,${data}`
        await img.decode()
        const canvas = document.createElement('canvas')
        canvas.width = img.width
        canvas.height = img.height
        const ctx = canvas.getContext('2d')!
        ctx.drawImage(img, 0, 0)
        const patch = ctx.getImageData(Math.round(x + width / 2 - 3), Math.round(y + 5), 6, 5).data
        ctx.fillStyle = color
        ctx.fillRect(0, 0, 1, 1)
        const expected = Array.from(ctx.getImageData(0, 0, 1, 1).data).slice(0, 3)
        const actual = Array.from({ length: 3 }, (_, channel) => {
            let sum = 0
            for (let i = channel; i < patch.length; i += 4) sum += patch[i]
            return Math.round(sum / (patch.length / 4))
        })
        return { expected, actual, difference: Math.max(...actual.map((v, i) => Math.abs(v - expected[i]))) }
    }, { data: pixels.toString('base64'), x, y, width, color })
    expect(result.difference, `${file}: screenshot ${result.actual} vs actual toast CSS ${result.expected}`).toBeLessThanOrEqual(14)
}

async function checkNativeFocus(dialog: Locator) {
    await expect.poll(() => dialog.evaluate(el => {
        const root = el.getRootNode() as Document | ShadowRoot
        return el.contains(root.activeElement)
    })).toBe(true)
}

test('host native settings dialog and nested confirm keep current toast visibly on top, then dismiss normally', async ({ page, stack }, testInfo) => {
    await stack.open(page, '/settings?gateway=new')
    const dialog = page.locator('#basic_settings_modal')
    await expect(dialog).toBeVisible()
    await expect.poll(() => dialog.evaluate(el => el.matches(':modal'))).toBe(true)
    const warning = toast(page, 'Enter a pairing code')
    const save = dialog.getByRole('button', { name: 'Save', exact: true })
    await save.click()
    await expectPaintedAboveModal(page, warning, testInfo, 'host-toast-after-dialog.png')
    await checkNativeFocus(dialog)
    // New native modal is admitted after the toast; the first dialog remains.
    await dialog.getByRole('button', { name: 'Delete', exact: true }).click()
    const confirm = page.locator('dialog:modal').filter({ has: page.getByRole('heading', { name: 'Remove server', exact: true }) })
    await expect(confirm).toBeVisible()
    await expectPaintedAboveModal(page, warning, testInfo, 'host-toast-above-nested-confirm.png')
    await checkNativeFocus(confirm)
    await page.keyboard.press('Tab')
    await checkNativeFocus(confirm)
    await page.keyboard.press('Shift+Tab')
    await checkNativeFocus(confirm)
    await page.keyboard.press('Escape')
    await expect(confirm).not.toBeVisible()
    await expect(dialog).toBeVisible()
    await expect(warning).not.toBeVisible({ timeout: 6000 })
    await expect(page.locator('.host-toast-layer')).not.toBeVisible()
    // Generate fresh notice then close/reopen native host dialog while it lives.
    await dialog.getByRole('button', { name: 'Add server', exact: true }).click()
    await save.click()
    await expect(warning).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(dialog).not.toBeVisible()
    await page.locator('li').filter({ has: page.getByText('Gateway Settings', { exact: true }) }).click()
    await expect(dialog).toBeVisible()
    await expectPaintedAboveModal(page, warning, testInfo, 'host-toast-before-dialog.png')
    await page.keyboard.press('Escape')
    await expect(dialog).not.toBeVisible()
    // Outside a modal the ordinary dismiss button still responds.
    await warning.locator('button').click()
    await expect(warning).not.toBeVisible()
    await expect(page.locator('.host-toast-layer')).not.toBeVisible()
})

test('Familiar official native document editor renders saved toast over itself and host confirmation', async ({ page, stack }, testInfo) => {
    await stack.open(page)
    if ((page.viewportSize()?.width ?? 0) < 1024) await page.getByLabel('Open sidebar', { exact: true }).click()
    await page.getByRole('button', { name: 'Familiar', exact: true }).click()
    await page.getByRole('combobox', { name: 'Bind Host Agent' }).selectOption(stack.agentId)
    await page.getByRole('textbox', { name: 'Name', exact: true }).fill('E2E Toast Companion')
    await page.getByRole('button', { name: 'Start Talking', exact: true }).click()
    await page.getByRole('button', { name: 'Open Familiar panel' }).click()
    await page.getByRole('button', { name: 'Customize', exact: true }).click()
    await page.getByRole('button', { name: /IDENTITY\.md/ }).click()
    const editor = page.getByRole('dialog', { name: 'IDENTITY.md', exact: true })
    const input = editor.getByRole('textbox', { name: 'Markdown document' })
    await expect(editor).toBeVisible()
    await expect.poll(() => editor.evaluate(el => el.matches(':modal'))).toBe(true)
    await input.fill('Name: E2E Saved Companion\n\n# Role\nVerified top-layer notification')
    await editor.getByRole('button', { name: 'Save', exact: true }).click()
    const saved = toast(page, 'Document saved')
    await expectPaintedAboveModal(page, saved, testInfo, 'familiar-toast-above-editor.png')
    await input.fill('Name: E2E Dirty Draft')
    await editor.getByRole('button', { name: 'Cancel', exact: true }).click()
    const confirmation = page.locator('dialog:modal').filter({ has: page.getByRole('heading', { name: 'Discard unsaved changes?' }) })
    await expect(confirmation).toBeVisible()
    await expectPaintedAboveModal(page, saved, testInfo, 'familiar-toast-above-confirm.png')
    await checkNativeFocus(confirmation)
    await page.keyboard.press('Escape')
    await expect(confirmation).not.toBeVisible()
    await expect(editor).toBeVisible()
    await expect(input).toHaveValue('Name: E2E Dirty Draft')
    await expect(saved).not.toBeVisible({ timeout: 6000 })
    await expect(page.locator('.host-toast-layer')).not.toBeVisible()
    // Save another time after the notification closes: observers re-arm.
    await editor.getByRole('button', { name: 'Save', exact: true }).click()
    await expectPaintedAboveModal(page, saved, testInfo, 'familiar-toast-resaved.png')
    await expect(editor.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
    await editor.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(editor).not.toBeVisible()
})
