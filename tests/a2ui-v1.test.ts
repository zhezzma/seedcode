import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
    A2UI_VERSION,
    SEEDCODE_BASIC_CATALOG_ID,
    isSupportedA2uiMessage,
    isSurfaceCatalogAllowed,
    isComponentCatalogAllowed,
} from '../src/components/a2ui/types.ts'
import {
    A2UI_MAX_RENDER_DEPTH,
    checkA2uiRenderGuard,
    evaluateChecks,
    resolveChildList,
    resolveDynamicBoolean,
    resolveVisibility,
} from '../src/composables/useA2UIState.ts'
import { updateSurfaceDataModel, getSurface, deleteSurface } from '../src/composables/useA2UISurfaces.ts'

/** v1.0 硬切：非 v1.0 envelope 一律拒绝 */
test('isSupportedA2uiMessage rejects non-v1.0 envelopes', () => {
    assert.equal(isSupportedA2uiMessage({ version: 'v1.0', createSurface: { surfaceId: 's' } }), true)
    assert.equal(isSupportedA2uiMessage({ version: 'v0.9', createSurface: { surfaceId: 's' } }), false)
    assert.equal(isSupportedA2uiMessage({ createSurface: { surfaceId: 's' } }), false)
    assert.equal(isSupportedA2uiMessage(null), false)
    assert.equal(isSupportedA2uiMessage('v1.0'), false)
    assert.equal(A2UI_VERSION, 'v1.0')
})

/** v1.0 catalogId 解析：surface 默认 catalog 仅接受本渲染端私有 catalog（缺省允许） */
test('isSurfaceCatalogAllowed enforces private catalog resolution', () => {
    assert.equal(isSurfaceCatalogAllowed(undefined), true)
    assert.equal(isSurfaceCatalogAllowed(SEEDCODE_BASIC_CATALOG_ID), true)
    assert.equal(isSurfaceCatalogAllowed('question_catalog'), false)
    assert.equal(isSurfaceCatalogAllowed('https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json'), false)
})

/** 组件级 catalogId：非对象或非本渲染端 catalog 的组件不渲染 */
test('isComponentCatalogAllowed drops foreign-catalog components', () => {
    assert.equal(isComponentCatalogAllowed({ id: 'a' }), true)
    assert.equal(isComponentCatalogAllowed({ id: 'a', catalogId: SEEDCODE_BASIC_CATALOG_ID }), true)
    assert.equal(isComponentCatalogAllowed({ id: 'a', catalogId: 'other.com:cat' }), false)
    // 非对象（null/标量）不是合法组件：直接丢弃，避免后续渲染层炸
    assert.equal(isComponentCatalogAllowed(null), false)
    assert.equal(isComponentCatalogAllowed('Text'), false)
})

/** v1.0 ValidationResult：{valid} 解包，布尔返回值兼容 */
test('resolveDynamicBoolean unwraps ValidationResult objects', () => {
    const dataModel = {
        structured: { valid: false, code: 'X', message: 'bad' },
        structuredOk: { valid: true },
        plain: false,
    }
    assert.equal(resolveDynamicBoolean({ path: '/structured' }, dataModel), false)
    assert.equal(resolveDynamicBoolean({ path: '/structuredOk' }, dataModel), true)
    assert.equal(resolveDynamicBoolean({ path: '/plain' }, dataModel), false)
    // FunctionCall 返回 ValidationResult 同样解包（not(...) 产出布尔不受影响）
    assert.equal(resolveDynamicBoolean({ call: 'not', args: { value: { path: '/plain' } } }, dataModel), true)
})

/** v1.0 单消息整面 UI：createSurface 内联初始 dataModel 走生产注册表 useA2UISurfaces */
test('updateSurfaceDataModel applies inline root dataModel on live surface registry', () => {
    const surfaceId = `inline-${Date.now()}`
    updateSurfaceDataModel(surfaceId, '/', { foo: 'bar', nested: { n: 1 } })

    const surface = getSurface(surfaceId)
    assert.ok(surface)
    assert.equal(surface!.dataModel.foo, 'bar')
    assert.equal(surface!.dataModel.nested.n, 1)
    deleteSurface(surfaceId)
})

