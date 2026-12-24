import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import type { Page } from '@playwright/test'
import { test, expect } from './fixtures'
import type { E2EStack } from './stack'

type AdditionalDirectory = { id: string; name: string; path: string }
type AgentDetail = { workspaceDir: string; additionalDirectories?: AdditionalDirectory[] }
function fixtureDirectories(stack: E2EStack) {
    const base = dirname(stack.workspaceDir)
    const dirs = [
        { id: 'hub-fixture', name: 'Hub Fixture', path: join(base, 'hub-fixture') },
        { id: 'client-fixture', name: 'Client Fixture', path: join(base, 'client-fixture') },
    ]
    mkdirSync(join(dirs[0].path, 'docs'), { recursive: true })
    mkdirSync(join(dirs[1].path, 'docs'), { recursive: true })
    writeFileSync(join(stack.workspaceDir, 'shared.md'), '# Primary shared file\n')
    writeFileSync(join(dirs[0].path, 'shared.md'), '# Hub shared file\n\n[Hub note](docs/note.md)\n')
    writeFileSync(join(dirs[1].path, 'shared.md'), '# Client shared file\n\n[Client note](docs/note.md)\n')
    writeFileSync(join(dirs[0].path, 'docs', 'note.md'), '# Hub nested note\n')
    writeFileSync(join(dirs[1].path, 'docs', 'note.md'), '# Client nested note\n')
    return dirs
}
function normalized(path: string) { const slash = path.replace(/\\/g, '/');return process.platform === 'win32' ? slash.toLowerCase() : slash }
async function api<T>(stack: E2EStack, path: string, method = 'GET', body?: unknown): Promise<T> {
    const response = await stack.request(path, method, body)
    expect(response.ok, method + ' ' + path).toBe(true)
    const result = await response.json() as { ok: boolean; payload: T }
    expect(result.ok).toBe(true)
    return result.payload
}
function agentUrl(stack: E2EStack) { return '/api/agents/' + encodeURIComponent(stack.agentId) }
function workspaceUrl(stack: E2EStack, route: string, path: string, directoryId?: string) {
    const query = new URLSearchParams({ path })
    if (directoryId !== undefined) query.set('directoryId', directoryId)
    return agentUrl(stack) + '/workspace/' + route + '?' + query
}
async function configure(stack: E2EStack, dirs: AdditionalDirectory[]) {
    await api(stack, agentUrl(stack), 'PATCH', { additionalDirectories: dirs })
    const current = await api<AgentDetail>(stack, agentUrl(stack))
    expect(normalized(current.workspaceDir)).toBe(normalized(stack.workspaceDir))
    expect(current.additionalDirectories?.map(d => ({ id: d.id, name: d.name, path: normalized(d.path) }))).toEqual(
        dirs.map(d => ({ id: d.id, name: d.name, path: normalized(d.path) })))
}

