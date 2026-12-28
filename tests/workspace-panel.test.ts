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


test('workspace pins: default three, preserve selected content, unrestricted extension pins and persisted empty selection', async () => {
    const { useWorkspacePanel } = await import('../src/composables/useWorkspacePanel.ts')
    const panel = useWorkspacePanel()
    assert.deepEqual(panel.pinnedTabs.value, ['files','git','settings'])
    panel.setTab('settings')
    panel.toggleTabPin('settings')
    assert.equal(panel.activeTab.value,'settings')
    assert.deepEqual(panel.pinnedTabs.value,['files','git'])
    for (const tab of ['agent','ext:one:terminal','ext:one:ports','ext:two:page','ext:three:page'] as const) panel.toggleTabPin(tab)
    assert.deepEqual(panel.pinnedTabs.value,['files','git','agent','ext:one:terminal','ext:one:ports','ext:two:page','ext:three:page'])
    setActivePinia(createPinia())
    const reloaded = useWorkspacePanel()
    assert.deepEqual(reloaded.pinnedTabs.value, panel.pinnedTabs.value)
    for (const tab of [...reloaded.pinnedTabs.value]) reloaded.toggleTabPin(tab as import('../src/composables/useWorkspacePanel.ts').WorkspacePanelTab)
    assert.deepEqual(reloaded.pinnedTabs.value,[])
    setActivePinia(createPinia())
    assert.deepEqual(useWorkspacePanel().pinnedTabs.value,[])
    assert.equal(useWorkspacePanel().activeTab.value,'settings')
})