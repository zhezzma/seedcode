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
import { MAX_SURFACES, updateSurfaceDataModel, getSurface, getOrCreateSurface, deleteSurface } from '../src/composables/useA2UISurfaces.ts'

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

/** EX-3: Surface 注册表 LRU 上限保护当前活跃 surface，原始值快路径免重复哈希且原地 mutate 对象仍能正确更新 */
test('EX-3: useA2UISurfaces enforces LRU cap, fast-skips identical primitives, and still updates mutated object refs', () => {
    const prefix = `lru-${Date.now()}-`
    const created: string[] = []
    try {
        const hotId = `${prefix}hot`
        getOrCreateSurface(hotId)
        created.push(hotId)

        const coldId = `${prefix}cold`
        getOrCreateSurface(coldId)
        created.push(coldId)

        // Touch hotId so coldId becomes the LRU oldest
        assert.ok(getSurface(hotId))

        for (let i = 0; i < MAX_SURFACES; i++) {
            const id = `${prefix}${i}`
            getOrCreateSurface(id)
            created.push(id)
        }
        assert.equal(getSurface(coldId), undefined)

        const refId = `${prefix}ref`
        created.push(refId)
        // 原始值快路径：相同字符串/数字/null 重复写入被幂等跳过，变更后正常更新
        assert.equal(updateSurfaceDataModel(refId, '/title', 'hello'), true)
        assert.equal(updateSurfaceDataModel(refId, '/title', 'hello'), false)
        assert.equal(updateSurfaceDataModel(refId, '/title', 'world'), true)
        assert.equal(getSurface(refId)?.dataModel.title, 'world')
        assert.equal(updateSurfaceDataModel(refId, '/empty', null), true)
        assert.equal(updateSurfaceDataModel(refId, '/empty', null), false)

        // 对象/数组走内容哈希而非引用短路：原地 mutate 后必须能更新数据模型
        const payload = { k: 'v1' }
        assert.equal(updateSurfaceDataModel(refId, '/obj', payload), true)
        assert.equal(updateSurfaceDataModel(refId, '/obj', payload), false)
        payload.k = 'v2'
        assert.equal(updateSurfaceDataModel(refId, '/obj', payload), true)
        assert.equal(getSurface(refId)?.dataModel.obj.k, 'v2')

        // BigInt 等 makeHash 返回 null 的不可序列化值不得被错误缓存跳过
        assert.equal(updateSurfaceDataModel(refId, '/big', 1n), true)
        assert.equal(updateSurfaceDataModel(refId, '/big', 1n), true)

        // 根路径/父路径覆写后，子路径原始值快路径缓存必须联动失效，不得脏命中短路：
        // 场景：写 /title='old' → 根路径 '/' 写 { title: 'new' } → 再写 /title='old'（例如 force=true 或 processedHashes 淘汰后）
        const rootOverwriteId = `${prefix}root-overwrite`
        created.push(rootOverwriteId)
        assert.equal(updateSurfaceDataModel(rootOverwriteId, '/title', 'old'), true)
        assert.equal(getSurface(rootOverwriteId)?.dataModel.title, 'old')
        // 根路径覆写
        assert.equal(updateSurfaceDataModel(rootOverwriteId, '/', { title: 'new' }), true)
        assert.equal(getSurface(rootOverwriteId)?.dataModel.title, 'new')
        // 清空 processedHashes 模拟 LRU 淘汰后再次以非 force 写入 /title='old'，必须不被 refCache 脏命中跳过
        getSurface(rootOverwriteId)!.processedHashes.clear()
        assert.equal(updateSurfaceDataModel(rootOverwriteId, '/title', 'old'), true)
        assert.equal(getSurface(rootOverwriteId)?.dataModel.title, 'old')

        // 父路径覆写子路径同理：写 /user/name='alice' → 写 /user={ name: 'bob' } → 再写 /user/name='alice'
        assert.equal(updateSurfaceDataModel(rootOverwriteId, '/user/name', 'alice'), true)
        assert.equal(updateSurfaceDataModel(rootOverwriteId, '/user', { name: 'bob' }), true)
        assert.equal(getSurface(rootOverwriteId)?.dataModel.user.name, 'bob')
        getSurface(rootOverwriteId)!.processedHashes.clear()
        assert.equal(updateSurfaceDataModel(rootOverwriteId, '/user/name', 'alice'), true)
        assert.equal(getSurface(rootOverwriteId)?.dataModel.user.name, 'alice')
    } finally {
        for (const id of created) deleteSurface(id)
    }
})

