import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { assertExtensionApiPathAllowed, ensureLayeredExtensionCss } from '../src/extensions/extension-guards.ts'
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
    const runtimeSrc = readFileSync(resolve('src/extensions/extension-runtime.ts'), 'utf-8')
    const hostSrc = readFileSync(resolve('src/components/extensions/ExtensionViewHost.vue'), 'utf-8')
    const cacheSrc = readFileSync(resolve('src/extensions/bundle-cache.ts'), 'utf-8')

    assert.match(runtimeSrc, /seq !== manifestRequestSeq \|\| !isExtensionViewActive\(v\)/)
    assert.match(runtimeSrc, /invokeCreateActionView[\s\S]*await loadExtensionViewModule\(entry\)[\s\S]*if \(!isExtensionViewActive\(entry\)\) return/)
    assert.match(hostSrc, /const entryActive = \(\) => \(props\.isActive \? props\.isActive\(\) : isExtensionViewActive\(props\.entry!\)\)/)
    assert.match(hostSrc, /seq !== mountSeq \|\| !entryActive\(\)/)
    assert.match(cacheSrc, /evictionEpochs\.set\(extensionId/)
    assert.match(cacheSrc, /for \(const k of \[\.\.\.inflightLoads\.keys\(\)\]\)/)
    assert.match(cacheSrc, /if \(isStillCurrent\(\)\) \{\s*memoryModuleCache\.set\(modKey, mod\)/)
    assert.match(cacheSrc, /export \{ matchesExtensionCacheKey \}/)
    assert.match(runtimeSrc, /state:\s*\{[\s\S]*onChange:[\s\S]*if \(!scope\.disposed\) fn\(readStateSnapshot\(\)\)/)
    assert.match(runtimeSrc, /env:\s*\{[\s\S]*onChange:[\s\S]*if \(!scope\.disposed\) fn\(readEnvSnapshot\(\)\)/)
    assert.match(runtimeSrc, /openDrawer:[\s\S]*if \(scope\.disposed\) return \(\) => \{\}/)
    assert.match(runtimeSrc, /setConnectionTooltipLines:[\s\S]*if \(scope\.disposed\) return/)
    assert.match(runtimeSrc, /setGhostSuggestion:[\s\S]*if \(scope\.disposed\) return/)
    assert.match(hostSrc, /defineOptions\(\{\s*inheritAttrs:\s*false\s*\}\)/)
    assert.match(hostSrc, /v-bind="\$attrs"/)
    assert.doesNotMatch(hostSrc, /return String\(Date\.now\(\)\)/)
})

test('matchesExtensionCacheKey matches only extensionId segment without cross-extension viewId collision', () => {
    const originWithPort = 'https://gw.example.com:8443'
    assert.equal(matchesExtensionCacheKey(`${originWithPort}\0tunnel\0panel\0abc123`, 'tunnel', 'module'), true)
    assert.equal(matchesExtensionCacheKey(`${originWithPort}\0other-ext\0tunnel\0abc123`, 'tunnel', 'module'), false)
    assert.equal(matchesExtensionCacheKey(`${originWithPort}\0tunnel\0panel`, 'tunnel', 'slot'), true)
    assert.equal(matchesExtensionCacheKey(`${originWithPort}\0other-ext\0tunnel`, 'tunnel', 'slot'), false)
    // 严格 \0 分隔：拒绝旧式冒号分隔键
    assert.equal(matchesExtensionCacheKey(`${originWithPort}:tunnel:panel:abc123`, 'tunnel', 'module'), false)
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
    const concreteExtApiRe = /\/api\/extensions\/(?!ui-manifest\b)[a-z][a-z0-9-]+/
    const concreteExtEventRe = /(?:['`]ext\.[a-z][a-z0-9_]+['`]|"ext\.[a-z0-9]+_[a-z0-9_]+")/
    const violations: string[] = []
    for (const file of walk(srcRoot)) {
        const text = readFileSync(file, 'utf-8')
        if (concreteExtApiRe.test(text)) violations.push(`${file}: concrete /api/extensions/<id> literal`)
        if (concreteExtEventRe.test(text)) violations.push(`${file}: concrete ext.<event> literal`)
    }
    assert.deepEqual(violations, [])
})

test('assertExtensionApiPathAllowed enforces strict cross-extension boundary (including //, .., and decoding)', () => {
    const gw = 'https://gw.example.com:8443'
    assert.doesNotThrow(() => assertExtensionApiPathAllowed('tunnel', '/api/extensions/tunnel/status', gw))
    assert.doesNotThrow(() => assertExtensionApiPathAllowed('tunnel', '/api/extensions/ui-manifest', gw))
    assert.doesNotThrow(() => assertExtensionApiPathAllowed('tunnel', '/api/sessions', gw))
    assert.doesNotThrow(() => assertExtensionApiPathAllowed('tunnel', 'https://other-host.example/api/extensions/goal/x', gw))

    assert.throws(() => assertExtensionApiPathAllowed('tunnel', '/api/extensions/goal/clear', gw), /not allowed/)
    assert.throws(() => assertExtensionApiPathAllowed('tunnel', '//gw.example.com:8443/api/extensions/goal/clear', gw), /not allowed/)
    assert.throws(() => assertExtensionApiPathAllowed('tunnel', '/api/extensions/tunnel/../goal/clear', gw), /not allowed/)
    assert.throws(() => assertExtensionApiPathAllowed('tunnel', '/api/extensions//%67oal/clear', gw), /not allowed/)
})

test('ensureLayeredExtensionCss isolates extension styles and rejects unguarded or host-layer CSS', () => {
    const scope = '[data-seed-ext-scope="demo"]'
    assert.equal(ensureLayeredExtensionCss('demo', '.foo{color:red}'), `@layer ext-components{:where(${scope}){.foo{color:red}}}`)
    assert.equal(ensureLayeredExtensionCss('demo', `@layer ext-components{${scope} .a{color:red}}`), `@layer ext-components{${scope} .a{color:red}}`)
    assert.equal(ensureLayeredExtensionCss('demo', '@layer properties{--x:1}'), '@layer properties{--x:1}')
    assert.equal(ensureLayeredExtensionCss('demo', `@layer base{${scope} body{color:red}}`), '')
    assert.equal(ensureLayeredExtensionCss('demo', '@layer custom{.a{color:red}}'), '')
})

test('extsToClearAgentEffects clears agent effects while preserving global overlays', () => {
    const runtimeSrc = readFileSync(resolve('src/extensions/extension-runtime.ts'), 'utf-8')
    assert.match(runtimeSrc, /extsToClearAgentEffects[\s\S]*clearExtensionRegistrySideEffects\(extId,\s*\{\s*preserveGlobalOverlays:\s*true\s*\}/)
})