test('additional roots use exact scoped paths while the primary workspace stays unchanged', async ({ stack, page, isMobile }) => {
    const dirs = fixtureDirectories(stack)
    await configure(stack, dirs)
    const read = async (scope?: string) =>
        (await api<{content: string}>(stack, workspaceUrl(stack, 'file', 'shared.md', scope))).content
    expect(await read()).toContain('Primary shared file')
    expect(await read(dirs[0].id)).toContain('Hub shared file')
    expect(await read(dirs[1].id)).toContain('Client shared file')
    const invalid = await stack.request(workspaceUrl(stack, 'file', 'shared.md', 'unknown-directory'))
    expect(invalid.ok).toBe(false)
    const outside = await stack.request(workspaceUrl(stack, 'file', '../workspace/shared.md', dirs[0].id))
    expect(outside.ok).toBe(false)
    await api(stack, workspaceUrl(stack, 'file', 'shared.md', dirs[0].id), 'PUT', { content: '# Updated Hub file\n\n[Hub note](docs/note.md)\n' })
    expect(await read(dirs[0].id)).toContain('Updated Hub file')
    expect(await read()).toContain('Primary shared file')
    expect(readFileSync(join(dirs[1].path, 'shared.md'), 'utf8')).toContain('Client shared file')
    // Actual model receives the primary workspace and both authorized directory paths.
    await stack.open(page)
    const sidebar = page.locator('[aria-label="Open sidebar"]:visible')
    if (await sidebar.count()) await sidebar.click()
    await page.getByRole('button', { name: 'New Chat', exact: true }).click()
    const input = page.locator('textarea:visible:not([readonly])')
    await expect(input).toBeEditable()
    const prompt = 'E2E additional directories context'
    await input.fill(prompt)
    if (isMobile) {
        const send = input.locator('..').getByRole('button', { name: '', exact: true })
        await expect(send).toHaveCount(1)
        await send.click()
    } else await input.press('Control+Enter')
    await expect(page.getByText('E2E reply: ' + prompt, { exact: true })).toBeVisible({ timeout: 30_000 })
    const received = stack.modelContexts.map(context => normalized(context.replace(/\\\\/g, '\\'))).find(context => dirs.every(dir => context.includes(normalized(dir.path)))) ?? ''
    for (const dir of dirs) {
        expect(received).toContain(normalized(dir.path))
        expect(received).toContain(normalized(dir.name))
    }
    expect(received).toContain(normalized(stack.workspaceDir))

    // Real file tree, independently expanded roots with identical file names.
    const group = page.getByText('Additional directories', { exact: true })
    if (!await group.isVisible()) await page.getByTitle('Workspace (Ctrl+B)', { exact: true }).click()
    await expect(group).toBeVisible()
    const firstRoot = page.getByTestId('additional-directory-' + dirs[0].id)
    if (!await firstRoot.isVisible()) await group.click()
    async function openShared(dir: AdditionalDirectory, title: string) {
        const region = page.getByTestId('additional-directory-' + dir.id)
        await expect(region).toBeVisible()
        const file = region.getByTitle('shared.md', { exact: true })
        if (!await file.isVisible()) await region.getByRole('button', { name: dir.name }).click()
        await expect(file).toBeVisible()
        await file.click()
        const viewer = page.getByRole('region', { name: /shared\.md$/i })
        await expect(viewer).toBeVisible()
        const preview = viewer.getByTitle('Preview', { exact: true })
        if (await preview.isVisible()) await preview.click()
        await expect(viewer.getByRole('heading', { name: title, exact: true })).toBeVisible()
        return viewer
    }
    const hub = await openShared(dirs[0], 'Updated Hub file')
    await hub.getByRole('link', { name: 'Hub note', exact: true }).click()
    const note = page.getByRole('region', { name: /note\.md$/i })
    await expect(note.getByRole('heading', { name: 'Hub nested note', exact: true })).toBeVisible()
    await note.getByTitle('Back', { exact: true }).click()
    await expect(hub.getByRole('heading', { name: 'Updated Hub file', exact: true })).toBeVisible()
    await hub.getByRole('button', { name: 'Close', exact: true }).click()
    if (!await group.isVisible()) await page.getByTitle('Workspace (Ctrl+B)', { exact: true }).click()

    const client = await openShared(dirs[1], 'Client shared file')
    await client.getByRole('link', { name: 'Client note', exact: true }).click()
    await expect(note.getByRole('heading', { name: 'Client nested note', exact: true })).toBeVisible()
    await note.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(page.getByText('E2E reply: ' + prompt, { exact: true })).toBeVisible()

    // Removing an association may never cause a previously scoped request to
    // become a request for the primary directory.
    await configure(stack, [dirs[1]])
    const removed = await stack.request(workspaceUrl(stack, 'file', 'shared.md', dirs[0].id))
    expect(removed.ok).toBe(false)
    expect(await read()).toContain('Primary shared file')
})

