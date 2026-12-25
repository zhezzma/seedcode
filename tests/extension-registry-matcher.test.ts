import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
    findExtensionViewById,
    findToolCardView,
    getExtensionViewsBySlot,
    GLOBAL_VIEW_SLOTS,
    globalManifestHydrated,
    globalManifestLoaded,
    globalManifestViews,
    isExtensionViewActive,
    manifestViews,
    registerExtensionCommand,
    registerExtensionTriggerProvider,
    registeredExtensionCommands,
    registeredTriggerProviders,
} from '../src/extensions/extension-registry.ts'

test('findToolCardView matches toolNamePrefixes before detailsKey and honors excludeToolNames (R-03)', () => {
    const prev = manifestViews.value
    try {
        manifestViews.value = [
            {
                extensionId: 'subagents',
                extensionName: 'Subagents',
                id: 'subagent-tool-card',
                slot: 'tool-card',
                mode: 'bundle',
                order: 10,
                match: { toolNames: ['subagent'], detailsKey: 'agentTrace' },
            },
            {
                extensionId: 'acp-agents',
                extensionName: 'ACP Agents',
                id: 'acp-tool-card',
                slot: 'tool-card',
                mode: 'bundle',
                order: 20,
                match: { toolNamePrefixes: ['acp_'], excludeToolNames: ['acp_status', 'acp_login'] },
            },
        ]

        // Calling phase before details arrives: acp_codex matches acp-agents via prefix
        assert.equal(findToolCardView('acp_codex', undefined)?.extensionId, 'acp-agents')
        // With agentTrace details: acp_fanout still prefers acp-agents over subagents detailsKey fallback
        assert.equal(findToolCardView('acp_fanout', { agentTrace: true })?.extensionId, 'acp-agents')
        // Excluded tools do NOT match acp-agents
        assert.equal(findToolCardView('acp_status', undefined), undefined)
        assert.equal(findToolCardView('acp_login', undefined), undefined)
        // subagent matches subagents
        assert.equal(findToolCardView('subagent', undefined)?.extensionId, 'subagents')
        // Unknown tool with detailsKey still falls back to subagents
        assert.equal(findToolCardView('custom_delegate', { agentTrace: true })?.extensionId, 'subagents')
    } finally {
        manifestViews.value = prev
    }
})

test('sidebar-section and page are global slots resolved from globalManifestViews', () => {
    const prevGlobal = globalManifestViews.value
    const prevLoaded = globalManifestLoaded.value
    try {
        assert.equal(GLOBAL_VIEW_SLOTS.has('sidebar-section'), true)
        assert.equal(GLOBAL_VIEW_SLOTS.has('page'), true)
        globalManifestLoaded.value = true
        globalManifestViews.value = [
            {
                extensionId: 'spaces',
                extensionName: '空间',
                id: 'sidebar',
                slot: 'sidebar-section',
                mode: 'bundle',
                order: 20,
                hash: 'h1',
            },
            {
                extensionId: 'spaces',
                extensionName: '空间',
                id: 'app',
                slot: 'page',
                mode: 'bundle',
                order: 30,
                hash: 'h2',
            },
        ]
        assert.equal(getExtensionViewsBySlot('sidebar-section').length, 1)
        assert.equal(getExtensionViewsBySlot('sidebar-section')[0]?.id, 'sidebar')
        assert.equal(findExtensionViewById('spaces', 'app')?.slot, 'page')
        assert.equal(
            isExtensionViewActive({ extensionId: 'spaces', id: 'app', hash: 'h2', slot: 'page' }),
            true,
        )
    } finally {
        globalManifestViews.value = prevGlobal
        globalManifestLoaded.value = prevLoaded
    }
})

test('when agent manifest is loaded before global manifest, list/route/active resolution stay consistent', () => {
    const prevManifest = manifestViews.value
    const prevGlobal = globalManifestViews.value
    const prevLoaded = globalManifestLoaded.value
    const prevHydrated = globalManifestHydrated.value
    try {
        globalManifestLoaded.value = false
        globalManifestHydrated.value = false
        globalManifestViews.value = []
        manifestViews.value = [
            {
                extensionId: 'spaces',
                extensionName: '空间',
                id: 'sidebar',
                slot: 'sidebar-section',
                mode: 'bundle',
                order: 20,
                hash: 'hs1',
            },
            {
                extensionId: 'spaces',
                extensionName: '空间',
                id: 'app',
                slot: 'page',
                mode: 'bundle',
                order: 25,
                hash: 'hp1',
            },
        ]

        // 侧栏列表、路由解析与活跃判定三者完全一致
        assert.equal(getExtensionViewsBySlot('sidebar-section').length, 1)
        assert.equal(findExtensionViewById('spaces', 'app')?.slot, 'page')
        assert.equal(
            isExtensionViewActive({ extensionId: 'spaces', id: 'app', hash: 'hp1', slot: 'page' }),
            true,
        )
        assert.equal(
            isExtensionViewActive({ extensionId: 'spaces', id: 'app', hash: 'hp1' }),
            true,
        )

        // 一旦全局清单明确已加载且为空，三者统一返回空/不可用
        globalManifestLoaded.value = true
        assert.equal(getExtensionViewsBySlot('sidebar-section').length, 0)
        assert.equal(findExtensionViewById('spaces', 'app'), undefined)
        assert.equal(
            isExtensionViewActive({ extensionId: 'spaces', id: 'app', hash: 'hp1', slot: 'page' }),
            false,
        )
        assert.equal(
            isExtensionViewActive({ extensionId: 'spaces', id: 'app', hash: 'hp1' }),
            false,
        )
    } finally {
        manifestViews.value = prevManifest
        globalManifestViews.value = prevGlobal
        globalManifestLoaded.value = prevLoaded
        globalManifestHydrated.value = prevHydrated
    }
})

