import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
    MANIFEST_CACHE_MAX_CLOCK_SKEW_MS,
    MANIFEST_CACHE_MAX_ENTRIES,
    MANIFEST_CACHE_REWRITE_THROTTLE_MS,
    MANIFEST_CACHE_STORAGE_KEY,
    MANIFEST_CACHE_TTL_MS,
    areManifestViewsEqual,
    canonicalSerialize,
    deleteCachedManifest,
    extractViewIdFromActivatedKey,
    isValidManifestEntry,
    makeActivatedViewKey,
    readCachedManifest,
    readCachedManifestPair,
    resolveManifestErrorAction,
    sanitizeManifestViews,
    shouldHydrateAgentOnSwitch,
    validateManifestSdkVersion,
    writeCachedManifest,
    writeCachedManifestPair,
    type StorageLike,
} from '../src/extensions/manifest-cache.ts'
import {
    findExtensionViewById,
    getExtensionViewsBySlot,
    globalManifestHydrated,
    globalManifestLoaded,
    globalManifestViews,
    isExtensionViewActive,
    manifestViews,
} from '../src/extensions/extension-registry.ts'
import type { ExtensionUiManifestEntry } from '../src/extensions/types.ts'

function createMemoryStorage(opts?: { failAfterKeys?: number; alwaysThrowOnSet?: boolean }): {
    storage: StorageLike
    setCalls: number
    data: Map<string, string>
} {
    const data = new Map<string, string>()
    let setCalls = 0
    const storage: StorageLike = {
        getItem(key) {
            return data.get(key) ?? null
        },
        setItem(key, value) {
            setCalls++
            if (opts?.alwaysThrowOnSet) {
                throw new Error('QuotaExceededError')
            }
            if (opts?.failAfterKeys !== undefined) {
                const parsed = JSON.parse(value) as { entries?: Record<string, unknown> }
                if (parsed?.entries && Object.keys(parsed.entries).length > opts.failAfterKeys) {
                    throw new Error('QuotaExceededError')
                }
            }
            data.set(key, value)
        },
        removeItem(key) {
            data.delete(key)
        },
    }
    return {
        storage,
        get setCalls() {
            return setCalls
        },
        data,
    }
}

function makeView(overrides: Partial<ExtensionUiManifestEntry> = {}): ExtensionUiManifestEntry {
    return {
        extensionId: 'scheduler',
        extensionName: 'Scheduler',
        id: 'cron',
        slot: 'sidebar-page',
        mode: 'bundle',
        order: 20,
        url: '/api/extensions/scheduler/ui/cron.mjs?v=abc123',
        hash: 'abc123',
        label: { 'zh-CN': '定时任务', en: 'Cron' },
        iconSvg: '<svg viewBox="0 0 24 24"></svg>',
        match: { toolNames: ['cron'], detailsKey: 'cronJob' },
        ...overrides,
    }
}