test('agent UI manages additional directories without replacing the custom primary workspace', async ({ stack, page, isMobile }, testInfo) => {
    const dirs = fixtureDirectories(stack)
    const thirdPath = join(dirname(stack.workspaceDir), 'relocated-fixture')
    mkdirSync(thirdPath)
    await stack.open(page, '/agents?agentId=' + encodeURIComponent(stack.agentId))
    const manage = page.getByRole('button', { name: 'Additional directories: Manage' })
    await expect(manage).toBeVisible()
    const modal = page.locator('dialog[open]').filter({ has: page.getByRole('region', { name: 'Additional directories' }) })
    async function openForm() {
        await manage.click()
        await expect(modal).toBeVisible()
        return modal.getByRole('region', { name: 'Additional directories' })
    }
    async function savedDirs() {
        const detail = await api<AgentDetail>(stack, agentUrl(stack))
        expect(normalized(detail.workspaceDir)).toBe(normalized(stack.workspaceDir))
        return detail.additionalDirectories ?? []
    }
    async function save() {
        const button = modal.getByRole('button', { name: 'Save', exact: true })
        await expect(button).toBeEnabled()
        await button.click()
        await expect(modal).not.toBeVisible()
        return savedDirs()
    }
    let field = await openForm()
    for (let i = 0; i < dirs.length; i++) {
        await field.getByRole('button', { name: 'Add directory', exact: true }).click()
        const row = field.getByRole('group', { name: 'Additional directory ' + (i + 1) })
        await row.getByRole('textbox', { name: 'Directory path (server)' }).fill(dirs[i].path)
        const name = row.getByRole('textbox', { name: 'Directory name' })
        await expect(name).toHaveValue(dirs[i].id)
        await name.fill(dirs[i].name)
    }
    const created = await save()
    expect(created).toHaveLength(2)
    expect(created.map(d => normalized(d.path))).toEqual(dirs.map(d => normalized(d.path)))
    expect(created[0].id).not.toBe(created[1].id)
    const oldSecond = created[1].id

    field = await openForm()
    const rowOne = field.getByRole('group', { name: 'Additional directory 1' })
    const rowTwo = field.getByRole('group', { name: 'Additional directory 2' })
    await expect(rowOne.getByRole('textbox', { name: 'Directory name' })).toHaveCount(0)
    if (isMobile) await page.screenshot({path:testInfo.outputPath('additional-directories.png')})
    await rowOne.getByRole('button', { name: 'Edit directory 1' }).click()
    await rowOne.getByRole('textbox', { name: 'Directory name' }).fill('Hub Renamed')
    await rowTwo.getByRole('button', { name: 'Edit directory 2' }).click()
    await rowTwo.getByRole('textbox', { name: 'Directory path (server)' }).fill(thirdPath)
    const changed = await save()
    expect(changed).toHaveLength(2)
    expect(changed[0]).toMatchObject({ id: created[0].id, name: 'Hub Renamed' })
    expect(changed[1].id).not.toBe(oldSecond)
    expect(normalized(changed[1].path)).toBe(normalized(thirdPath))
    expect((await stack.request(workspaceUrl(stack, 'tree', '', oldSecond))).ok).toBe(false)

    field = await openForm()
    await field.getByRole('button', { name: 'Remove directory 2' }).click()
    await field.getByRole('button', { name: 'Remove directory 1' }).click()
    const empty = await save()
    expect(empty).toEqual([])
    expect((await stack.request(workspaceUrl(stack, 'tree', '', created[0].id))).ok).toBe(false)

    // The same new field is available when creating an Agent; no custom
    // workspace still means its own existing default primary workspace.
    await page.goto(stack.baseUrl + '/agents')
    await page.getByRole('button', { name: 'Add Agent', exact: true }).click()
    await expect(modal).toBeVisible()
    await modal.getByPlaceholder('e.g. Main Assistant').fill('E2E Additional Agent')
    await modal.getByPlaceholder('e.g. main', { exact: true }).fill('e2e-additional-agent')
    field = modal.getByRole('region', { name: 'Additional directories' })
    await field.getByRole('button', { name: 'Add directory', exact: true }).click()
    const newRow = field.getByRole('group', { name: 'Additional directory 1' })
    await newRow.getByRole('textbox', { name: 'Directory path (server)' }).fill(thirdPath)
    await expect(newRow.getByRole('textbox', { name: 'Directory name' })).toHaveValue('relocated-fixture')
    const create = modal.getByRole('button', { name: 'Create', exact: true })
    await expect(create).toBeEnabled()
    await create.click()
    await expect(modal).not.toBeVisible()
    const newAgent = await api<AgentDetail & {workspaceDirRaw?:string|null}>(stack,'/api/agents/e2e-additional-agent')
    expect(newAgent.workspaceDirRaw ?? null).toBeNull()
    expect(normalized(newAgent.workspaceDir)).toBe(normalized(join(stack.dataDir,'agents','e2e-additional-agent','workspace')))
    expect(newAgent.additionalDirectories).toHaveLength(1)
    expect(normalized(newAgent.additionalDirectories![0].path)).toBe(normalized(thirdPath))
})

