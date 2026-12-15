import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
    ensureLayeredExtensionCss,
    isSafeApiEndpoint,
    resolveExtensionApiPath,
    sanitizeExtensionSvg,
} from '../src/extensions/extension-guards.ts'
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
    assert.match(cacheSrc, /let globalCacheEpoch = 0/)
    assert.match(cacheSrc, /globalCacheEpoch \+= 1/)
    assert.match(cacheSrc, /globalCacheEpoch === startGlobalEpoch/)
    assert.match(cacheSrc, /if \(isStillCurrent\(\)\) \{\s*if \(hashVerified\) \{\s*memoryModuleCache\.set\(modKey, mod\)/)
    assert.doesNotMatch(cacheSrc, /function isSameOriginAsGateway/)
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
    } finally {
        if (origDomParser === undefined) delete (globalThis as any).DOMParser
        else (globalThis as any).DOMParser = origDomParser
        if (origXmlSerializer === undefined) delete (globalThis as any).XMLSerializer
        else (globalThis as any).XMLSerializer = origXmlSerializer
    }
})

test('extsToClearAgentEffects clears agent effects while preserving global overlays', () => {
    const runtimeSrc = readFileSync(resolve('src/extensions/extension-runtime.ts'), 'utf-8')
    assert.match(runtimeSrc, /extsToClearAgentEffects[\s\S]*clearExtensionRegistrySideEffects\(extId,\s*\{\s*preserveGlobalOverlays:\s*true\s*\}/)
})

test('shared env/state fan-out watches run in detached effectScope(true) so subscriber teardown cannot kill global fan-out', () => {
    const runtimeSrc = readFileSync(resolve('src/extensions/extension-runtime.ts'), 'utf-8')
    assert.match(runtimeSrc, /function subscribeSharedEnvChange[\s\S]*const sharedEnvScope = effectScope\(true\)[\s\S]*sharedEnvScope\.run\([\s\S]*sharedEnvScope\.stop\(\)/)
    assert.match(runtimeSrc, /function subscribeSharedStateChange[\s\S]*const sharedStateScope = effectScope\(true\)[\s\S]*sharedStateScope\.run\([\s\S]*sharedStateScope\.stop\(\)/)
})
