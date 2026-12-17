import test from 'node:test'
import assert from 'node:assert/strict'

import { getByPath, setByPath } from '../src/utils/json-pointer.ts'
import { updateSurfaceDataModel, getSurface, clearSurfacesExceptPrefix } from '../src/composables/useA2UISurfaces.ts'

/**
 * A2UI 数据模型原型污染回归测试（代码审核 #2）。
 *
 * 背景：A2UI updateDataModel 的 path/value 都来自 AI 输出。
 * 活路径是 useA2UISurfaces.updateSurfaceDataModel（useChatMessages 调用），
 * 裸遍历 / Object.assign 时 `/__proto__/x`、`/constructor/prototype/x`
 * 与根路径 own key "__proto__" 均可污染 Object.prototype。
 * 修复：所有写入方共用 utils/json-pointer 的防护版 setByPath。
 */

test('setByPath rejects __proto__/constructor/prototype traversal', () => {
    const obj: any = { list: [{}] }

    setByPath(obj, '/__proto__/polluted', 'pwned')
    setByPath(obj, '/constructor/prototype/x', 1)
    setByPath(obj, '/list/0/__proto__/y', 1)

    assert.equal(({} as any).polluted, undefined)
    assert.equal(({} as any).x, undefined)
    assert.equal(({} as any).y, undefined)
    // 合法兄弟字段不受影响
    assert.deepEqual(obj.list, [{}])
})

test('setByPath root merge skips unsafe own keys but keeps safe ones', () => {
    // JSON.parse 会把 "__proto__" 建成 own key（绕过它必须走这条路径构造）
    const value = JSON.parse('{"__proto__": {"polluted": true}, "ok": 1}')
    const obj: any = {}
    setByPath(obj, '/', value)
    assert.equal(({} as any).polluted, undefined)
    assert.equal(obj.ok, 1)
})

test('setByPath still performs normal writes (arrays, nested objects, root merge)', () => {
    const obj: any = { list: [{ n: 0 }] }
    setByPath(obj, '/list/0/n', 5)
    setByPath(obj, '/a/b', 'c')
    setByPath(obj, '/', JSON.parse('{"top": true}'))
    assert.equal(obj.list[0].n, 5)
    assert.equal(obj.a.b, 'c')
    assert.equal(obj.top, true)
})

test('live path updateSurfaceDataModel cannot pollute Object.prototype', () => {
    assert.equal(updateSurfaceDataModel('t-pollute-proto', '/__proto__/polluted', 'pwned'), true)
    assert.equal(updateSurfaceDataModel('t-pollute-ctor', '/constructor/prototype/x', 1), true)
    assert.equal(
        updateSurfaceDataModel('t-pollute-root', '/', JSON.parse('{"__proto__": {"polluted": true}, "ok": 1}')),
        true
    )

    assert.equal(({} as any).polluted, undefined)
    assert.equal(({} as any).x, undefined)
})

test('live path updateSurfaceDataModel still writes normal values', () => {
    assert.equal(updateSurfaceDataModel('t-ok', '/user/name', 'alice'), true)
    assert.equal(getSurface('t-ok')?.dataModel.user.name, 'alice')

    // 幂等去重：相同内容第二次不再执行
    assert.equal(updateSurfaceDataModel('t-ok', '/user/name', 'alice'), false)
})

test('clearSurfacesExceptPrefix preserves trace: surfaces while clearing regular chat surfaces', () => {
    updateSurfaceDataModel('trace:run-1:s1', '/status', 'running')
    updateSurfaceDataModel('chat-surface-1', '/step', 1)
    updateSurfaceDataModel('chat-surface-2', '/step', 2)

    clearSurfacesExceptPrefix('trace:')

    assert.equal(getSurface('trace:run-1:s1')?.dataModel.status, 'running')
    assert.equal(getSurface('chat-surface-1'), undefined)
    assert.equal(getSurface('chat-surface-2'), undefined)

    // 清理测试残留
    clearSurfacesExceptPrefix('__nonexistent__')
})

test('setByPath blocks /toString/call prototype method DoS and rejects malformed array indices', () => {
    const origToStringCall = Object.prototype.toString.call
    const origArrayToStringCall = Array.prototype.toString.call
    try {
        const obj: any = { list: [{ ok: true }], prim: 'scalar' }

        setByPath(obj, '/toString/call', 'pwned')
        assert.equal(Object.prototype.toString.call, origToStringCall)
        assert.equal(Object.prototype.toString.call({}), '[object Object]')
        assert.equal(typeof obj.toString, 'object')
        assert.equal(obj.toString.call, 'pwned')

        // Array target rejects non-index segments (e.g. /list/toString/call, negative, float, leading zero, empty)
        setByPath(obj, '/list/toString/call', 'pwned')
        setByPath(obj, '/list/-1/x', 1)
        setByPath(obj, '/list/1.5/x', 1)
        setByPath(obj, '/list/01/x', 1)
        setByPath(obj, '/list//x', 1)
        setByPath(obj, '/list/push', 'evil')
        assert.equal(Array.prototype.toString.call, origArrayToStringCall)
        assert.equal(Object.hasOwn(obj.list, 'toString'), false)
        assert.equal(Object.hasOwn(obj.list, 'push'), false)
        assert.equal(obj.list.length, 1)

        // Primitive intermediate segment is safely replaced with a fresh plain object instead of throwing
        setByPath(obj, '/prim/nested', 42)
        assert.deepEqual(obj.prim, { nested: 42 })
    } finally {
        assert.equal(Object.prototype.toString.call, origToStringCall)
        assert.equal(Array.prototype.toString.call, origArrayToStringCall)
    }
})

test('getByPath blocks prototype traversal and enforces own-property reads', () => {
    assert.equal(getByPath({}, '/constructor/constructor'), undefined)
    assert.equal(getByPath({}, '/__proto__/toString'), undefined)
    assert.equal(getByPath({}, '/prototype/x'), undefined)
    assert.equal(getByPath({}, '/toString/call'), undefined)
    assert.equal(getByPath({}, '/valueOf'), undefined)

    const model = {
        user: { name: 'alice', 'a/b': 1, 'c~d': 2 },
        list: ['zero', { v: 9 }],
    }
    assert.equal(getByPath(model, '/user/name'), 'alice')
    assert.equal(getByPath(model, '/user/a~1b'), 1)
    assert.equal(getByPath(model, '/user/c~0d'), 2)
    assert.equal(getByPath(model, '/list/0'), 'zero')
    assert.equal(getByPath(model, '/list/1/v'), 9)
    assert.equal(getByPath(model, '/list/push'), undefined)
    assert.equal(getByPath(model, '/list/01'), undefined)
    assert.equal(getByPath(model, '/list/-1'), undefined)
    assert.equal(getByPath(model, '/user/name/toString'), undefined)
})