/** evaluateChecks：统一 6 个 A2UI 输入/按钮组件的校验求值 */
test('evaluateChecks returns first failing message or null when valid', () => {
    const dataModel = { name: '', ok: 'yes', structured: { valid: false } }
    assert.equal(evaluateChecks(undefined, dataModel), null)
    assert.equal(evaluateChecks([], dataModel), null)
    assert.equal(
        evaluateChecks([{ condition: { call: 'required', args: { value: { path: '/ok' } } }, message: 'required' }], dataModel),
        null,
    )
    assert.equal(
        evaluateChecks([
            { condition: { call: 'required', args: { value: { path: '/ok' } } }, message: 'first' },
            { condition: { call: 'required', args: { value: { path: '/name' } } }, message: 'name required' },
        ], dataModel),
        'name required',
    )
    // 无 message 的失败规则返回空串（非 null），供 A2UIButton 禁用态判断
    assert.equal(
        evaluateChecks([{ condition: { path: '/structured' } }], dataModel),
        '',
    )
})

/** resolveChildList：非数组 children（未实现的动态模板形态）静默返回空数组 */
test('resolveChildList returns empty array for non-array children', () => {
    assert.deepEqual(
        resolveChildList({ componentId: 'tpl', path: '/items' }, { items: ['a', 'b'] }, new Map()),
        [],
    )
})

/** E-07: evaluateChecks 优先返回 ValidationResult.message，缺失时回退 check.message ?? '' */
test('E-07: evaluateChecks prefers ValidationResult.message over check.message fallback', () => {
    const dataModel = {
        withMsg: { valid: false, code: 'BAD_EMAIL', message: 'Email format invalid' },
        emptyMsg: { valid: false, code: 'EMPTY', message: '' },
        noMsg: { valid: false },
    }
    assert.equal(
        evaluateChecks([{ condition: { path: '/withMsg' }, message: 'fallback' }], dataModel),
        'Email format invalid',
    )
    assert.equal(
        evaluateChecks([{ condition: { path: '/withMsg' } }], dataModel),
        'Email format invalid',
    )
    assert.equal(
        evaluateChecks([{ condition: { path: '/emptyMsg' }, message: 'fallback' }], dataModel),
        'fallback',
    )
    assert.equal(
        evaluateChecks([{ condition: { path: '/noMsg' }, message: 'fallback' }], dataModel),
        'fallback',
    )

    // A2UIImage & A2UIIcon resolve accessibility.label via resolveString; A2UIIcon guards object comp.name
    const imageSrc = readFileSync(resolve('src/components/a2ui/A2UIImage.vue'), 'utf-8')
    const iconSrc = readFileSync(resolve('src/components/a2ui/A2UIIcon.vue'), 'utf-8')
    const a2uiClientSrc = readFileSync(resolve('src/composables/a2uiClient.ts'), 'utf-8')
    const a2uiTypesSrc = readFileSync(resolve('src/components/a2ui/types.ts'), 'utf-8')
    assert.match(imageSrc, /resolveString\(props\.comp\.accessibility\?\.label\)/)
    assert.match(iconSrc, /resolveString\(label\)/)
    assert.match(iconSrc, /typeof props\.comp\.name === 'string'/)
    assert.match(a2uiClientSrc, /CallRendererFunctionMessage\['callRendererFunction'\]/)
    assert.doesNotMatch(a2uiTypesSrc, /LogicExpression/)
})

