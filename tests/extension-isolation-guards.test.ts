import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
    ensureLayeredExtensionCss,
    isSafeApiEndpoint,
    resolveExtensionApiPath,
    sanitizeExtensionSvg,
    verifyBundleContentHash,
} from '../src/extensions/extension-guards.ts'
import { sha256BytesHex, sha256Hex } from '../src/utils/sha256.ts'
import {
    clearExtensionGhostSuggestion,
    connectionTooltipLines,
    findExtensionViewById,
    getExtensionConnectionTooltipLines,
    getExtensionGhostSuggestion,
    getExtensionViewsBySlot,
    ghostSuggestions,
    globalManifestLoaded,
    globalManifestViews,
    isExtensionViewActive,
    manifestViews,
    matchesExtensionCacheKey,
} from '../src/extensions/extension-registry.ts'

test('isExtensionViewActive tracks manifest presence and hash version', () => {
    const prev = manifestViews.value
    try {
        manifestViews.value = [
            {
                extensionId: 'team-chat',
                extensionName: 'Team Chat',
                id: 'group-session',
                slot: 'chat-dock',
                mode: 'bundle',
                order: 10,
                hash: 'hash-v1',
            },
        ]

        assert.equal(isExtensionViewActive({ extensionId: 'team-chat', id: 'group-session', hash: 'hash-v1' }), true)
        assert.equal(isExtensionViewActive({ extensionId: 'team-chat', id: 'group-session', hash: 'hash-v2' }), false)
        assert.equal(isExtensionViewActive({ extensionId: 'other', id: 'group-session', hash: 'hash-v1' }), false)

        manifestViews.value = []
        assert.equal(isExtensionViewActive({ extensionId: 'team-chat', id: 'group-session', hash: 'hash-v1' }), false)
    } finally {
        manifestViews.value = prev
    }
})