test('canonicalSerialize and areManifestViewsEqual handle property order, undefined/symbol/fn, and detect real diffs', () => {
    assert.equal(canonicalSerialize(undefined), 'null')
    assert.equal(canonicalSerialize([undefined, Symbol('s'), () => {}]), '[null,null,null]')

    const a = makeView({
        label: { 'zh-CN': '定时任务', en: 'Cron' },
        match: { detailsKey: 'cronJob', toolNames: ['cron', 'timer'] },
        endpoint: undefined,
    })
    const b: ExtensionUiManifestEntry = {
        hash: 'abc123',
        order: 20,
        mode: 'bundle',
        slot: 'sidebar-page',
        id: 'cron',
        extensionName: 'Scheduler',
        extensionId: 'scheduler',
        url: '/api/extensions/scheduler/ui/cron.mjs?v=abc123',
        iconSvg: '<svg viewBox="0 0 24 24"></svg>',
        label: { en: 'Cron', 'zh-CN': '定时任务' },
        match: { toolNames: ['cron', 'timer'], detailsKey: 'cronJob' },
    }

    assert.equal(canonicalSerialize(a), canonicalSerialize(b))
    assert.equal(areManifestViewsEqual([a], [b]), true)

    assert.equal(areManifestViewsEqual([a], [makeView({ hash: 'def456' })]), false)
    assert.equal(areManifestViewsEqual([a], [makeView({ label: { 'zh-CN': '计划', en: 'Cron' } })]), false)
    assert.equal(areManifestViewsEqual([a], [makeView({ iconSvg: '<svg/>' })]), false)
    assert.equal(areManifestViewsEqual([a], [makeView({ order: 21 })]), false)
    assert.equal(areManifestViewsEqual([a], [makeView({ match: { detailsKey: 'cronJob', toolNames: ['timer', 'cron'] } })]), false)
    assert.equal(areManifestViewsEqual([a], [makeView({ endpoint: '/api/extensions/scheduler/plans' })]), false)
    assert.equal(
        areManifestViewsEqual([a, makeView({ id: 'second' })], [makeView({ id: 'second' }), a]),
        false,
    )
})

test('readCachedManifest / writeCachedManifest / deleteCachedManifest isolate gateways & agents and enforce TTL & sdkVersion', () => {
    const mem = createMemoryStorage()
    const now = 1_700_000_000_000
    const withoutIcon = (v: ExtensionUiManifestEntry): ExtensionUiManifestEntry => {
        const { iconSvg: _icon, ...rest } = v
        return rest
    }
    const globalViews = [withoutIcon(makeView())]
    const agentViews = [withoutIcon(makeView({ slot: 'chat-dock', id: 'dock', extensionId: 'goal' }))]

    assert.equal(writeCachedManifest('https://gw-a', undefined, 1, globalViews, { storage: mem.storage, now }), true)
    assert.equal(writeCachedManifest('https://gw-a', 'agent-1', 1, agentViews, { storage: mem.storage, now }), true)

    assert.deepEqual(readCachedManifest('https://gw-a', undefined, 1, { storage: mem.storage, now })?.views, globalViews)
    assert.deepEqual(readCachedManifest('https://gw-a', 'agent-1', 1, { storage: mem.storage, now })?.views, agentViews)

    // readCachedManifestPair 单次反序列化同时返回 global 与 agent
    let getCalls = 0
    let setCalls = 0
    const countingStorage: StorageLike = {
        getItem(k) {
            getCalls++
            return mem.storage.getItem(k)
        },
        setItem(k, v) {
            setCalls++
            mem.storage.setItem(k, v)
        },
        removeItem(k) {
            mem.storage.removeItem(k)
        },
    }
    const pair = readCachedManifestPair('https://gw-a', 'agent-1', 1, { storage: countingStorage, now })
    assert.equal(getCalls, 1)
    assert.deepEqual(pair.global?.views, globalViews)
    assert.deepEqual(pair.agent?.views, agentViews)

    // writeCachedManifestPair 单次读写合并持久化 agent + global
    getCalls = 0
    setCalls = 0
    const pairWriteViews = [withoutIcon(makeView({ hash: 'pair-hash-1' }))]
    const pairGlobalViews = [withoutIcon(makeView({ hash: 'pair-global-1' }))]
    assert.equal(
        writeCachedManifestPair(
            'https://gw-pair',
            {
                agent: { agentId: 'agent-p', sdkVersion: 1, views: pairWriteViews },
                global: { sdkVersion: 1, views: pairGlobalViews },
            },
            { storage: countingStorage, now },
        ),
        true,
    )
    assert.equal(getCalls, 1)
    assert.equal(setCalls, 1)
    const pairBack = readCachedManifestPair('https://gw-pair', 'agent-p', 1, { storage: countingStorage, now })
    assert.deepEqual(pairBack.agent?.views, pairWriteViews)
    assert.deepEqual(pairBack.global?.views, pairGlobalViews)

    assert.equal(readCachedManifest('https://gw-b', undefined, 1, { storage: mem.storage, now }), null)
    assert.equal(readCachedManifest('https://gw-a', 'agent-2', 1, { storage: mem.storage, now }), null)
    assert.equal(readCachedManifest('https://gw-a', undefined, 2, { storage: mem.storage, now }), null)

    assert.equal(
        readCachedManifest('https://gw-a', undefined, 1, {
            storage: mem.storage,
            now: now + MANIFEST_CACHE_TTL_MS + 1,
        }),
        null,
    )

    deleteCachedManifest('https://gw-a', 'agent-1', { storage: mem.storage })
    assert.equal(readCachedManifest('https://gw-a', 'agent-1', 1, { storage: mem.storage, now }), null)
    assert.deepEqual(readCachedManifest('https://gw-a', undefined, 1, { storage: mem.storage, now })?.views, globalViews)
})

