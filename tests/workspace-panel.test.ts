import test from 'node:test'
import assert from 'node:assert/strict'
import { createPinia, setActivePinia } from 'pinia'

const originalLocalStorage = globalThis.localStorage

function setupStorage() {
    const storage = new Map<string, string>()
    Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: {
            getItem: (k: string) => storage.get(k) ?? null,
            setItem: (k: string, v: string) => { storage.set(k, v) },
            removeItem: (k: string) => { storage.delete(k) },
            clear: () => storage.clear(),
            key: () => null,
            length: 0,
        },
    })
}

test.beforeEach(() => {
    setupStorage()
    setActivePinia(createPinia())
})

test.afterEach(() => {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: originalLocalStorage })
})

test('useWorkspacePanel: 默认关闭、宽度 360、tab=files', async () => {
    const { useWorkspacePanel } = await import('../src/composables/useWorkspacePanel.ts')
    const panel = useWorkspacePanel()
    assert.equal(panel.isOpen.value, false)
    assert.equal(panel.width.value, 360)
    assert.equal(panel.activeTab.value, 'files')
})

test('useWorkspacePanel: toggle 切换并持久化', async () => {
    const { useWorkspacePanel } = await import('../src/composables/useWorkspacePanel.ts')
    const panel = useWorkspacePanel()
    panel.toggle()
    assert.equal(panel.isOpen.value, true)
    const raw = JSON.parse(globalThis.localStorage.getItem('openclaw_config') || '{}')
    assert.equal(raw.workspacePanel?.open, true)
})

test('useWorkspacePanel: setWidth 限定到 [240, 1000]', async () => {
    const { useWorkspacePanel } = await import('../src/composables/useWorkspacePanel.ts')
    const panel = useWorkspacePanel()
    panel.setWidth(100)
    assert.equal(panel.width.value, 240)
    panel.setWidth(1200)
    assert.equal(panel.width.value, 1000)
    panel.setWidth(420)
    assert.equal(panel.width.value, 420)
})

test('useWorkspacePanel: 每 agent 独立记忆 selectedRepo', async () => {
    const { useWorkspacePanel } = await import('../src/composables/useWorkspacePanel.ts')
    const panel = useWorkspacePanel()
    panel.setRepoForAgent('coder', 'seedagent')
    panel.setRepoForAgent('writer', 'docs')
    assert.equal(panel.getRepoForAgent('coder'), 'seedagent')
    assert.equal(panel.getRepoForAgent('writer'), 'docs')
    assert.equal(panel.getRepoForAgent('unknown'), null)
})

test('useWorkspacePanel: setTab 切换并持久化，坏值回落 files', async () => {
    const { useWorkspacePanel } = await import('../src/composables/useWorkspacePanel.ts')
    const { useUiSettingsStore } = await import('../src/stores/setting.ts')
    const panel = useWorkspacePanel()
    panel.setTab('git')
    assert.equal(panel.activeTab.value, 'git')
    const raw = JSON.parse(globalThis.localStorage.getItem('openclaw_config') || '{}')
    assert.equal(raw.workspacePanel?.tab, 'git')

    panel.setTab('agent')
    assert.equal(panel.activeTab.value, 'agent')

    // 坏值对齐 setting.ts 默认值 'files'
    ;(useUiSettingsStore().workspacePanel as any).tab = 'invalid-tab'
    assert.equal(panel.activeTab.value, 'files')
})

test('useWorkspacePanel: 扩展 workspace-tab 持久化与非法 ext ID 校验回退 files', async () => {
    const {
        useWorkspacePanel,
        isExtensionWorkspaceTab,
        makeExtensionWorkspaceTabId,
    } = await import('../src/composables/useWorkspacePanel.ts')
    const { useUiSettingsStore } = await import('../src/stores/setting.ts')
    const panel = useWorkspacePanel()

    const tabId = makeExtensionWorkspaceTabId('demo-ext', 'preview')
    assert.equal(tabId, 'ext:demo-ext:preview')
    assert.equal(isExtensionWorkspaceTab(tabId), true)
    assert.equal(isExtensionWorkspaceTab('ext:demo:foo bar'), true)
    assert.equal(isExtensionWorkspaceTab('ext:'), false)
    assert.equal(isExtensionWorkspaceTab('ext:bad id:v'), false)
    assert.equal(isExtensionWorkspaceTab('ext:demo:'), false)
    assert.equal(isExtensionWorkspaceTab('ext:demo: lead'), false)
    assert.equal(isExtensionWorkspaceTab('ext:demo:trail '), false)
    assert.equal(isExtensionWorkspaceTab('ext:demo:a\0b'), false)

    panel.setTab(tabId)
    assert.equal(panel.activeTab.value, tabId)
    const raw = JSON.parse(globalThis.localStorage.getItem('openclaw_config') || '{}')
    assert.equal(raw.workspacePanel?.tab, tabId)

    for (const bad of ['ext:', 'ext:bad id:v', 'ext:demo:', 'ext:Demo:v', 'ext:demo: lead', 'ext:demo:trail ', 'ext:demo:a\0b']) {
        ;(useUiSettingsStore().workspacePanel as any).tab = bad
        assert.equal(panel.activeTab.value, 'files', `bad tab "${bad}" should fall back to files`)
    }
})

