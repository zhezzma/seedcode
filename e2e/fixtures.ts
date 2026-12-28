import { test as base, expect, type Page } from '@playwright/test'
import { startStack, type E2EStack, type E2EStackOptions } from './stack'
export const test=base.extend<{stack:E2EStack; stackOptions:E2EStackOptions}>({
    stackOptions:[{}, {option:true}],
    stack:async ({stackOptions},use)=>{
        const stack=await startStack(stackOptions)
        try{await use(stack)}finally{await stack.close()}
    },
})
export {expect}

/** Familiar creates an independent Agent: explicitly select its authorized local test model. */
export async function selectFamiliarChatModel(page: Page): Promise<void> {
    const start = page.getByRole('button', { name: 'Start Talking', exact: true })
    await expect(start).toBeDisabled()
    await page.getByTestId('familiar-chat-model').getByRole('button').first().click()
    const model = page.getByRole('button', { name: 'e2e-model', exact: true })
    await expect(model).toBeVisible()
    await model.click()
    await expect(start).toBeEnabled()
}