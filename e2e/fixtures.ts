import { test as base, expect } from '@playwright/test'
import { startStack, type E2EStack, type E2EStackOptions } from './stack'
export const test=base.extend<{stack:E2EStack; stackOptions:E2EStackOptions}>({
    stackOptions:[{}, {option:true}],
    stack:async ({stackOptions},use)=>{
        const stack=await startStack(stackOptions)
        try{await use(stack)}finally{await stack.close()}
    },
})
export {expect}
