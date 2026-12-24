import { test,expect } from './fixtures'
test('real isolated host serves the built client and seeded agent/model',async({stack,page})=>{
    const health=await stack.request('/api/health');expect(health.ok).toBe(true)
    const agents=await stack.request('/api/agents');expect(agents.ok).toBe(true)
    expect((await agents.json()).payload).toEqual(expect.arrayContaining([expect.objectContaining({id:stack.agentId,name:'E2E Agent'})]))
    await stack.open(page)
    await expect(page.getByText('E2E Agent',{exact:false}).first()).toBeVisible({timeout:20_000})
})