/** E-05 + E-10b: A2UI 环检测、深度上限 (<= 32) 与全树 A2UINode 统一 visible */
test('E-05 & E-10b: checkA2uiRenderGuard blocks cycles and depth > 32, allows DAG siblings, and A2UINode is wired across all containers', () => {
    const empty = new Set<string>()
    const g0 = checkA2uiRenderGuard('root', empty, 0)
    assert.equal(g0.ok, true)
    if (!g0.ok) return

    // Direct self-cycle: root -> root
    const selfCycle = checkA2uiRenderGuard('root', g0.nextAncestors, g0.nextDepth)
    assert.deepEqual(selfCycle, { ok: false, reason: 'cycle' })

    // Indirect cycle: root -> child -> root
    const g1 = checkA2uiRenderGuard('child', g0.nextAncestors, g0.nextDepth)
    assert.equal(g1.ok, true)
    if (!g1.ok) return
    assert.deepEqual(checkA2uiRenderGuard('root', g1.nextAncestors, g1.nextDepth), { ok: false, reason: 'cycle' })

    // Sibling DAG reuse is NOT a cycle (same parent ancestors)
    assert.equal(checkA2uiRenderGuard('shared-icon', g0.nextAncestors, g0.nextDepth).ok, true)
    assert.equal(checkA2uiRenderGuard('shared-icon', g0.nextAncestors, g0.nextDepth).ok, true)

    // Depth boundary: depth === 32 allowed, depth === 33 rejected
    assert.equal(A2UI_MAX_RENDER_DEPTH, 32)
    assert.equal(checkA2uiRenderGuard('deep-ok', empty, 32).ok, true)
    assert.deepEqual(checkA2uiRenderGuard('deep-fail', empty, 33), { ok: false, reason: 'max-depth' })

    // Standalone resolveVisibility works for root/single-child nodes
    assert.equal(resolveVisibility({ component: 'Card', id: 'c1', visible: false }, {}), false)
    assert.equal(resolveVisibility({ component: 'Card', id: 'c1', visible: { path: '/show' } }, { show: true }), true)

    // Renderer + all 7 containers delegate to A2UINode
    const nodeSrc = readFileSync(resolve('src/components/a2ui/A2UINode.vue'), 'utf-8')
    assert.match(nodeSrc, /checkA2uiRenderGuard/)
    assert.match(nodeSrc, /resolveVisibility/)
    for (const file of [
        'A2UIRenderer.vue',
        'A2UIRow.vue',
        'A2UIColumn.vue',
        'A2UIList.vue',
        'A2UICard.vue',
        'A2UITabs.vue',
        'A2UIModal.vue',
        'A2UIButton.vue',
    ]) {
        const src = readFileSync(resolve(`src/components/a2ui/${file}`), 'utf-8')
        assert.match(src, /<A2UINode\b/, `${file} must render children via <A2UINode>`)
    }
})

/** E-03: processedHashes 在 force=true 跳过、定长哈希、256 上限、防 JSON.stringify 抛错 */
test('E-03: updateSurfaceDataModel skips hash on force, bounds processedHashes at 256 with fixed-length hashes, and survives circular values', () => {
    const sid = `e03-${Date.now()}`
    try {
        // force=true skips processedHashes completely
        assert.equal(updateSurfaceDataModel(sid, '/a', { huge: 'x'.repeat(10_000) }, { force: true }), true)
        const surf = getSurface(sid)!
        assert.equal(surf.processedHashes.size, 0)

        // Non-force deduplicates and stores short fixed-length hash (not raw JSON)
        const bigPayload = { data: 'y'.repeat(5_000) }
        assert.equal(updateSurfaceDataModel(sid, '/b', bigPayload), true)
        assert.equal(updateSurfaceDataModel(sid, '/b', bigPayload), false)
        assert.equal(surf.processedHashes.size, 1)
        const [storedHash] = [...surf.processedHashes]
        assert.ok(storedHash.length < 64, `expected compact hash, got length ${storedHash.length}`)

        // Bounded at 256 entries
        for (let i = 0; i < 300; i++) {
            updateSurfaceDataModel(sid, '/counter', i)
        }
        assert.ok(surf.processedHashes.size <= 256)

        // Circular reference / BigInt does not throw
        const circular: Record<string, any> = { name: 'loop' }
        circular.self = circular
        assert.equal(updateSurfaceDataModel(sid, '/circ', circular), true)
        assert.equal(surf.dataModel.circ.name, 'loop')
    } finally {
        deleteSurface(sid)
    }
})
