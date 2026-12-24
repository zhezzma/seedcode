import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect } from './fixtures'

test('soft delete closes native session PTY, restore retains history, and purge removes session files', async ({ page, stack }) => {
    test.setTimeout(120_000)
    const prompt = 'E2E retained session history'
    const create = await stack.request('/api/sessions/' + stack.agentId, 'POST', { firstMessage: prompt })
    expect(create.ok).toBe(true)
    const id = (await create.json()).payload.id as string
    const session = '/api/sessions/' + encodeURIComponent(id)
    const reply = await stack.request('/api/chat/' + encodeURIComponent(id) + '/chat', 'POST', { prompt })
    expect(reply.ok).toBe(true)
    expect(await reply.text()).toContain('event: done')

    const terminals = '/api/extensions/project-runtime/agents/' + stack.agentId + '/terminals'
    const opened = await stack.request(terminals, 'POST', { sessionId: id, cwdScope: 'session', requestId: 'e2e-deleted-pty', name: 'Session cleanup' })
    expect(opened.status).toBe(201)
    const terminal = (await opened.json()).payload as { id: string; cwd: string; sessionId: string }
    const root = join(stack.dataDir, 'agents', stack.agentId, 'sessions', id)
    const norm = (path: string) => process.platform === 'win32' ? path.replaceAll('\\', '/').toLowerCase() : path
    expect(norm(terminal.cwd)).toBe(norm(root))
    expect(terminal.sessionId).toBe(id)
    const route = terminals + '/' + terminal.id
    const fixture = join(root, 'cleanup-fixture.mjs')
    const marker = 'E2E-CLEANUP-NATIVE-PTY'
    let port = 0
    try {
        writeFileSync(fixture, [
            "import { createServer } from 'node:http';",
            `const server=createServer((_q,r)=>r.end(${JSON.stringify(marker)}));`,
            "server.listen(0,'127.0.0.1',()=>console.log('E2E-CLEANUP-PORT='+server.address().port));",
        ].join('\n'))
        const command = process.platform === 'win32'
            ? "& '" + process.execPath.replaceAll("'", "''") + "' './cleanup-fixture.mjs'\r"
            : "'" + process.execPath.replaceAll("'", "'\\''") + "' './cleanup-fixture.mjs'\r"
        expect((await stack.request(route + '/input', 'POST', { data: command })).ok).toBe(true)
        await expect.poll(async () => {
            const response = await stack.request(route + '/output?from=0')
            if (!response.ok) return false
            const output = Buffer.from((await response.json()).payload.dataBase64, 'base64').toString('utf8')
            port = Number(/E2E-CLEANUP-PORT=(\d+)/.exec(output)?.[1] ?? 0)
            return port > 1024 && port <= 65535
        }, { timeout: 25_000 }).toBe(true)
        const probe = async () => {
            try { return await (await fetch('http://127.0.0.1:' + port + '/', { redirect: 'error', signal: AbortSignal.timeout(1500) })).text() }
            catch { return null }
        }
        expect(await probe()).toBe(marker)
        const terminalIds = async () => {
            const response = await stack.request(terminals)
            expect(response.ok).toBe(true)
            return ((await response.json()).payload.terminals as { id: string }[]).map(row => row.id)
        }
        expect(await terminalIds()).toContain(terminal.id)

        // Real authenticated lifecycle endpoints; no synthetic cleanup hook.
        expect((await stack.request(session, 'DELETE')).ok).toBe(true)
        await expect.poll(terminalIds, { timeout: 25_000 }).not.toContain(terminal.id)
        await expect.poll(probe, { timeout: 25_000 }).toBeNull()
        // Soft deletion must retain session assets until physical purge.
        expect(existsSync(fixture)).toBe(true)
        expect((await stack.request(session + '/restore', 'POST')).ok).toBe(true)
        await stack.open(page, '/chat/' + encodeURIComponent(id))
        await expect(page.getByText('E2E reply: ' + prompt, { exact: true })).toBeVisible()
        expect(await terminalIds()).not.toContain(terminal.id)
        expect(existsSync(fixture)).toBe(true)
        // The browser must not retain an active chat attachment during purge.
        await page.goto(stack.baseUrl + '/new')
        expect((await stack.request(session, 'DELETE')).ok).toBe(true)
        const purged = await stack.request('/api/sessions/purge', 'POST', { agentId: stack.agentId })
        expect(purged.ok).toBe(true)
        const result = (await purged.json()).payload.results[0]
        expect(result.skipped).toBeUndefined()
        expect(result.deletedConversations).toBeGreaterThan(0)
        await expect.poll(() => existsSync(root)).toBe(false)
        expect((await stack.request(session + '/restore', 'POST')).status).toBe(404)
    } finally {
        // Only clean up this test's terminal if the tested hook failed.
        const remaining = await stack.request(route + '/output?from=0')
        if (remaining.ok) {
            await stack.request(route + '/stop', 'POST')
            await stack.request(route, 'DELETE')
        }
    }
})
