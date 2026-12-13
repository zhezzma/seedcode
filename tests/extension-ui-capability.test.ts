// node:test 风格：宿主能力探测纯函数真跑（document stub / shadowRoot 注册表），
// 宿主接线与扩展消费端用源码结构断言锁契约（extension-runtime 依赖 vue 无法在
// node:test import，扩展 ui-src 组件在 seedagent 仓库由其自身测试锁）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import {
    hasHostRouteActionsSlot,
    hasOpenNativeDialog,
    registerExtensionShadowRoot,
} from '../src/extensions/host-capabilities.ts'

const root = path.resolve(import.meta.dirname, '..')
const runtimeSource = readFileSync(path.join(root, 'src/extensions/extension-runtime.ts'), 'utf8')
const hostSource = readFileSync(path.join(root, 'src/components/extensions/ExtensionViewHost.vue'), 'utf8')
const overlaySource = readFileSync(path.join(root, 'src/components/extensions/ExtensionOverlayHost.vue'), 'utf8')
const modalSource = readFileSync(path.join(root, 'src/components/extensions/ExtensionPanelModal.vue'), 'utf8')

const stripComments = (src: string) => src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1')
const runtimeCode = stripComments(runtimeSource)

/** 模拟真实结构：外层 [data-seed-ext-host]（无 shadowRoot）→ 内层 [data-seed-ext-scope] 挂 shadowRoot。 */
const realHostNode = (hasOpenDialog: boolean) => ({
    shadowRoot: null,
    querySelector: (sel: string) => (
        sel === '[data-seed-ext-scope]'
            ? { shadowRoot: { querySelector: (s: string) => (s === 'dialog[open]' && hasOpenDialog ? { tag: 'dialog' } : null) } }
            : null
    ),
})

test('hasHostRouteActionsSlot: 目标插槽存在为 true，缺失/无 DOM 为 false', () => {
    const withSlot = { getElementById: (id: string) => (id === 'seed-ext-route-actions' ? { tag: 'div' } : null) }
    const withoutSlot = { getElementById: () => null }
    assert.equal(hasHostRouteActionsSlot(withSlot as unknown as Document), true)
    assert.equal(hasHostRouteActionsSlot(withoutSlot as unknown as Document), false)
    // 真·无 document 属性环境（裸标识符 ReferenceError 场景）
    const original = (globalThis as any).document
    Reflect.deleteProperty(globalThis, 'document')
    try {
        assert.equal(hasHostRouteActionsSlot(), false)
    } finally {
        if (original !== undefined) {
            Object.defineProperty(globalThis, 'document', { configurable: true, value: original })
        }
    }
})

test('hasOpenNativeDialog: 顶层 dialog[open] 命中', () => {
    const doc = {
        querySelector: (sel: string) => (sel === 'dialog[open]' ? { tag: 'dialog' } : null),
        querySelectorAll: () => [],
    }
    assert.equal(hasOpenNativeDialog(doc as unknown as Document), true)

    const closed = { querySelector: () => null, querySelectorAll: () => [] }
    assert.equal(hasOpenNativeDialog(closed as unknown as Document), false)
})

test('hasOpenNativeDialog: 按 ExtensionViewHost 真实结构穿探（外层标记→内层 [data-seed-ext-scope] 的 shadowRoot）', () => {
    const doc = {
        querySelector: () => null,
        querySelectorAll: (sel: string) => (sel === '[data-seed-ext-host]' ? [realHostNode(true)] : []),
    }
    assert.equal(hasOpenNativeDialog(doc as unknown as Document), true)

    const noDialog = {
        querySelector: () => null,
        querySelectorAll: (sel: string) => (sel === '[data-seed-ext-host]' ? [realHostNode(false)] : []),
    }
    assert.equal(hasOpenNativeDialog(noDialog as unknown as Document), false)

    // 内层 scope 元素缺失/无 shadowRoot 不命中
    const bare = {
        querySelector: () => null,
        querySelectorAll: (sel: string) => (sel === '[data-seed-ext-host]'
            ? [{ shadowRoot: null, querySelector: () => null }]
            : []),
    }
    assert.equal(hasOpenNativeDialog(bare as unknown as Document), false)
})

test('hasOpenNativeDialog: 注册表路径（doMount 注册 / 卸载注销，O(活跃数) 查询）', () => {
    const fakeSr = { querySelector: (s: string) => (s === 'dialog[open]' ? { tag: 'dialog' } : null) } as unknown as ShadowRoot
    const emptySr = { querySelector: () => null } as unknown as ShadowRoot

    const doc = { querySelector: () => null, querySelectorAll: () => [] }
    // try/finally 保证断言失败也能清理模块级注册表，不污染后续用例
    const offs: Array<() => void> = []
    try {
        offs.push(registerExtensionShadowRoot(fakeSr))
        offs.push(registerExtensionShadowRoot(emptySr))
        assert.equal(hasOpenNativeDialog(doc as unknown as Document), true)
        offs[0]()
        assert.equal(hasOpenNativeDialog(doc as unknown as Document), false)
        // 同一 shadowRoot 二次登记：引用计数，首个注销不影响仍活跃的第二个
        offs.push(registerExtensionShadowRoot(fakeSr))
        const offDup = registerExtensionShadowRoot(fakeSr)
        offDup()
        assert.equal(hasOpenNativeDialog(doc as unknown as Document), true, '双登记时首个注销不应移除仍活跃的登记')
        offs[2]()
        assert.equal(hasOpenNativeDialog(doc as unknown as Document), false)
        // 幂等注销
        offs[0]()
        assert.equal(hasOpenNativeDialog(doc as unknown as Document), false)
    } finally {
        for (const off of offs) off()
    }
})

test('hasOpenNativeDialog: 非浏览器环境不抛错（真·无 document 属性）', () => {
    const original = (globalThis as any).document
    Reflect.deleteProperty(globalThis, 'document')
    try {
        assert.equal(hasOpenNativeDialog(), false)
    } finally {
        if (original !== undefined) {
            Object.defineProperty(globalThis, 'document', { configurable: true, value: original })
        }
    }
})

test('宿主接线：createHostContext.ui 暴露 hasHeaderSlot/hasOpenDialog 且走 host-capabilities', () => {
    assert.match(runtimeCode, /hasHeaderSlot:\s*\(\)/)
    assert.match(runtimeCode, /hasOpenDialog:\s*\(\)/)
    assert.match(runtimeCode, /hasHostRouteActionsSlot/)
    assert.match(runtimeCode, /hasOpenNativeDialog/)
})

test('宿主标记与注册：ExtensionViewHost 挂载 shadowRoot 时登记注册表', () => {
    // 外层标记（兜底 DOM 探测锚点）
    assert.match(hostSource, /data-seed-ext-host/)
    // doMount 内注册 / 清理时注销
    assert.match(hostSource, /registerExtensionShadowRoot/)
})

test('宿主自身弹层 Escape 复用 hasOpenNativeDialog（不残留 document.querySelector 盲区）', () => {
    for (const [name, src] of [['ExtensionOverlayHost', overlaySource], ['ExtensionPanelModal', modalSource]] as const) {
        assert.match(stripComments(src), /hasOpenNativeDialog/, name)
        assert.doesNotMatch(stripComments(src), /querySelector\('dialog\[open\]'\)/, name)
    }
})
