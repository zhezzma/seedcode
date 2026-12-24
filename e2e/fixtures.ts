import { test as base, expect } from '@playwright/test'
import { startStack, type E2EStack } from './stack'
export const test=base.extend<{stack:E2EStack}>({
    stack:async ({},use)=>{
        const stack=await startStack()
        try{await use(stack)}finally{await stack.close()}
    },
})
export {expect}