test('extension-runtime, ExtensionViewHost, and bundle-cache enforce async resurrection and eviction guards', () => {
    const runtimeSrc = readFileSync(resolve('src/composables/extensions/extension-runtime.ts'), 'utf-8')
    const hostSrc = readFileSync(resolve('src/components/extensions/ExtensionViewHost.vue'), 'utf-8')
    const cacheSrc = readFileSync(resolve('src/composables/extensions/bundle-cache.ts'), 'utf-8')

    assert.match(runtimeSrc, /seq !== manifestRequestSeq \|\| !isExtensionViewActive\(v\)/)
    assert.match(runtimeSrc, /invokeCreateActionView[\s\S]*await loadExtensionViewModule\(entry\)[\s\S]*if \(!isExtensionViewActive\(entry\)\) return/)
    assert.match(hostSrc, /const entryActive = \(\) => \(props\.isActive \? props\.isActive\(\) : isExtensionViewActive\(props\.entry!\)\)/)
    assert.match(hostSrc, /seq !== mountSeq \|\| !entryActive\(\)/)
    assert.match(cacheSrc, /evictionEpochs\.set\(extensionId/)
    assert.match(cacheSrc, /for \(const k of \[\.\.\.inflightLoads\.keys\(\)\]\)/)
    assert.match(cacheSrc, /let globalCacheEpoch = 0/)
    assert.match(cacheSrc, /globalCacheEpoch \+= 1/)
    assert.match(cacheSrc, /globalCacheEpoch === startGlobalEpoch/)
    assert.match(cacheSrc, /if \(isStillCurrent\(\)\) \{\s*void idbPut\(/)
    assert.doesNotMatch(cacheSrc, /hashVerified/)
    assert.match(cacheSrc, /typeof res\.arrayBuffer === 'function'\s*\?\s*new Uint8Array\(await res\.arrayBuffer\(\)\)\s*:\s*new TextEncoder\(\)\.encode\(await res\.text\(\)\)/)
    assert.match(cacheSrc, /new TextDecoder\(\)\.decode\(bytes\)/)
    assert.match(cacheSrc, /if \(stored\.bytes instanceof Uint8Array\) \{\s*verifyBundleContentHash\(stored\.bytes, wantHash, bundleLabel\)/)
    assert.match(cacheSrc, /const mod = await importCodeAsEsm\(code, entry\.extensionId, entry\.id\)\s*if \(isStillCurrent\(\)\) \{\s*memoryModuleCache\.set\(modKey, mod\)\s*return mod\s*\}/)
    assert.doesNotMatch(cacheSrc, /function isSameOriginAsGateway/)
    assert.doesNotMatch(cacheSrc, /export \{ matchesExtensionCacheKey \}/)
    // Verify actual content before cache or import, independent of proxy-specific HTTP ETags.
    assert.doesNotMatch(cacheSrc, /verifyBundleEtag/)
    const verifyContentIdx = cacheSrc.indexOf('verifyBundleContentHash(fetched.bytes,')
    const idbPutIdx = cacheSrc.indexOf('void idbPut(', verifyContentIdx)
    const importIdx = cacheSrc.indexOf('importCodeAsEsm(code,')
    assert.ok(
        verifyContentIdx !== -1 &&
            idbPutIdx !== -1 &&
            importIdx !== -1 &&
            verifyContentIdx < idbPutIdx &&
            idbPutIdx < importIdx,
    )
    // EX-1: evictExtensionModuleCache 默认保留内容寻址 memoryModuleCache，仅显式 includeMemory 时清理；支持 keepHashes 精准逐出旧 hash
    assert.match(cacheSrc, /evictExtensionModuleCache\(\s*extensionId: string,\s*opts\?: \{ includeMemory\?: boolean; keepHashes\?: ReadonlySet<string> \},?\s*\)/)
    assert.match(cacheSrc, /if \(opts\?\.includeMemory\) \{[\s\S]*memoryModuleCache\.delete\(k\)/)
    assert.match(runtimeSrc, /evictExtensionModuleCache\(extId, \{ includeMemory: true \}\)/)
    // EX-2: mountVue 托管 unmount disposer；invokeCreateActionView 沿用扩展级 scope.disposers（不提前清瞬时 disposers 误杀非阻塞 mod.open）
    assert.match(runtimeSrc, /mountVue:[\s\S]*const disposeMount = trackDisposer\(\(\) => handle\.unmount\(\), true\)/)
    assert.doesNotMatch(runtimeSrc, /transientDisposers/)
    assert.match(runtimeSrc, /invokeCreateActionView[\s\S]*const ctx = createHostContext\(entry\.extensionId,\s*\{\s*fromGlobalView: GLOBAL_VIEW_SLOTS\.has\(entry\.slot\),\s*\}\)/)
    // inflightManifestRefresh reset 清理、trailing-edge 补刷保护，及开启新 task 前合入并清空旧 pendingFollowUpRefresh 防跨 agent 回滚
    assert.match(runtimeSrc, /resetExtensionUiManifestState[\s\S]*inflightManifestRefresh = null\s*pendingFollowUpRefresh = null/)
    assert.match(runtimeSrc, /function takePendingFollowUpRefresh\(\): PendingManifestFollowUp \| null \{[\s\S]*pendingFollowUpRefresh = null\s*return pending\s*\}/)
    assert.match(runtimeSrc, /pendingFollowUpRefresh = \{[\s\S]*const stale = takePendingFollowUpRefresh\(\)\s*if \(stale\?\.forceGlobal\) pendingForceGlobal = true\s*if \(stale\?\.notifyOtherAgents\) pendingNotifyOtherAgents = true/)
    // 先占槽再启动 + 按槽位对象身份清槽（不在初始化器内引用 task，规避 TS2454/TDZ），补刷仅在仍为最新任务时消费
    assert.match(runtimeSrc, /const slot: InflightManifestRefresh = \{ key: taskRefreshKey, promise: Promise\.resolve\(\) \}\s*inflightManifestRefresh = slot\s*slot\.promise = \(async \(\) => \{/)
    assert.doesNotMatch(runtimeSrc, /=== task\)/)
    assert.match(runtimeSrc, /if \(inflightManifestRefresh === slot\) \{\s*inflightManifestRefresh = null\s*\}\s*\/\/[^\n]*\n\s*if \(seq === manifestRequestSeq\) \{\s*const followUp = takePendingFollowUpRefresh\(\)\s*if \(followUp\) \{/)
    assert.match(runtimeSrc, /\}\)\(\)\s*return slot\.promise\s*\}/)
    // E-06e: clearAllBundleCache uses evictionEpochs.clear() alongside globalCacheEpoch += 1
    assert.match(cacheSrc, /globalCacheEpoch \+= 1\s*evictionEpochs\.clear\(\)/)
    // Bundle cache LRU active-view protection, re-entrancy gate, 24h touch, exact open upper bound
    assert.match(runtimeSrc, /const unionForPrune = \[\.\.\.nextGlobalViews, \.\.\.nextViews\]/)
    assert.match(runtimeSrc, /window\.location\?\.origin && window\.location\.origin !== 'null'/)
    assert.match(cacheSrc, /let fullPruneInFlight = false/)
    assert.match(cacheSrc, /!fullPruneInFlight &&/)
    assert.match(cacheSrc, /finally\s*\{\s*if \(shouldRunFullPrune\)\s*\{\s*fullPruneInFlight = false/)
    assert.match(cacheSrc, /IDBKeyRange\.bound\(gatewayPrefix, `\$\{gatewayKey\}\\u0001`, false, true\)/)
    assert.match(cacheSrc, /LRU_TOUCH_INTERVAL_MS = 24 \* 60 \* 60 \* 1000/)
    assert.match(cacheSrc, /if \(now - lastTouch >= LRU_TOUCH_INTERVAL_MS\)/)
    // E-06b: rollbackRecorder/rollbackDisposers removed; rollbackActive/rollbackGhostKeys/rollbackTooltipKeys preserved
    assert.doesNotMatch(runtimeSrc, /rollbackRecorder|rollbackDisposers/)
    assert.match(runtimeSrc, /rollbackActive/)
    assert.match(runtimeSrc, /rollbackGhostKeys/)
    assert.match(runtimeSrc, /rollbackTooltipKeys/)
    assert.match(runtimeSrc, /state:\s*\{[\s\S]*onChange:[\s\S]*if \(!scope\.disposed\) fn\(snap\)/)
    assert.match(runtimeSrc, /env:\s*\{[\s\S]*onChange:[\s\S]*if \(!scope\.disposed\) fn\(snap\)/)
    assert.match(runtimeSrc, /const snap = readStateSnapshot\(\)/)
    assert.match(runtimeSrc, /const snap = readEnvSnapshot\(\)/)
    assert.match(runtimeSrc, /openDrawer:[\s\S]*if \(scope\.disposed\) return \(\) => \{\}/)
    assert.match(runtimeSrc, /setConnectionTooltipLines:[\s\S]*if \(scope\.disposed\) return/)
    assert.match(runtimeSrc, /setGhostSuggestion:[\s\S]*if \(scope\.disposed\) return/)
    assert.match(hostSrc, /defineOptions\(\{\s*inheritAttrs:\s*false\s*\}\)/)
    assert.match(hostSrc, /v-bind="\$attrs"/)
    assert.doesNotMatch(hostSrc, /return String\(Date\.now\(\)\)/)
})

test('matchesExtensionCacheKey strictly matches 4-segment key without cross-extension viewId collision or legacy 3-segment match', () => {
    const originWithPort = 'https://gw.example.com:8443'
    assert.equal(matchesExtensionCacheKey(`${originWithPort}\0tunnel\0panel\0abc123`, 'tunnel'), true)
    // 4 段跨扩展同名 viewId 不误匹配
    assert.equal(matchesExtensionCacheKey(`${originWithPort}\0other-ext\0tunnel\0abc123`, 'tunnel'), false)
    assert.equal(matchesExtensionCacheKey(`${originWithPort}\0other-ext\0panel\0abc123`, 'tunnel'), false)
    // 旧 3 段键返回 false
    assert.equal(matchesExtensionCacheKey(`${originWithPort}\0tunnel\0panel`, 'tunnel'), false)
    assert.equal(matchesExtensionCacheKey(`${originWithPort}\0other-ext\0tunnel`, 'tunnel'), false)
    // 严格 \0 分隔：拒绝旧式冒号分隔键
    assert.equal(matchesExtensionCacheKey(`${originWithPort}:tunnel:panel:abc123`, 'tunnel'), false)
})

test('ghost suggestions & tooltip lines strictly match full sessionKey without suffix bleed and honor wildcard', () => {
    try {
        ghostSuggestions['extA:a:12'] = 'from-a-12'
        ghostSuggestions['extA:*'] = 'global-fallback'
        connectionTooltipLines['extB:a:12'] = ['line-a-12']
        connectionTooltipLines['extB:*'] = ['line-global']

        assert.equal(getExtensionGhostSuggestion('a:12'), 'from-a-12')
        // 绝不因 ":12" 后缀误匹配 "a:12"，而是命中通配符 '*'
        assert.equal(getExtensionGhostSuggestion('12'), 'global-fallback')
        assert.deepEqual(getExtensionConnectionTooltipLines('a:12'), ['line-a-12', 'line-global'])
        assert.deepEqual(getExtensionConnectionTooltipLines('12'), ['line-global'])

        clearExtensionGhostSuggestion('12')
        assert.equal(ghostSuggestions['extA:a:12'], 'from-a-12')
        clearExtensionGhostSuggestion('a:12')
        assert.equal(ghostSuggestions['extA:a:12'], undefined)
    } finally {
        for (const k of Object.keys(ghostSuggestions)) delete ghostSuggestions[k]
        for (const k of Object.keys(connectionTooltipLines)) delete connectionTooltipLines[k]
    }
})

test('global slots stay available from globalManifestViews even when disabled on active chat agent', () => {
    const prevManifest = manifestViews.value
    const prevGlobal = globalManifestViews.value
    try {
        manifestViews.value = []
        globalManifestViews.value = [
            {
                extensionId: 'tunnel',
                extensionName: 'Tunnel',
                id: 'tunnel',
                slot: 'extension-panel',
                mode: 'bundle',
                order: 10,
                hash: 'h1',
            },
            {
                extensionId: 'hooks',
                extensionName: 'Hooks',
                id: 'hooks',
                slot: 'sidebar-page',
                mode: 'bundle',
                order: 10,
                hash: 'h2',
            },
        ]

        assert.equal(findExtensionViewById('tunnel', 'tunnel')?.extensionId, 'tunnel')
        assert.equal(getExtensionViewsBySlot('sidebar-page').length, 1)
        assert.equal(getExtensionViewsBySlot('chat-dock').length, 0)
        assert.equal(
            isExtensionViewActive({ extensionId: 'tunnel', id: 'tunnel', hash: 'h1', slot: 'extension-panel' }),
            true,
        )
    } finally {
        manifestViews.value = prevManifest
        globalManifestViews.value = prevGlobal
    }
})

test('when globalManifestLoaded is true and globalManifestViews is empty, global slots do not fall back to manifestViews', () => {
    const prevManifest = manifestViews.value
    const prevGlobal = globalManifestViews.value
    const prevLoaded = globalManifestLoaded.value
    try {
        globalManifestLoaded.value = true
        globalManifestViews.value = []
        manifestViews.value = [
            {
                extensionId: 'hooks',
                extensionName: 'Hooks',
                id: 'hooks',
                slot: 'sidebar-page',
                mode: 'bundle',
                order: 10,
                hash: 'h2',
            },
        ]

        assert.equal(getExtensionViewsBySlot('sidebar-page').length, 0)
        assert.equal(findExtensionViewById('hooks', 'hooks'), undefined)
        assert.equal(
            isExtensionViewActive({ extensionId: 'hooks', id: 'hooks', hash: 'h2', slot: 'sidebar-page' }),
            false,
        )
    } finally {
        manifestViews.value = prevManifest
        globalManifestViews.value = prevGlobal
        globalManifestLoaded.value = prevLoaded
    }
})

test('static isolation scan: seedcode/src/ contains zero hardcoded extension IDs or ext.* event literals', () => {
    const srcRoot = resolve('src')
    const walk = (dir: string): string[] => {
        const out: string[] = []
        for (const entry of readdirSync(dir)) {
            const full = join(dir, entry)
            const st = statSync(full)
            if (st.isDirectory()) out.push(...walk(full))
            else if (/\.(ts|mts|js|mjs|vue)$/.test(entry)) out.push(full)
        }
        return out
    }
    const concreteExtApiRe = /\/api\/extensions\/(?!ui-manifest\b|market\b|install\b)[a-z][a-z0-9-]+/
    const concreteExtEventRe = /(?:['`]ext\.[a-z][a-z0-9_]+['`]|"ext\.[a-z0-9]+_[a-z0-9_]+")/
    const violations: string[] = []
    for (const file of walk(srcRoot)) {
        const text = readFileSync(file, 'utf-8')
        if (concreteExtApiRe.test(text)) violations.push(`${file}: concrete /api/extensions/<id> literal`)
        if (concreteExtEventRe.test(text)) violations.push(`${file}: concrete ext.<event> literal`)
    }
    assert.deepEqual(violations, [])
})

test('resolveExtensionApiPath enforces strict cross-extension boundary (including //, .., reverse-proxy subpath, malformed %, and non-slash relative)', () => {
    const gw = 'https://gw.example.com:8443'
    assert.deepEqual(
        resolveExtensionApiPath('tunnel', ' /api/extensions/tunnel/status ', gw),
        { target: '/api/extensions/tunnel/status', isRelative: true, sameOrigin: true },
    )
    assert.deepEqual(
        resolveExtensionApiPath('tunnel', '/api/extensions/ui-manifest', gw),
        { target: '/api/extensions/ui-manifest', isRelative: true, sameOrigin: true },
    )
    assert.deepEqual(
        resolveExtensionApiPath('tunnel', '/api/sessions', gw),
        { target: '/api/sessions', isRelative: true, sameOrigin: true },
    )
    assert.deepEqual(
        resolveExtensionApiPath('tunnel', 'HTTPS://other-host.example/api/extensions/goal/x', gw),
        { target: 'https://other-host.example/api/extensions/goal/x', isRelative: false, sameOrigin: false },
    )

    // Reverse-proxy subpath preservation & stripping before cross-extension check
    const proxiedGw = 'https://example.com/seedagent'
    assert.deepEqual(
        resolveExtensionApiPath('tunnel', '/api/extensions/tunnel/status?x=1', proxiedGw),
        { target: '/api/extensions/tunnel/status?x=1', isRelative: true, sameOrigin: true },
    )
    assert.deepEqual(
        resolveExtensionApiPath('tunnel', 'https://example.com/seedagent/api/extensions/tunnel/status?x=1', proxiedGw),
        { target: 'https://example.com/seedagent/api/extensions/tunnel/status?x=1', isRelative: false, sameOrigin: true },
    )
    assert.throws(() => resolveExtensionApiPath('tunnel', '/api/extensions/goal/clear', proxiedGw), /not allowed/)
    assert.throws(
        () => resolveExtensionApiPath('tunnel', 'https://example.com/seedagent/api/extensions/goal/clear', proxiedGw),
        /not allowed/,
    )
    assert.throws(
        () => resolveExtensionApiPath('tunnel', '/../api/extensions/goal/clear', proxiedGw),
        /not allowed/,
    )

    // Reject authority-like relative paths (no silent '/' prepend) & backslash paths
    assert.throws(() => resolveExtensionApiPath('tunnel', '.evil.com/leak', gw), /must start with "\/"/)
    assert.throws(() => resolveExtensionApiPath('tunnel', '@evil.com/leak', gw), /must start with "\/"/)
    assert.throws(() => resolveExtensionApiPath('tunnel', 'api/extensions/tunnel/status', gw), /must start with "\/"/)
    assert.throws(() => resolveExtensionApiPath('tunnel', '/\\evil.com/leak', gw), /must start with "\/"/)

    // Cross-extension & encoding bypass attempts
    assert.throws(() => resolveExtensionApiPath('tunnel', '/api/extensions/goal/clear', gw), /not allowed/)
    assert.throws(() => resolveExtensionApiPath('tunnel', '//gw.example.com:8443/api/extensions/goal/clear', gw), /not allowed/)
    assert.throws(() => resolveExtensionApiPath('tunnel', 'HTTPS://GW.EXAMPLE.COM:8443/api/extensions/goal/clear', gw), /not allowed/)
    assert.throws(() => resolveExtensionApiPath('tunnel', '/api/extensions/tunnel/../goal/clear', gw), /not allowed/)
    assert.throws(() => resolveExtensionApiPath('tunnel', '/api/extensions/tunnel/%2e%2e/goal/clear', gw), /not allowed/)
    assert.throws(() => resolveExtensionApiPath('tunnel', '/api/extensions/tunnel%2f..%2fgoal/clear', gw), /not allowed/)
    assert.throws(() => resolveExtensionApiPath('tunnel', '/api/extensions//%67oal/clear', gw), /not allowed/)
    assert.throws(() => resolveExtensionApiPath('tunnel', '/api/extensions/%ZZ/clear', gw), /malformed percent-encoding/i)
    assert.throws(() => resolveExtensionApiPath('tunnel', '/api/extensions/%E0%A4%A/clear', gw), /malformed percent-encoding/i)
})

test('resolveExtensionApiPath distinguishes fast relative path, slow normalized path, and rejects cross-extension access', () => {
    const gw = 'https://gw.example.com:8443'
    // 快路径：纯安全相对路径原样返回 isRelative=true, sameOrigin=true（零 new URL()）
    assert.deepEqual(
        resolveExtensionApiPath('tunnel', ' /api/extensions/tunnel/status?x=1 ', gw),
        { target: '/api/extensions/tunnel/status?x=1', isRelative: true, sameOrigin: true },
    )
    assert.deepEqual(
        resolveExtensionApiPath('tunnel', '/api/sessions', gw),
        { target: '/api/sessions', isRelative: true, sameOrigin: true },
    )
    assert.deepEqual(
        resolveExtensionApiPath('tunnel', '/api/extensions/ui-manifest', gw),
        { target: '/api/extensions/ui-manifest', isRelative: true, sameOrigin: true },
    )

    // 慢路径：含 % 编码、..、同源绝对 URL、跨源绝对 URL
    assert.deepEqual(
        resolveExtensionApiPath('tunnel', '/api/extensions/tunnel/items/%61?k=1', gw),
        { target: 'https://gw.example.com:8443/api/extensions/tunnel/items/%61?k=1', isRelative: false, sameOrigin: true },
    )
    assert.deepEqual(
        resolveExtensionApiPath('tunnel', 'HTTPS://GW.EXAMPLE.COM:8443/api/sessions', gw),
        { target: 'https://gw.example.com:8443/api/sessions', isRelative: false, sameOrigin: true },
    )
    assert.deepEqual(
        resolveExtensionApiPath('tunnel', 'https://other-host.example/api/extensions/goal/x', gw),
        { target: 'https://other-host.example/api/extensions/goal/x', isRelative: false, sameOrigin: false },
    )

    // 快路径与慢路径均拒绝跨扩展访问
    assert.throws(() => resolveExtensionApiPath('tunnel', '/api/extensions/goal/clear', gw), /not allowed/)
    assert.throws(() => resolveExtensionApiPath('tunnel', '/api/extensions/tunnel/../goal/clear', gw), /not allowed/)
    assert.throws(() => resolveExtensionApiPath('tunnel', '//gw.example.com:8443/api/extensions/goal/clear', gw), /not allowed/)

    // opaque origin ("null") fallback 不得抛 Invalid gateway apiBaseUrl: "null"
    const origWin = Object.getOwnPropertyDescriptor(globalThis, 'window')
    Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: { location: { origin: 'null' } },
    })
    try {
        assert.deepEqual(
            resolveExtensionApiPath('tunnel', '/api/extensions/tunnel/items/%61', ''),
            { target: 'http://localhost/api/extensions/tunnel/items/%61', isRelative: false, sameOrigin: true },
        )
    } finally {
        if (origWin) Object.defineProperty(globalThis, 'window', origWin)
        else Reflect.deleteProperty(globalThis, 'window')
    }
})

test('isSafeApiEndpoint validates strict /api/ prefix without traversal, repeated slashes, or schemes', () => {
    assert.equal(isSafeApiEndpoint('/api/extensions/demo/items'), true)
    assert.equal(isSafeApiEndpoint('/api/sessions/custom?type=1'), true)
    assert.equal(isSafeApiEndpoint('.evil.com/api/x'), false)
    assert.equal(isSafeApiEndpoint('//evil.com/api/x'), false)
    assert.equal(isSafeApiEndpoint('https://evil.com/api/x'), false)
    assert.equal(isSafeApiEndpoint('/api/../admin'), false)
    assert.equal(isSafeApiEndpoint('/api/%2e%2e/admin'), false)
    assert.equal(isSafeApiEndpoint('/api//foo'), false)
    assert.equal(isSafeApiEndpoint('/api/%ZZ'), false)
    assert.equal(isSafeApiEndpoint('/other/path'), false)
})

test('ensureLayeredExtensionCss isolates extension styles and rejects unscoped host layers', () => {
    const scope = '[data-seed-ext-scope="demo"]'
    assert.equal(ensureLayeredExtensionCss('demo', '.foo{color:red}'), `@layer ext-components{:where(${scope}){.foo{color:red}}}`)
    const twEscaped = `.after\\:content-\\[\\'it\\'s\\'\\]{content:"it's"} .w-\\[\\{x\\}\\]{width:1px}`
    assert.equal(ensureLayeredExtensionCss('demo', twEscaped), `@layer ext-components{:where(${scope}){${twEscaped}}}`)
    assert.equal(ensureLayeredExtensionCss('demo', `@layer ext-components{${scope} .a{color:red}}`), `@layer ext-components{${scope} .a{color:red}}`)
    assert.equal(ensureLayeredExtensionCss('demo', '@layer properties{--x:1}'), '@layer properties{--x:1}')
    assert.equal(
        ensureLayeredExtensionCss('demo', `@layer properties{--x:1} @layer ext-components{${scope} .a{color:red}}`),
        `@layer properties{--x:1} @layer ext-components{${scope} .a{color:red}}`,
    )
    assert.equal(ensureLayeredExtensionCss('demo', `@layer base{${scope} body{color:red}}`), '')
    assert.equal(ensureLayeredExtensionCss('demo', `@layer/*x*/utilities{${scope} .a{color:red}}`), '')
    assert.equal(ensureLayeredExtensionCss('demo', `@layer ext-components, utilities{${scope} .a{color:red}}`), '')
    assert.equal(ensureLayeredExtensionCss('demo', '@layer custom{.a{color:red}}'), '')
    assert.equal(ensureLayeredExtensionCss('demo', '@layer properties{--x:1} body{color:red}'), '')
})

test('sanitizeExtensionSvg fails closed without DOMParser and strips active/external XSS vectors via DOMParser', () => {
    // Pure Node environment without DOMParser must fail closed (no fragile regex XML sanitizer)
    assert.equal(sanitizeExtensionSvg('<svg viewBox="0 0 24 24"><path d="M0 0"/></svg>'), undefined)
    assert.equal(sanitizeExtensionSvg('<div>not svg</div>'), undefined)
    assert.equal(sanitizeExtensionSvg(''), undefined)

    // Verify DOMParser + XMLSerializer path strips disallowed tags/attributes while keeping safe nodes
    type FakeNode = {
        nodeType: number
        tagName?: string
        attributes?: Array<{ name: string; value: string }>
        childNodes?: FakeNode[]
        parent?: FakeNode | null
        text?: string
        removeAttribute?: (name: string) => void
        remove?: () => void
    }
    const makeEl = (tagName: string, attrs: Record<string, string>, children: FakeNode[] = []): FakeNode => {
        const el: FakeNode = {
            nodeType: 1,
            tagName,
            attributes: Object.entries(attrs).map(([name, value]) => ({ name, value })),
            childNodes: [],
            parent: null,
            removeAttribute(name: string) {
                el.attributes = (el.attributes ?? []).filter((a) => a.name !== name)
            },
            remove() {
                if (el.parent?.childNodes) {
                    el.parent.childNodes = el.parent.childNodes.filter((c) => c !== el)
                }
            },
        }
        for (const c of children) {
            c.parent = el
            el.childNodes!.push(c)
        }
        return el
    }
    const serialize = (node: FakeNode): string => {
        if (node.nodeType === 3) return node.text ?? ''
        const attrStr = (node.attributes ?? []).map((a) => ` ${a.name}="${a.value}"`).join('')
        const kids = (node.childNodes ?? []).map(serialize).join('')
        return kids ? `<${node.tagName}${attrStr}>${kids}</${node.tagName}>` : `<${node.tagName}${attrStr}/>`
    }

    const origDomParser = (globalThis as any).DOMParser
    const origXmlSerializer = (globalThis as any).XMLSerializer
    try {
        ;(globalThis as any).DOMParser = class {
            parseFromString(raw: string) {
                if (raw.includes('broken')) {
                    return { querySelector: () => ({}), documentElement: null }
                }
                const root = makeEl('svg', { viewBox: '0 0 24 24', onload: 'alert(1)' }, [
                    makeEl('script', {}, [{ nodeType: 3, text: 'alert(1)' }]),
                    makeEl('foreignObject', {}, [makeEl('div', {})]),
                    makeEl('use', { href: '#icon-1', 'xlink:href': 'javascript:alert(1)' }),
                    makeEl('path', { d: 'M0 0', onclick: 'evil()', fill: 'url(#grad1)', style: 'background:url(javascript:alert(1))' }),
                    makeEl('path', { d: 'M1 1', fill: 'url(https://evil.com/x)' }),
                ])
                return { querySelector: () => null, documentElement: root }
            }
        }
        ;(globalThis as any).XMLSerializer = class {
            serializeToString(node: FakeNode) {
                return serialize(node)
            }
        }

        assert.equal(sanitizeExtensionSvg('<svg>broken'), undefined)
        const clean = sanitizeExtensionSvg('<svg viewBox="0 0 24 24"/>')
        assert.ok(clean)
        assert.doesNotMatch(clean, /script|foreignObject|onload|onclick|javascript:|evil\.com|style=/i)
        assert.match(clean, /<use href="#icon-1"\/>/)
        assert.match(clean, /<path d="M0 0" fill="url\(#grad1\)"\/>/)
        assert.match(clean, /<path d="M1 1"\/>/)

        // 仅替换 XMLSerializer 时必须失效 svgSanitizeCache，避免命中旧序列化结果
        ;(globalThis as any).XMLSerializer = class {
            serializeToString() {
                return '<svg data-v="2"/>'
            }
        }
        assert.equal(sanitizeExtensionSvg('<svg viewBox="0 0 24 24"/>'), '<svg data-v="2"/>')
    } finally {
        if (origDomParser === undefined) delete (globalThis as any).DOMParser
        else (globalThis as any).DOMParser = origDomParser
        if (origXmlSerializer === undefined) delete (globalThis as any).XMLSerializer
        else (globalThis as any).XMLSerializer = origXmlSerializer
    }
})

test('extsToClearAgentEffects clears agent effects while preserving global overlays', () => {
    const runtimeSrc = readFileSync(resolve('src/composables/extensions/extension-runtime.ts'), 'utf-8')
    assert.match(runtimeSrc, /extsToClearAgentEffects[\s\S]*clearExtensionRegistrySideEffects\(extId,\s*\{\s*preserveGlobalOverlays:\s*true\s*\}/)
})

test('shared env/state fan-out watches run in detached effectScope(true) so subscriber teardown cannot kill global fan-out', () => {
    const runtimeSrc = readFileSync(resolve('src/composables/extensions/extension-runtime.ts'), 'utf-8')
    assert.match(runtimeSrc, /function subscribeSharedEnvChange[\s\S]*const sharedEnvScope = effectScope\(true\)[\s\S]*sharedEnvScope\.run\([\s\S]*sharedEnvScope\.stop\(\)/)
    assert.match(runtimeSrc, /function subscribeSharedStateChange[\s\S]*const sharedStateScope = effectScope\(true\)[\s\S]*sharedStateScope\.run\([\s\S]*sharedStateScope\.stop\(\)/)
})

test('sha256BytesHex and sha256Hex match Node crypto.createHash("sha256") bit-for-bit across edge cases', () => {
    const cases: Uint8Array[] = [
        new Uint8Array(0),
        new TextEncoder().encode('abc'),
        new TextEncoder().encode('a'.repeat(55)),
        new TextEncoder().encode('a'.repeat(56)),
        new TextEncoder().encode('a'.repeat(63)),
        new TextEncoder().encode('a'.repeat(64)),
        new TextEncoder().encode('a'.repeat(65)),
        new TextEncoder().encode('a'.repeat(128)),
        new TextEncoder().encode('export default { activate() { return "中文🚀边界测试" } }\n'.repeat(19)),
        Uint8Array.from({ length: 256 }, (_, i) => i),
    ]
    for (const bytes of cases) {
        const expected = createHash('sha256').update(bytes).digest('hex')
        assert.equal(sha256BytesHex(bytes), expected)
    }

    // Subarray with non-zero byteOffset must hash only its slice, not the backing buffer
    const backing = Uint8Array.from([0xde, 0xad, 0xbe, 0xef, 0x61, 0x62, 0x63, 0xff])
    const slice = backing.subarray(4, 7) // "abc"
    assert.equal(sha256BytesHex(slice), createHash('sha256').update(slice).digest('hex'))
    assert.equal(sha256BytesHex(slice), sha256Hex('abc'))

    // UTF-8 string wrapper sha256Hex delegates identically to sha256BytesHex
    for (const str of ['', 'hello', 'seedcode/扩展/🧪', 'x'.repeat(1000)]) {
        const expected = createHash('sha256').update(str, 'utf8').digest('hex')
        assert.equal(sha256Hex(str), expected)
    }
})

test('verifyBundleContentHash enforces fail-closed byte-for-byte SHA-256 verification (1-byte tamper, UTF-8 BOM, and invalid hash)', () => {
    const bundleText = 'export default { activate(ctx) { ctx.ui.setStatus("ok") } }\n'
    const rawBytes = new TextEncoder().encode(bundleText)
    const fullHex = createHash('sha256').update(rawBytes).digest('hex')
    const serverHash12 = fullHex.slice(0, 12)

    // Standard 12-char server hash, case/whitespace normalization, and 12..64 hex prefixes
    assert.doesNotThrow(() => verifyBundleContentHash(rawBytes, serverHash12, 'ext/view'))
    assert.doesNotThrow(() => verifyBundleContentHash(rawBytes, `  ${serverHash12.toUpperCase()}  `, 'ext/view'))
    assert.doesNotThrow(() => verifyBundleContentHash(rawBytes, fullHex.slice(0, 16), 'ext/view'))
    assert.doesNotThrow(() => verifyBundleContentHash(rawBytes, fullHex.slice(0, 32), 'ext/view'))
    assert.doesNotThrow(() => verifyBundleContentHash(rawBytes, fullHex, 'ext/view'))

    // Tampering any single byte (first, middle, last) must immediately throw fail-closed
    for (const idx of [0, Math.floor(rawBytes.length / 2), rawBytes.length - 1]) {
        const tampered = new Uint8Array(rawBytes)
        tampered[idx] ^= 0x01
        assert.throws(
            () => verifyBundleContentHash(tampered, serverHash12, 'ext/view'),
            /content hash mismatch/,
        )
    }

    // UTF-8 BOM raw byte consistency: server hashes raw bytes including 0xEF 0xBB 0xBF
    const bomBytes = new Uint8Array(3 + rawBytes.length)
    bomBytes.set([0xef, 0xbb, 0xbf], 0)
    bomBytes.set(rawBytes, 3)
    const bomServerHash12 = createHash('sha256').update(bomBytes).digest('hex').slice(0, 12)
    assert.notEqual(bomServerHash12, serverHash12)
    assert.doesNotThrow(() => verifyBundleContentHash(bomBytes, bomServerHash12, 'ext/bom-view'))
    // TextDecoder -> TextEncoder strips UTF-8 BOM and diverges from raw wire bytes, proving raw byte verification is required
    const bomStrippedBytes = new TextEncoder().encode(new TextDecoder().decode(bomBytes))
    assert.equal(bomStrippedBytes.length, rawBytes.length)
    assert.throws(
        () => verifyBundleContentHash(bomStrippedBytes, bomServerHash12, 'ext/bom-view'),
        /content hash mismatch/,
    )

    // Invalid / malformed wantHash must fail closed
    for (const badHash of ['', '   ', 'abc123', 'a'.repeat(11), 'a'.repeat(65), 'zzzzzzzzzzzz', `"${serverHash12}"`]) {
        assert.throws(
            () => verifyBundleContentHash(rawBytes, badHash, 'ext/view'),
            /invalid expected content hash/,
        )
    }
})

test('extensions_ui_changed requires msg.payload and preserves memory cache when keepHashes is empty', () => {
    const runtimeSrc = readFileSync(resolve('src/composables/extensions/extension-runtime.ts'), 'utf-8')
    assert.match(
        runtimeSrc,
        /msg\.event === 'extensions_ui_changed'[\s\S]*const payload = msg\.payload\s*if \(!payload \|\| typeof payload !== 'object'\) return[\s\S]*payload\.extensionId[\s\S]*payload\.action[\s\S]*payload\.agentId[\s\S]*evictExtensionModuleCache\(extId, \{ includeMemory: true \}\)[\s\S]*clearExtensionEventsForExtension\(/,
    )
    assert.match(
        runtimeSrc,
        /evictExtensionModuleCache\(extId, keepHashes\.size > 0 \? \{ keepHashes \} : undefined\)/,
    )
})


test('mounted extension requests and drawers cannot carry stale gateway credentials', () => {
    const runtime = readFileSync(resolve('src/composables/extensions/extension-runtime.ts'), 'utf8')
    const host = readFileSync(resolve('src/components/extensions/ExtensionViewHost.vue'), 'utf8')
    const overlay = readFileSync(resolve('src/components/extensions/ExtensionOverlayHost.vue'), 'utf8')
    assert.match(runtime, /const viewSettings = opts\?\.instanceDisposers \? useUiSettingsStore\(\)/)
    assert.match(runtime, /const isContextCurrent = \(\) => instanceActive[\s\S]*viewSettings\.token === viewGateway\.token/)
    assert.match(runtime, /const assertActive = \(\) => \{[\s\S]*!isContextCurrent\(\)/)
    assert.match(runtime, /openDrawer: \(o\) => \{[\s\S]*?if \(!canPresentUi\(\) \|\| !isContextCurrent\(\)\)/)
    assert.match(runtime, /const canPresentUi = \(\) => !scope\.disposed[\s\S]*isContextCurrent\(\) && opts\.isForeground\(\)/)
    assert.match(overlay, /settings\.activeGatewayId, settings\.apiBaseUrl, settings\.token[\s\S]*?activeDrawer\.value = null/)
    assert.match(overlay, /:is-current="activeDrawer\.isCurrent"/)
    assert.match(host, /props\.entry \? settingsStore\.token : undefined/)
})


test('retained route media cannot acquire or keep exclusive playback off screen; API errors use the foreground policy', () => {
    const source = readFileSync(resolve('src/composables/extensions/extension-runtime.ts'), 'utf8')
    assert.match(source, /const errorSilence = \(silent\?: boolean\) =>\s*opts\?\.isForeground \? \(\) => Boolean\(silent\) \|\| !canPresentUi\(\) : silent/)
    for (const name of ['Get', 'Post', 'Put', 'Patch', 'Delete']) {
        assert.match(source, new RegExp('return api' + name + '\\(path, (?:body, )?errorSilence\\(o\\?\\.silent\\)\\)'))
    }
    assert.match(source, /const silent = errorSilence\(init\?\.silent\)/)
    const media = source.slice(source.indexOf('bindExclusiveMedia: (el)'), source.indexOf('takeAudioControl: (onStop)'))
    assert.match(media, /const onPlay = \(\) => \{\s*if \(opts\?\.isForeground && !canPresentUi\(\)\) \{\s*el\.pause\(\)\s*onStop\(\)\s*return\s*}\s*pauseOtherChatMedia\(el\)/)
    assert.match(media, /const stopForegroundWatch = opts\?\.isForeground\s*\? watch\(canPresentUi,[\s\S]*?if \(!foreground && !el\.paused\)[\s\S]*?el\.pause\(\)[\s\S]*?onStop\(\)/)
    assert.match(media, /stopForegroundWatch\?\.\(\)/)
})

test('a retained sidebar navigation shortcut requires a matching actual redirect, and an active connection', () => {
    const sidebar = readFileSync(resolve('src/components/AppSidebar.vue'), 'utf8')
    assert.match(sidebar, /watch\(\(\) => \[isConnected\.value, gatewayEpoch\.value, configStore\.activeGatewayId, configStore\.apiBaseUrl, configStore\.token\],[\s\S]*?redirectScopes\.clear\(\), \{ flush: 'sync' \}/)
    assert.match(sidebar, /typeof next\[3\] !== 'string'\) return/)
    assert.match(sidebar, /if \(entry && resolveEntryChatRoute\(entry\)\?\.params\.sessionkey === next\[3\]\) \{\s*redirectScopes\.set/)
    assert.match(sidebar, /if \(isConnected\.value && redirectScopes\.get\(key\) === getExtensionScopeEpoch\(entry\.extensionId\)\)/)
    assert.match(sidebar, /const page = hiddenSessionSidebarPage\(row, sidebarPageViews\.value\)\s*if \(page\?\.id === entry\.id && page\.extensionId === entry\.extensionId\)/)
})

test('only real mounted foreground extension views may initiate host sensitive inputs', () => {
    const runtime = readFileSync(resolve('src/composables/extensions/extension-runtime.ts'), 'utf-8')
    const view = readFileSync(resolve('src/components/extensions/ExtensionViewHost.vue'), 'utf-8')
    const trace = readFileSync(resolve('src/components/extensions/ExtensionTraceDrawer.vue'), 'utf-8')
    assert.match(runtime, /openSensitiveForm: options => \{\s*if \(opts\?\.allowSensitiveForm\?\.\(\) !== true \|\| !opts\.instanceDisposers \|\| document\.hidden \|\| !isContextCurrent\(\) \|\| !canPresentUi\(\)\) return/)
    assert.match(view, /createHostContext\(extId, \{\s*instanceDisposers,\s*allowSensitiveForm: \(\) => ready\.value && seq === mountSeq,/)
    assert.doesNotMatch(trace, /allowSensitiveForm:/)
})

test('full-size modal retains host close control until its current extension view mounts successfully', () => {
    const view = readFileSync(resolve('src/components/extensions/ExtensionViewHost.vue'), 'utf-8')
    const overlay = readFileSync(resolve('src/components/extensions/ExtensionOverlayHost.vue'), 'utf-8')
    assert.match(view, /function cleanupMounted\(\) \{\s*ready\.value = false/)
    assert.match(view, /const seq = \+\+mountSeq\s*ready\.value = false/)
    assert.match(view, /const res = mod\.mount\([\s\S]*?ready\.value = true/)
    assert.match(view, /:data-seed-ext-ready="ready && !loading && !loadError \? 'true' : undefined"/)
    assert.match(overlay, /<div class="modal-heading/)
    assert.match(overlay, /\.full-viewport-modal:has\(> \.modal-content > \[data-seed-ext-ready="true"\]\) > \.modal-heading \{ display:none; \}/)
})