test('writeCachedManifest throttles identical writes, heals clock rollback, enforces LRU cap, and handles QuotaExceededError', () => {
    const mem = createMemoryStorage()
    const baseNow = 1_700_000_000_000
    const views = [makeView()]

    assert.equal(writeCachedManifest('gw', 'a1', 1, views, { storage: mem.storage, now: baseNow }), true)
    assert.equal(mem.setCalls, 1)

    // Identical write within throttle window skips storage.setItem
    assert.equal(
        writeCachedManifest('gw', 'a1', 1, views, { storage: mem.storage, now: baseNow + MANIFEST_CACHE_REWRITE_THROTTLE_MS - 10 }),
        false,
    )
    assert.equal(mem.setCalls, 1)

    // Clock rollback: updatedAt in future beyond skew is rejected on read and healed on write
    assert.equal(
        readCachedManifest('gw', 'a1', 1, { storage: mem.storage, now: baseNow - MANIFEST_CACHE_MAX_CLOCK_SKEW_MS - 1 }),
        null,
    )
    assert.equal(
        writeCachedManifest('gw', 'a1', 1, views, { storage: mem.storage, now: baseNow - 1000 }),
        true,
    )
    assert.equal(mem.setCalls, 2)

    // Changed views always overwrite even immediately
    assert.equal(
        writeCachedManifest('gw', 'a1', 1, [makeView({ hash: 'new-hash' })], { storage: mem.storage, now: baseNow + 1 }),
        true,
    )
    assert.equal(mem.setCalls, 3)

    // LRU cap eviction at MANIFEST_CACHE_MAX_ENTRIES
    for (let i = 0; i < MANIFEST_CACHE_MAX_ENTRIES + 5; i++) {
        writeCachedManifest('gw', `agent-${i}`, 1, views, { storage: mem.storage, now: baseNow + 100 + i })
    }
    const raw = JSON.parse(mem.data.get(MANIFEST_CACHE_STORAGE_KEY) ?? '{}') as { entries: Record<string, unknown> }
    assert.equal(Object.keys(raw.entries).length, MANIFEST_CACHE_MAX_ENTRIES)
    assert.equal(readCachedManifest('gw', 'a1', 1, { storage: mem.storage, now: baseNow + 200 }), null)
    assert.ok(readCachedManifest('gw', `agent-${MANIFEST_CACHE_MAX_ENTRIES + 4}`, 1, { storage: mem.storage, now: baseNow + 200 }))

    // QuotaExceededError evicts oldest entries until setItem fits
    const quotaMem = createMemoryStorage({ failAfterKeys: 2 })
    writeCachedManifest('gw', 'k1', 1, views, { storage: quotaMem.storage, now: baseNow + 1 })
    writeCachedManifest('gw', 'k2', 1, views, { storage: quotaMem.storage, now: baseNow + 2 })
    assert.equal(writeCachedManifest('gw', 'k3', 1, views, { storage: quotaMem.storage, now: baseNow + 3 }), true)
    assert.equal(readCachedManifest('gw', 'k1', 1, { storage: quotaMem.storage, now: baseNow + 3 }), null)
    assert.ok(readCachedManifest('gw', 'k3', 1, { storage: quotaMem.storage, now: baseNow + 3 }))

    const brokenMem = createMemoryStorage({ alwaysThrowOnSet: true })
    assert.equal(writeCachedManifest('gw', 'k1', 1, views, { storage: brokenMem.storage, now: baseNow }), false)
})