function runGit(path: string, args: string[]) {
    return execFileSync('git', ['-C', path, '-c', 'core.fsmonitor=false', ...args], { encoding: 'utf8', timeout: 15_000 }).trim()
}
function fixtureRepo(path: string, marker: string) {
    const emptyHooks = join(dirname(path), marker + '-empty-hooks')
    mkdirSync(emptyHooks)
    runGit(path, ['init', '-q', '--template=' + emptyHooks])
    runGit(path, ['config', 'core.hooksPath', emptyHooks])
    runGit(path, ['config', 'core.fsmonitor', 'false'])
    runGit(path, ['config', 'user.name', 'Isolated E2E'])
    runGit(path, ['config', 'user.email', 'e2e@example.invalid'])
    runGit(path, ['config', 'commit.gpgsign', 'false'])
    runGit(path, ['add', '.'])
    runGit(path, ['commit', '-q', '--no-gpg-sign', '-m', 'Initial isolated fixture'])
    writeFileSync(join(path, marker + '-only.txt'), marker + ' dirty file\n')
}
function gitUrl(stack: E2EStack, route: string, directoryId?: string) {
    const query = new URLSearchParams()
    if (route !== 'repos') query.set('repo', '.')
    if (directoryId !== undefined) query.set('directoryId', directoryId)
    return agentUrl(stack) + '/workspace/' + route + '?' + query
}

test('Git selects a single repository within a specific configured directory', async ({ stack, page, isMobile }, testInfo) => {
    const dirs = fixtureDirectories(stack)
    fixtureRepo(stack.workspaceDir, 'primary')
    fixtureRepo(dirs[0].path, 'hub')
    fixtureRepo(dirs[1].path, 'client')
    await configure(stack, dirs)
    const requests = [undefined, dirs[0].id, dirs[1].id]
    const repos = await Promise.all(requests.map(id =>
        api<{repos:Array<{path:string;repoIdentity:string}>}>(stack, gitUrl(stack, 'repos', id))))
    expect(repos.every(result => result.repos.length === 1 && result.repos[0].path === '.')).toBe(true)
    expect(new Set(repos.map(result => result.repos[0].repoIdentity)).size).toBe(3)

    // One native Git stage operation scoped to a non-primary repo with the
    // same relative repo path "." must leave both other repos untouched.
    await api(stack, gitUrl(stack, 'repo/stage', dirs[0].id), 'POST', {files:['hub-only.txt']})
    expect(runGit(dirs[0].path, ['diff', '--cached', '--name-only'])).toBe('hub-only.txt')
    expect(runGit(stack.workspaceDir, ['diff', '--cached', '--name-only'])).toBe('')
    expect(runGit(dirs[1].path, ['diff', '--cached', '--name-only'])).toBe('')

    await stack.open(page)
    const sidebar = page.locator('[aria-label="Open sidebar"]:visible')
    if (await sidebar.count()) await sidebar.click()
    await page.getByRole('button', { name: 'New Chat', exact: true }).click()
    const gitTab = page.getByRole('tab', {name:'Git', exact:true})
    if (!await gitTab.isVisible()) await page.getByTitle('Workspace (Ctrl+B)', { exact: true }).click()
    await expect(gitTab).toBeVisible()
    await gitTab.click()
    await expect(page.getByText('primary-only.txt', {exact:true})).toBeVisible()
    const repoPicker = page.getByRole('button', {name:'Select repository'})
    await repoPicker.click()
    if (isMobile) await page.screenshot({path:testInfo.outputPath('repository-selector.png')})
    await page.getByRole('button', {name:/Hub Fixture/}).click()
    await expect(page.getByText('hub-only.txt', {exact:true})).toBeVisible()
    await expect(page.getByText('primary-only.txt',{exact:true})).toHaveCount(0)
    await repoPicker.click()
    await page.getByRole('button', {name:/Client Fixture/}).click()
    await expect(page.getByText('client-only.txt',{exact:true})).toBeVisible()
    await expect(page.getByText('hub-only.txt',{exact:true})).toHaveCount(0)
    const clientRow = page.getByTitle('client-only.txt', {exact:true})
    if (!isMobile) await clientRow.hover()
    await clientRow.getByRole('button', {name:'Stage Changes',exact:true}).click()
    await expect.poll(() => runGit(dirs[1].path,['diff','--cached','--name-only'])).toBe('client-only.txt')
    const message='Commit only the selected Client fixture'
    await page.getByRole('textbox',{name:'Message (Ctrl+Enter to commit)'}).fill(message)
    await page.getByRole('button',{name:/^Commit\s*\(1\)$/}).click()
    await expect.poll(() => runGit(dirs[1].path,['log','-1','--format=%s'])).toBe(message)
    expect(runGit(dirs[0].path,['log','-1','--format=%s'])).toBe('Initial isolated fixture')
    expect(runGit(stack.workspaceDir,['log','-1','--format=%s'])).toBe('Initial isolated fixture')
    expect(runGit(dirs[0].path,['diff','--cached','--name-only'])).toBe('hub-only.txt')
    expect(runGit(stack.workspaceDir,['diff','--cached','--name-only'])).toBe('')
})