/** EX-4: A2UIText markdown 检测不误判感叹句、裸下划线与 snake_case，同时支持 _a_b_/__a_b__/___bold italic___ 与中文/全角标点语境下的 _斜体_ */
test('EX-4: A2UIText markdown regex ignores plain exclamation, bare underscores, and snake_case while matching underscore emphasis and CJK _italic_', () => {
    const textSrc = readFileSync(resolve('src/components/a2ui/A2UIText.vue'), 'utf-8')
    const m = /const hasMarkdown = computed\(\(\) =>\s*\/(.+)\/\.test\(text\.value\)/.exec(textSrc)
    assert.ok(m, 'expected hasMarkdown regex in A2UIText.vue')
    const re = new RegExp(m[1])

    assert.equal(re.test('Done!'), false)
    assert.equal(re.test('Saved successfully!'), false)
    assert.equal(re.test('snake_case_var'), false)
    assert.equal(re.test('foo_bar_baz'), false)
    assert.equal(re.test('user_profile_id and max_retry_count'), false)
    assert.equal(re.test('__'), false)
    assert.equal(re.test('____'), false)
    assert.equal(re.test('foo __ bar'), false)
    assert.equal(re.test('foo ____ bar'), false)
    assert.equal(re.test('2026-04-16 gpt-5.4'), false)

    assert.equal(re.test('**bold**'), true)
    assert.equal(re.test('__bold__'), true)
    assert.equal(re.test('_a_b_'), true)
    assert.equal(re.test('__a_b__'), true)
    assert.equal(re.test('___bold italic___'), true)
    assert.equal(re.test('foo __bar_baz__ qux'), true)
    assert.equal(re.test('这是__粗体__文字'), true)
    assert.equal(re.test('hello _italic_ world'), true)
    assert.equal(re.test('这是_斜体_文字'), true)
    assert.equal(re.test('（_重要_）'), true)
    assert.equal(re.test('_注意_，请保存'), true)
    assert.equal(re.test('`inline code`'), true)
    assert.equal(re.test('# Heading'), true)
    assert.equal(re.test('[link](https://example.com)'), true)
    assert.equal(re.test('- list item'), true)
})

/** 清单 7.3：A2UIChoicePicker 动态选项统一按 { label, value } 对象数组解析，移除 string[] 兼容分支 */
test('A2UIChoicePicker parses dynamic path options strictly as { label, value } objects without string fallback', () => {
    const pickerSrc = readFileSync(resolve('src/components/a2ui/A2UIChoicePicker.vue'), 'utf-8')
    assert.doesNotMatch(pickerSrc, /typeof item === 'string'/)
    assert.doesNotMatch(pickerSrc, /String\(item\)/)
    // 严格 { label, value } 契约不变；null / 原始值项仅做空值防御后过滤（不炸 computed，不转字符串项）
    assert.match(pickerSrc, /if \(!item \|\| typeof item !== 'object'\) return null/)
    assert.match(pickerSrc, /\{ label: resolveString\(item\.label\), value: item\.value \}/)
    assert.match(pickerSrc, /return toOptions\(items\)/)
    assert.match(pickerSrc, /return toOptions\(raw\)/)
})

/** 回归（第二轮审查 #3）：严格 { label, value } 解析保留，但 null / 原始值数组项不得在 computed 内解引用抛
 *  TypeError 炸渲染。行为级：编译真实 SFC（@vue/compiler-sfc）并 SSR 渲染，断言不抛且仅渲染合法项 */
test('A2UIChoicePicker tolerates null / primitive items in option arrays without throwing (behavioral, compiled SFC)', async () => {
    const { parse, compileScript } = await import('@vue/compiler-sfc')
    const { build } = await import('esbuild')
    const { writeFile, rm } = await import('node:fs/promises')
    const { dirname, join } = await import('node:path')
    const { fileURLToPath, pathToFileURL } = await import('node:url')
    const { createSSRApp, ref } = await import('vue')
    const { renderToString } = await import('vue/server-renderer')

    const sfcPath = resolve('src/components/a2ui/A2UIChoicePicker.vue')
    const source = readFileSync(sfcPath, 'utf-8')
    const { descriptor, errors } = parse(source, { filename: sfcPath })
    assert.equal(errors.length, 0, 'SFC must parse cleanly')
    const script = compileScript(descriptor, { id: 'a2ui-choice-picker-test', inlineTemplate: true })

    const bundle = await build({
        stdin: {
            contents: script.content,
            loader: 'ts',
            resolveDir: dirname(sfcPath),
            sourcefile: 'A2UIChoicePicker.vue.ts',
        },
        bundle: true,
        format: 'esm',
        platform: 'node',
        external: ['vue'],
        write: false,
        logLevel: 'silent',
        plugins: [{
            name: 'stub-a2ui-context',
            setup(b: any) {
                // useA2UIContext 是 inject(A2UI_CONTEXT_KEY)：SSR 下无 provider，换成可注入的测试上下文
                b.onResolve({ filter: /\/context$/ }, () => ({ path: 'context', namespace: 'stub' }))
                b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
                    contents: 'export function useA2UIContext() { return (globalThis).__pickerCtx }',
                    loader: 'ts',
                }))
            },
        }],
    })
    const outfile = join(dirname(fileURLToPath(import.meta.url)), '.tmp-a2ui-choice-picker.bundle.mjs')
    await writeFile(outfile, bundle.outputFiles[0].text, 'utf8')
    try {
        const Component = (await import(pathToFileURL(outfile).href)).default
        const render = async (comp: Record<string, unknown>, items?: unknown[]) => {
            ;(globalThis as any).__pickerCtx = {
                dataModelRef: ref({ items }),
                resolveString: (v: any) => (typeof v === 'string' ? v : v == null ? '' : String(v)),
                resolveStringList: (v: any) => (Array.isArray(v) ? v : []),
                handleDataUpdate: () => {},
                handleAction: () => {},
            }
            return renderToString(createSSRApp(Component, { comp }))
        }
        const MALFORMED = [{ label: 'A', value: 'a' }, null, 'str', 42, undefined, { label: 'B', value: 'b' }]
        const pick = (html: string) => (html.match(/<button[^>]*>([^<]*)<\/button>/g) || []).map((b) => b.replace(/<[^>]+>/g, ''))

        // 1) 数据模型路径绑定（级联动态选项）：混入 null / 字符串 / 数字 / undefined 不抛，仅渲染合法对象项
        const boundHtml = await render({ id: 'p1', options: { path: '/items' }, value: { path: '/sel' }, displayStyle: 'chips' }, MALFORMED)
        assert.deepEqual(pick(boundHtml), ['A', 'B'])
        // 2) 静态选项数组：同样的异常项同样不炸
        const staticHtml = await render({ id: 'p2', options: MALFORMED, value: ['a'], displayStyle: 'chips' }, undefined)
        assert.deepEqual(pick(staticHtml), ['A', 'B'])
        // 3) 合法项解析行为不变：value 原样进入模板（chips 选中态由本地选中值 ['a'] 驱动 → A 选中、B 未选）
        const buttons = (staticHtml.match(/<button[^>]*>[^<]*<\/button>/g) || [])
        assert.equal(buttons.length, 2)
        assert.match(buttons[0], /btn-primary/)
        assert.match(buttons[0], />A<\/button>/)
        assert.match(buttons[1], /btn-outline/)
        assert.match(buttons[1], />B<\/button>/)
    } finally {
        await rm(outfile, { force: true })
    }
})