test('isValidManifestEntry and prototype pollution resilience reject malformed entries', () => {
    assert.equal(isValidManifestEntry(makeView()), true)
    assert.equal(isValidManifestEntry(makeView({ id: '' })), false)
    assert.equal(isValidManifestEntry(makeView({ extensionId: 'ext\0bad' })), false)
    assert.equal(isValidManifestEntry(makeView({ id: 'view\0bad' })), false)
    assert.equal(isValidManifestEntry(makeView({ mode: 'invalid' as any })), false)
    assert.equal(isValidManifestEntry(makeView({ mode: 'bundle', url: '' })), false)
    assert.equal(isValidManifestEntry(makeView({ mode: 'bundle', hash: '' })), false)
    assert.equal(isValidManifestEntry(makeView({ match: { toolNames: 'cron' as any } })), false)
    assert.equal(isValidManifestEntry(makeView({ match: { customTypes: [123 as any] } })), false)
    // Declarative sidebar-session-bucket endpoint validation
    assert.equal(
        isValidManifestEntry(makeView({ slot: 'sidebar-session-bucket', mode: 'declarative', url: undefined, hash: undefined, endpoint: '/api/extensions/scheduler/plans' })),
        true,
    )
    assert.equal(
        isValidManifestEntry(makeView({ slot: 'sidebar-session-bucket', mode: 'declarative', url: undefined, hash: undefined, endpoint: 'https://evil.com/api/plans' })),
        false,
    )
    assert.equal(
        isValidManifestEntry(makeView({ slot: 'sidebar-session-bucket', mode: 'declarative', url: undefined, hash: undefined, endpoint: '//evil.com/api/plans' })),
        false,
    )
    assert.equal(
        isValidManifestEntry(makeView({ slot: 'sidebar-session-bucket', mode: 'declarative', url: undefined, hash: undefined, endpoint: '/api/../admin' })),
        false,
    )
    assert.equal(
        isValidManifestEntry(makeView({ slot: 'sidebar-session-bucket', mode: 'declarative', url: undefined, hash: undefined, endpoint: undefined })),
        false,
    )

    // iconSvg sanitization on both live ingestion and cache hydration (fails closed without DOMParser)
    const dirtySvgView = makeView({
        iconSvg: '<svg viewBox="0 0 24 24" onload="alert(1)"><script>evil()</script><path d="M1 1"/></svg>',
    })
    const liveClean = sanitizeManifestViews([dirtySvgView, makeView({ endpoint: '//evil.com/x' })])
    assert.equal(liveClean.length, 1)
    assert.equal(liveClean[0].iconSvg, undefined)

    const svgMem = createMemoryStorage()
    const svgNow = 1_700_000_000_000
    svgMem.data.set(
        MANIFEST_CACHE_STORAGE_KEY,
        JSON.stringify({
            version: 1,
            entries: {
                'gw\0global': {
                    sdkVersion: 1,
                    updatedAt: svgNow,
                    views: [dirtySvgView, makeView({ id: 'bad-svg', iconSvg: '<img src=x onerror=alert(1)>' })],
                },
            },
        }),
    )
    const hydratedSvg = readCachedManifest('gw', undefined, 1, { storage: svgMem.storage, now: svgNow })
    assert.ok(hydratedSvg)
    assert.equal(hydratedSvg.views[0].iconSvg, undefined)
    assert.equal(hydratedSvg.views[1].iconSvg, undefined)

    const mem = createMemoryStorage()
    const now = 1_700_000_000_000
    // Malicious __proto__ key and invalid entry inside stored JSON
    mem.data.set(
        MANIFEST_CACHE_STORAGE_KEY,
        JSON.stringify({
            version: 1,
            entries: {
                __proto__: { polluted: true },
                'gw\0global': {
                    sdkVersion: 1,
                    updatedAt: now,
                    views: [makeView({ match: { toolNames: 'not-an-array' as any } })],
                },
            },
        }),
    )
    assert.equal(readCachedManifest('gw', undefined, 1, { storage: mem.storage, now }), null)
    assert.equal(({} as any).polluted, undefined)
})

