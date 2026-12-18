import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
    VIEW_PROPS_COMPARE_DEPTH,
    areViewPropsEqual,
    shallowPropsEqual,
    snapshotViewProps,
} from '../src/components/extensions/view-props-compare.ts'

test('C7: VIEW_PROPS_COMPARE_DEPTH 与 snapshotViewProps 深度对齐为 2，第 2 层普通对象原地修改可触发更新', () => {
    assert.equal(VIEW_PROPS_COMPARE_DEPTH, 2)

    const nested = { text: 'hello', count: 1 }
    const initial = { item: nested, flag: true }
    const snap = snapshotViewProps(initial)

    // 未修改时判定相等
    assert.equal(areViewPropsEqual(snap, { item: nested, flag: true }), true)
    // 第 2 层普通对象被原地修改（同引用）时，不得因 Object.is 短路误判相等
    nested.text = 'hello world'
    assert.equal(areViewPropsEqual(snap, { item: nested, flag: true }), false)

    // 更新快照后再次判定相等
    const snap2 = snapshotViewProps({ item: nested, flag: true })
    assert.equal(areViewPropsEqual(snap2, { item: nested, flag: true }), true)

    // 新增/删除第 2 层键同样可检测
    ;(nested as Record<string, unknown>).extra = 42
    assert.equal(areViewPropsEqual(snap2, { item: nested, flag: true }), false)
})

test('C7: snapshotViewProps 对第 2 层数组拷贝 1 层，原地 push/修改元素可触发更新', () => {
    const list = ['a', 'b']
    const snap = snapshotViewProps({ list })

    assert.equal(areViewPropsEqual(snap, { list }), true)

    list.push('c')
    assert.equal(areViewPropsEqual(snap, { list }), false)

    const snap2 = snapshotViewProps({ list })
    assert.equal(areViewPropsEqual(snap2, { list }), true)

    list[1] = 'B'
    assert.equal(areViewPropsEqual(snap2, { list }), false)
})

test('C7: null 原型普通对象同样按第 2 层拷贝，不丢失属性检测', () => {
    const dict = Object.create(null) as Record<string, unknown>
    dict.k = 'v1'
    const snap = snapshotViewProps({ dict })

    assert.equal(areViewPropsEqual(snap, { dict }), true)
    dict.k = 'v2'
    assert.equal(areViewPropsEqual(snap, { dict }), false)
})

test('C7: 非普通对象（Date/Map/Set/RegExp/函数/类实例）保持原引用安全透传', () => {
    class CustomBox {
        value: number
        constructor(v: number) {
            this.value = v
        }
    }

    const d = new Date('2026-01-01T00:00:00Z')
    const m = new Map([['a', 1]])
    const s = new Set(['x'])
    const re = /abc/g
    const fn = () => 'ok'
    const box = new CustomBox(7)

    const snap = snapshotViewProps({ d, m, s, re, fn, box, nil: null, undef: undefined })

    assert.equal(snap.d, d)
    assert.equal(snap.m, m)
    assert.equal(snap.s, s)
    assert.equal(snap.re, re)
    assert.equal(snap.fn, fn)
    assert.equal(snap.box, box)
    assert.equal(snap.nil, null)
    assert.equal(snap.undef, undefined)
    assert.equal(areViewPropsEqual(snap, { d, m, s, re, fn, box, nil: null, undef: undefined }), true)
})

test('C7: 第 3 层对象保持原引用（不超过对比深度 2，避免无界深拷贝）', () => {
    const deep = { leaf: 1 }
    const mid = { deep }
    const snap = snapshotViewProps({ mid })

    assert.notEqual(snap.mid, mid)
    assert.equal((snap.mid as Record<string, unknown>).deep, deep)
    assert.equal(shallowPropsEqual(snap, { mid }, VIEW_PROPS_COMPARE_DEPTH), true)
})

test('C7: ExtensionViewHost 复用 view-props-compare，且仅在真正 update 时快照（跳过帧零额外分配）', () => {
    const hostSrc = readFileSync(resolve('src/components/extensions/ExtensionViewHost.vue'), 'utf-8')
    assert.match(hostSrc, /from '\.\/view-props-compare'/)
    assert.match(
        hostSrc,
        /if \(areViewPropsEqual\(lastViewProps, nextObj\)\) return\s*lastViewProps = snapshotViewProps\(nextObj\)/,
    )
})