test('sidebar-section, page setTitle, and cross-route fillInput wiring guards', () => {
    const sidebarSrc = readFileSync(resolve('src/components/AppSidebar.vue'), 'utf-8')
    const routeHostSrc = readFileSync(resolve('src/components/extensions/ExtensionRouteHostView.vue'), 'utf-8')
    const runtimeSrc = readFileSync(resolve('src/composables/extensions/extension-runtime.ts'), 'utf-8')
    const chatInputSrc = readFileSync(resolve('src/composables/useChatInput.ts'), 'utf-8')
    const homeViewSrc = readFileSync(resolve('src/views/HomeView.vue'), 'utf-8')

    assert.match(sidebarSrc, /getExtensionViewsBySlot\('sidebar-section'\)/)
    assert.match(sidebarSrc, /collapsed:\s*isCollapsed\.value/)
    assert.match(sidebarSrc, /closeSidebar:\s*closeSidebarDrawer/)
    assert.match(routeHostSrc, /ROUTABLE_SLOTS\s*=\s*new Set\(\['sidebar-page',\s*'create-action',\s*'page'\]\)/)
    assert.match(routeHostSrc, /setTitle/)
    assert.match(routeHostSrc, /titleContextKey/)
    assert.doesNotMatch(routeHostSrc, /route\.fullPath/)
    assert.match(runtimeSrc, /'sidebar-section'/)
    assert.match(runtimeSrc, /resolveChatDraftKeyFromPath/)
    assert.match(runtimeSrc, /let pendingNavTargetKey: string \| null = null/)
    assert.match(runtimeSrc, /let pendingNavSeq = 0/)
    assert.match(runtimeSrc, /if \(pendingNavSeq === navSeq\) pendingNavTargetKey = null/)
    assert.match(runtimeSrc, /useChatInput\(\)\.fillInput\(text,\s*\{\s*targetKey\s*\}\)/)
    assert.match(chatInputSrc, /pendingPrefill: \{ text: string; targetKey: string \} \| null/)
    assert.doesNotMatch(chatInputSrc, /PREFILL_TTL_MS/)
    assert.match(chatInputSrc, /if \(current\.targetKey !== targetKey\) return null/)
    assert.match(chatInputSrc, /const applyPendingPrefillForSession =/)
    assert.match(homeViewSrc, /applyPendingPrefillForSession\(sessionkey\)/)
    assert.match(chatInputSrc, /const prefill = consumePendingPrefill\(key\)[\s\S]{0,160}flushPendingDraft\(\)/)
})

test('unregistering commands and providers removes only their own registration', () => {
    const oldCommands = registeredExtensionCommands.value
    const oldProviders = registeredTriggerProviders.value
    try {
        registeredExtensionCommands.value = []
        registeredTriggerProviders.value = []
        const old = registerExtensionCommand('demo', { name: 'run' } as any)
        const replacement = registerExtensionCommand('demo', { name: 'run' } as any)
        const other = registerExtensionCommand('other', { name: 'run' } as any)
        old()
        assert.equal(registeredExtensionCommands.value.length, 2)
        replacement()
        assert.deepEqual(registeredExtensionCommands.value.map(c => c.extensionId), ['other'])
        other()
        assert.equal(registeredExtensionCommands.value.length, 0)
        const removeA = registerExtensionTriggerProvider('demo', {} as any)
        const removeB = registerExtensionTriggerProvider('demo', {} as any)
        removeA()
        assert.equal(registeredTriggerProviders.value.length, 1)
        removeB()
        assert.equal(registeredTriggerProviders.value.length, 0)
    } finally {
        registeredExtensionCommands.value = oldCommands
        registeredTriggerProviders.value = oldProviders
    }
})

test('chat-header-center matches native session category without requiring owner binding', () => {
    const previous = manifestViews.value
    try {
        manifestViews.value = [{
            extensionId: 'demo', extensionName: 'Demo', id: 'avatar',
            slot: 'chat-header-center', mode: 'bundle', order: 0,
            match: { sessionCategory: 'special' },
        }]
        assert.equal(getExtensionViewsBySlot('chat-header-center', { sessionCategory: 'special' }).length, 1)
        assert.equal(getExtensionViewsBySlot('chat-header-center', { sessionCategory: 'default' }).length, 0)
        assert.equal(getExtensionViewsBySlot('chat-header-center', { sessionOwner: 'demo' }).length, 0)
        assert.equal(getExtensionViewsBySlot('chat-header-center').length, 0)
        manifestViews.value[0]!.match = { sessionCategory: 'special', sessionOwner: 'demo' }
        assert.equal(getExtensionViewsBySlot('chat-header-center', { sessionCategory: 'special' }).length, 0)
        assert.equal(getExtensionViewsBySlot('chat-header-center', { sessionOwner: 'demo', sessionCategory: 'special' }).length, 1)
    } finally {
        manifestViews.value = previous
    }
})