test('state-machine helpers handle activatedKeys, rapid A->B->A switch, and error fail-closed rules', () => {
    const k1 = makeActivatedViewKey('group:panel', 'hash1')
    assert.equal(extractViewIdFromActivatedKey(k1), 'group:panel')
    assert.equal(extractViewIdFromActivatedKey('legacy-no-sep'), 'legacy-no-sep')

    // Rapid switch A -> B (hydrated) -> A (lastHydratedAgentId === 'B', even while lastNetworkVerifiedAgentId === 'A')
    assert.equal(shouldHydrateAgentOnSwitch('A', 'B'), true)
    assert.equal(shouldHydrateAgentOnSwitch('B', 'B'), false)
    assert.equal(shouldHydrateAgentOnSwitch(undefined, 'B'), false)

    // 401/403 always clears both agent and global views even on cold hydrated start
    assert.deepEqual(
        resolveManifestErrorAction({
            statusCode: 401,
            agentId: 'a1',
            lastNetworkVerifiedAgentId: undefined,
            lastHydratedAgentId: 'a1',
        }),
        { clearAgent: true, clearGlobal: true, deleteAgentCache: false },
    )
    assert.deepEqual(
        resolveManifestErrorAction({
            statusCode: 403,
            agentId: 'a1',
            lastNetworkVerifiedAgentId: 'a1',
            lastHydratedAgentId: 'a1',
        }),
        { clearAgent: true, clearGlobal: true, deleteAgentCache: false },
    )

    // 404 deletes agent cache and clears agent views
    assert.deepEqual(
        resolveManifestErrorAction({
            statusCode: 404,
            agentId: 'a1',
            lastNetworkVerifiedAgentId: undefined,
            lastHydratedAgentId: 'a1',
        }),
        { clearAgent: true, clearGlobal: false, deleteAgentCache: true },
    )

    // Transient network error on initial cold boot keeps hydrated views for same agentId
    assert.deepEqual(
        resolveManifestErrorAction({
            statusCode: undefined,
            agentId: 'a1',
            lastNetworkVerifiedAgentId: undefined,
            lastHydratedAgentId: 'a1',
        }),
        { clearAgent: false, clearGlobal: false, deleteAgentCache: false },
    )

    // Transient network error after switching from a verified agent fails closed
    assert.deepEqual(
        resolveManifestErrorAction({
            statusCode: undefined,
            agentId: 'a2',
            lastNetworkVerifiedAgentId: 'a1',
            lastHydratedAgentId: 'a2',
        }),
        { clearAgent: true, clearGlobal: false, deleteAgentCache: false },
    )
})