test('useWorkspacePanel: setRepoForAgent 持久化到 localStorage', async () => {
    const { useWorkspacePanel } = await import('../src/composables/useWorkspacePanel.ts')
    const panel = useWorkspacePanel()
    panel.setRepoForAgent('coder', 'seedagent')
    const raw = JSON.parse(globalThis.localStorage.getItem('openclaw_config') || '{}')
    assert.equal(raw.workspacePanel?.repoByAgent?.coder, 'seedagent')
})

test('useWorkspacePanel: factory 模式下两次调用返回不同实例但同步响应', async () => {
    const { useWorkspacePanel } = await import('../src/composables/useWorkspacePanel.ts')
    const a = useWorkspacePanel()
    const b = useWorkspacePanel()
    // 不同实例
    assert.notEqual(a, b)
    // 但同一 store 响应同步
    assert.equal(a.isOpen.value, false)
    assert.equal(b.isOpen.value, false)
    a.toggle()
    assert.equal(a.isOpen.value, true)
    assert.equal(b.isOpen.value, true)
})


test('workspace tabs: at most five preferred shortcuts with gap budget, agent in More, and active promotion', async () => {
    const { partitionWorkspaceTabs } = await import('../src/composables/useWorkspacePanel.ts')
    const tabs = ['files', 'git', 'agent', 'ext:one:terminal', 'ext:one:ports', 'ext:two:page', 'ext:three:page']
        .map(tabId => ({ tabId: tabId as import('../src/composables/useWorkspacePanel.ts').WorkspacePanelTab }))
    const ids = (items: typeof tabs) => items.map(t => t.tabId)
    const normal = partitionWorkspaceTabs(tabs, 'files', 600)
    assert.deepEqual(ids(normal.visible), ['files', 'git', 'ext:one:terminal', 'ext:one:ports', 'ext:two:page'])
    assert.deepEqual(ids(normal.overflow), ['agent', 'ext:three:page'])
    const agent = partitionWorkspaceTabs(tabs, 'agent', 600)
    assert.deepEqual(ids(agent.visible), ['files', 'git', 'ext:one:terminal', 'ext:one:ports', 'agent'])
    assert.deepEqual(ids(agent.overflow), ['ext:two:page', 'ext:three:page'])
    const extension = partitionWorkspaceTabs(tabs, 'ext:three:page', 600)
    assert.deepEqual(ids(extension.visible), ['files', 'git', 'ext:one:terminal', 'ext:one:ports', 'ext:three:page'])
    const narrow = partitionWorkspaceTabs(tabs, 'git', 80)
    assert.deepEqual(ids(narrow.visible), ['git'])
    assert.equal(narrow.overflow.length, 6)
    assert.equal(narrow.compact, true)
    assert.equal(partitionWorkspaceTabs(tabs, 'files', 211).visible.length, 4)
    assert.equal(partitionWorkspaceTabs(tabs, 'files', 212).visible.length, 5)
    const bare = tabs.slice(0, 3)
    assert.deepEqual(ids(partitionWorkspaceTabs(bare, 'files', 280).overflow), ['agent'])
    assert.deepEqual(ids(partitionWorkspaceTabs(bare, 'agent', 280).visible), ['files', 'git', 'agent'])
    assert.equal(partitionWorkspaceTabs(bare, 'agent', 280).overflow.length, 0)
    // Keep four short Chinese labels on 360px mobile; 320px terminal/port still requires icons.
    const four = tabs.slice(0, 5)
    assert.equal(partitionWorkspaceTabs(four, 'ext:one:terminal', 244).compact, true)
    assert.equal(partitionWorkspaceTabs(four, 'ext:one:ports', 244).compact, true)
    assert.equal(partitionWorkspaceTabs(four, 'files', 256).compact, false)
    assert.equal(partitionWorkspaceTabs(four, 'ext:one:terminal', 280).compact, false)
    assert.equal(partitionWorkspaceTabs(four, 'agent', 280).compact, true)
    assert.equal(partitionWorkspaceTabs(four, 'agent', 304).compact, false)
    // Five labels need five gaps (including More), even though compact icons fit earlier.
    assert.equal(partitionWorkspaceTabs(tabs, 'files', 313).compact, true)
    assert.equal(partitionWorkspaceTabs(tabs, 'files', 314).compact, false)
})