test('globalManifestHydrated prevents empty or partial hydrated global cache from falling back to stale agent cache', () => {
    const prevManifest = manifestViews.value
    const prevGlobal = globalManifestViews.value
    const prevLoaded = globalManifestLoaded.value
    const prevHydrated = globalManifestHydrated.value
    try {
        globalManifestLoaded.value = false
        globalManifestHydrated.value = true
        globalManifestViews.value = []
        manifestViews.value = [makeView({ extensionId: 'hooks', id: 'hooks', slot: 'sidebar-page', hash: 'h1' })]

        assert.equal(getExtensionViewsBySlot('sidebar-page').length, 0)
        assert.equal(findExtensionViewById('hooks', 'hooks'), undefined)
        assert.equal(
            isExtensionViewActive({ extensionId: 'hooks', id: 'hooks', hash: 'h1', slot: 'sidebar-page' }),
            false,
        )

        // Partial global cache: viewA globally disabled, viewB enabled; stale agent cache still has viewA
        globalManifestViews.value = [makeView({ extensionId: 'extB', id: 'viewB', slot: 'sidebar-page', hash: 'hb' })]
        manifestViews.value = [
            makeView({ extensionId: 'extA', id: 'viewA', slot: 'sidebar-page', hash: 'ha' }),
            makeView({ extensionId: 'extB', id: 'viewB', slot: 'sidebar-page', hash: 'hb' }),
        ]
        assert.equal(findExtensionViewById('extA', 'viewA'), undefined)
        assert.equal(findExtensionViewById('extB', 'viewB')?.extensionId, 'extB')
    } finally {
        manifestViews.value = prevManifest
        globalManifestViews.value = prevGlobal
        globalManifestLoaded.value = prevLoaded
        globalManifestHydrated.value = prevHydrated
    }
})

test('SWR wiring guards in useAppInit, ExtensionRouteHostView, bundle-cache, and extension-runtime', () => {
    const appInitSrc = readFileSync(resolve('src/composables/useAppInit.ts'), 'utf-8')
    const routeHostSrc = readFileSync(resolve('src/components/extensions/ExtensionRouteHostView.vue'), 'utf-8')
    const runtimeSrc = readFileSync(resolve('src/composables/extensions/extension-runtime.ts'), 'utf-8')
    const bundleCacheSrc = readFileSync(resolve('src/composables/extensions/bundle-cache.ts'), 'utf-8')

    const hydrateIdx = appInitSrc.indexOf('hydrateExtensionUiManifestFromCache(')
    const loadAgentsIdx = appInitSrc.indexOf('agentsState.loadAgents()')
    const refreshIdx = appInitSrc.indexOf('refreshExtensionUiManifest(')
    assert.ok(hydrateIdx !== -1 && loadAgentsIdx !== -1 && refreshIdx !== -1)
    assert.ok(hydrateIdx < loadAgentsIdx && loadAgentsIdx < refreshIdx)
    assert.match(appInitSrc, /globalOnly:\s*true/)
    assert.match(appInitSrc, /resetExtensionUiManifestState\(/)

    assert.match(routeHostSrc, /const ready = computed\(\(\) => Boolean\(entry\.value\) \|\| manifestLoaded\.value\)/)
    assert.match(routeHostSrc, /if \(manifestLoaded\.value && !entry\.value && !manifestError\.value\)/)
    assert.doesNotMatch(routeHostSrc, /onMounted\(/)
    const retryBody = /async function retryLoad\(\)\s*\{[\s\S]*?\n\}/.exec(routeHostSrc)?.[0] ?? ''
    assert.ok(retryBody.length > 0)
    assert.doesNotMatch(retryBody, /router\.replace/)

    assert.match(runtimeSrc, /pendingForceGlobal/)
    assert.match(runtimeSrc, /pendingNotifyOtherAgents/)
    assert.match(runtimeSrc, /seenInitialHelloOk/)
    assert.match(runtimeSrc, /areManifestViewsEqual\(manifestViews\.value, nextViews\)/)
    assert.match(runtimeSrc, /areManifestViewsEqual\(globalManifestViews\.value, nextGlobalViews\)/)
    assert.match(runtimeSrc, /writeCachedManifest\(currentGatewayKey, agentId, agentCheck\.sdkVersion, nextViews\)/)
    assert.match(runtimeSrc, /writeCachedManifestPair\(currentGatewayKey,\s*\{[\s\S]*agent:\s*\{ agentId, sdkVersion: agentCheck\.sdkVersion, views: nextViews \}[\s\S]*global:\s*\{ sdkVersion: globalCheck\.sdkVersion, views: nextGlobalViews \}/)
    assert.match(runtimeSrc, /writeCachedManifest\(gatewayKey, agentId \|\| undefined, check\.sdkVersion, views\)/)
    assert.doesNotMatch(runtimeSrc, /writeCachedManifest\([^)]*HOST_EXTENSION_UI_SDK_VERSION/)
    assert.equal((runtimeSrc.match(/validateManifestSdkVersion\(/g) ?? []).length, 3)
    assert.match(runtimeSrc, /shouldHydrateAgentOnSwitch\(agentId, lastHydratedAgentId\)/)
    // Gateway-level sdkVersion mismatch on agent refresh fails closed globally too
    assert.match(
        runtimeSrc,
        /if \(!agentCheck\.ok\) \{[\s\S]*?deleteGatewayManifests\(currentGatewayKey\)[\s\S]*?nextErrViews = \[\][\s\S]*?nextErrGlobalViews = \[\][\s\S]*?globalManifestLoaded\.value = false[\s\S]*?globalManifestHydrated\.value = false[\s\S]*?pendingForceGlobal = true/,
    )

    // B4 & B5: gatewayChanged is inside try/finally and gatewayEpoch bumps unconditionally on gatewayChanged
    const refreshFn = /export async function refreshExtensionUiManifest\([\s\S]*?\n\}/.exec(runtimeSrc)?.[0] ?? ''
    assert.ok(refreshFn.length > 0)
    const tryIdx = refreshFn.indexOf('try {')
    const gwChangedIdx = refreshFn.indexOf('if (gatewayChanged)')
    assert.ok(tryIdx !== -1 && gwChangedIdx !== -1 && tryIdx < gwChangedIdx)
    const gwBlock = /if \(gatewayChanged\) \{[\s\S]*?\n\s{8}\} else if/.exec(refreshFn)?.[0] ?? ''
    assert.ok(gwBlock.includes('gatewayEpoch.value += 1'))
    assert.doesNotMatch(gwBlock, /if \(seq === manifestRequestSeq\) \{\s*gatewayEpoch\.value \+= 1/)

    // B15 + A2: ExtensionViewHost remount watch tracks fromGlobalView, entry.slot, and isolates gatewayEpoch for isolated hosts
    const viewHostSrc = readFileSync(resolve('src/components/extensions/ExtensionViewHost.vue'), 'utf-8')
    const remountWatch = /watch\(\s*\[[\s\S]*?getExtensionScopeEpoch\(extId\)[\s\S]*?\],\s*\(\) => \{\s*void resolveAndMount\(\)\s*\}/.exec(viewHostSrc)?.[0] ?? ''
    assert.ok(remountWatch.includes('props.fromGlobalView'))
    assert.ok(remountWatch.includes('props.entry?.slot'))
    assert.ok(remountWatch.includes('props.isolated ? gatewayEpoch.value : getExtensionScopeEpoch(extId)'))

    // AgentDetail & manifestVersion isolation: switching chat agent does not bump manifestVersion or remount AgentDetail
    const commitDiffFn = /function commitManifestDiff\([\s\S]*?\n\}/.exec(runtimeSrc)?.[0] ?? ''
    assert.ok(commitDiffFn.includes('if (globalChanged || effectiveGlobalChanged || opts?.bumpVersionEvenIfUnchanged)'))
    assert.ok(commitDiffFn.includes('appliedGlobalViews = effectiveGlobalViews'))
    const agentDetailSrc = readFileSync(resolve('src/components/agents/AgentDetail.vue'), 'utf-8')
    assert.doesNotMatch(agentDetailSrc, /agentsSelectedId/)
    assert.match(agentDetailSrc, /\[\(\) => props\.agentId, manifestVersion\]/)
    assert.match(agentDetailSrc, /:isolated="true"/)
    assert.match(agentDetailSrc, /const closeEditModal = \(\) => \{\s*showEditModal\.value = false\s*editBaselineWorkspace = null\s*\}/)
    assert.match(agentDetailSrc, /watch\(\(\) => props\.agentId, \(\) => \{\s*closeEditModal\(\)\s*\}\)/)
    assert.match(agentDetailSrc, /@close="closeEditModal"/)

    assert.match(bundleCacheSrc, /isLocalServerBootFailed\(\)/)
})

test('E-08 & E-07: validateManifestSdkVersion fails closed on mismatch/missing version and rejects unsupported modes', () => {
    const validView = makeView()
    const okRes = validateManifestSdkVersion({ sdkVersion: 1, views: [validView] }, 1, 'global')
    assert.equal(okRes.ok, true)
    if (okRes.ok) {
        assert.equal(okRes.sdkVersion, 1)
        assert.equal(okRes.views.length, 1)
    }

    // Mismatched, missing, non-number, or null/undefined responses all fail closed
    assert.equal(validateManifestSdkVersion({ sdkVersion: 2, views: [validView] }, 1, 'global').ok, false)
    assert.equal(validateManifestSdkVersion({ sdkVersion: 0, views: [validView] }, 1, 'agent:a1').ok, false)
    assert.equal(validateManifestSdkVersion({ views: [validView] } as any, 1, 'global').ok, false)
    assert.equal(validateManifestSdkVersion({ sdkVersion: '1', views: [validView] } as any, 1, 'global').ok, false)
    assert.equal(validateManifestSdkVersion(null, 1, 'global').ok, false)
    assert.equal(validateManifestSdkVersion(undefined, 1, 'global').ok, false)

    // Unsupported view modes are rejected by manifest validator.
    assert.equal(isValidManifestEntry(makeView({ mode: 'unknown-mode' as any })), false)
    assert.equal(isValidManifestEntry(makeView({ mode: 'bundle' })), true)
})

test('manifest recognizes the bundle chat header center and validates category match', () => {
    const view = {
        extensionId: 'demo', id: 'center', mode: 'bundle', slot: 'chat-header-center',
        url: '/api/extensions/demo/ui/center.mjs', hash: 'abc', match: { sessionCategory: 'special' },
    }
    assert.equal(isValidManifestEntry(view), true)
    assert.equal(isValidManifestEntry({ ...view, mode: 'declarative' }), false)
    assert.equal(isValidManifestEntry({ ...view, slot: 'chat-mobile-top', mode: 'declarative' }), false)
    const mobile = { ...view, slot: 'chat-mobile-top' as const }
    assert.equal(sanitizeManifestViews([{ ...mobile, hideHeaderBorder: true }])[0]?.hideHeaderBorder, true)
    assert.equal(sanitizeManifestViews([mobile])[0]?.hideHeaderBorder, undefined)
    assert.equal(sanitizeManifestViews([{ ...mobile, overlayHeader: true }])[0]?.overlayHeader, true)
    assert.equal(sanitizeManifestViews([mobile])[0]?.overlayHeader, undefined)
    assert.equal(isValidManifestEntry({ ...view, match: { sessionCategory: false } }), false)
    assert.equal(isValidManifestEntry({ ...view, match: { sessionCategory: ' ' } }), false)
    for (const slot of ['tool-card', 'message-block', 'agent-tab', 'headless', 'sidebar-page', 'create-action']) {
        assert.equal(isValidManifestEntry({ ...view, slot }), false)
    }
    for (const slot of ['chat-header-action', 'chat-header-center', 'chat-mobile-top', 'chat-dock', 'chat-message-footer', 'chat-input-action', 'workspace-tab', 'session-settings']) {
        assert.equal(isValidManifestEntry({ ...view, slot }), true)
    }
})
