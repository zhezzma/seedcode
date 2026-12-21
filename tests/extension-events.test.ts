import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
    clearExtensionEventCache,
    emitExtensionEvent,
    onExtensionEvent,
} from '../src/composables/extension-events.ts'

test('onExtensionEvent replays latest cached snapshot per (event, sessionKey)', () => {
    clearExtensionEventCache()
    emitExtensionEvent('ext.tasklist_state', { tasks: [{ id: 1, subject: 'step 1', status: 'in_progress' }], rev: 1 }, 'main-10')
    emitExtensionEvent('ext.tasklist_state', { tasks: [{ id: 1, subject: 'step 1', status: 'completed' }], rev: 2 }, 'main-10')
    emitExtensionEvent('ext.tasklist_state', { tasks: [{ id: 2, subject: 'other', status: 'pending' }], rev: 1 }, 'main-20')

    const seen: Array<{ data: unknown; sessionKey?: string }> = []
    const off = onExtensionEvent('ext.tasklist_state', (data, sessionKey) => {
        seen.push({ data, sessionKey })
    })
    try {
        assert.deepEqual(seen, [
            {
                data: { tasks: [{ id: 1, subject: 'step 1', status: 'completed' }], rev: 2 },
                sessionKey: 'main-10',
            },
            {
                data: { tasks: [{ id: 2, subject: 'other', status: 'pending' }], rev: 1 },
                sessionKey: 'main-20',
            },
        ])
    } finally {
        off()
        clearExtensionEventCache()
    }
})

test('onExtensionEvent respects { replay: false } and clearExtensionEventCache resets state', () => {
    clearExtensionEventCache()
    emitExtensionEvent('ext.goal_state', { enabled: true }, 'main-1')

    const suppressed: unknown[] = []
    const off1 = onExtensionEvent(
        'ext.goal_state',
        (data) => {
            suppressed.push(data)
        },
        { replay: false },
    )
    assert.equal(suppressed.length, 0)
    off1()

    clearExtensionEventCache()
    const afterClear: unknown[] = []
    const off2 = onExtensionEvent('ext.goal_state', (data) => {
        afterClear.push(data)
    })
    assert.equal(afterClear.length, 0)
    off2()
})

test('E-04: onExtensionEvent filters replay by sessionKey, caps outer latestEvents LRU at 64, and ctx.events.on forwards options', () => {
    clearExtensionEventCache()
    try {
        emitExtensionEvent('ext.scoped', { n: 1 }, 'sess-1')
        emitExtensionEvent('ext.scoped', { n: 2 }, 'sess-2')

        const onlySess1: Array<{ data: unknown; key?: string }> = []
        const off1 = onExtensionEvent(
            'ext.scoped',
            (data, key) => onlySess1.push({ data, key }),
            { sessionKey: 'sess-1' },
        )
        assert.deepEqual(onlySess1, [{ data: { n: 1 }, key: 'sess-1' }])
        off1()

        const missSess: unknown[] = []
        const offMiss = onExtensionEvent(
            'ext.scoped',
            (data) => missSess.push(data),
            { sessionKey: 'sess-missing' },
        )
        assert.equal(missSess.length, 0)
        offMiss()

        // Outer latestEvents LRU cap (64 distinct event names): oldest unrefreshed event is evicted
        clearExtensionEventCache()
        for (let i = 0; i < 64; i++) {
            emitExtensionEvent(`ext.ev_${i}`, { i }, 's')
        }
        // Touch ext.ev_0 so ext.ev_1 becomes oldest
        emitExtensionEvent('ext.ev_0', { i: 0, refreshed: true }, 's')
        emitExtensionEvent('ext.ev_64', { i: 64 }, 's')

        const seenEv0: unknown[] = []
        const seenEv1: unknown[] = []
        const seenEv64: unknown[] = []
        const o0 = onExtensionEvent('ext.ev_0', (d) => seenEv0.push(d))
        const o1 = onExtensionEvent('ext.ev_1', (d) => seenEv1.push(d))
        const o64 = onExtensionEvent('ext.ev_64', (d) => seenEv64.push(d))
        assert.equal(seenEv0.length, 1)
        assert.equal(seenEv1.length, 0)
        assert.equal(seenEv64.length, 1)
        o0()
        o1()
        o64()

        // ctx.events.on forwards options to onExtensionEvent
        const runtimeSrc = readFileSync(resolve('src/composables/extensions/extension-runtime.ts'), 'utf-8')
        assert.match(runtimeSrc, /events:\s*\{\s*on:\s*\(eventName, fn, options\)[\s\S]*onExtensionEvent\(\s*eventName,[\s\S]*options,\s*\)/)

        // Symbol-keyed global cache never collides with a literal "__global__" sessionKey
        clearExtensionEventCache()
        emitExtensionEvent('ext.collision', { kind: 'global' }, undefined)
        emitExtensionEvent('ext.collision', { kind: 'literal' }, '__global__')

        const allSeen: Array<{ data: unknown; key?: string }> = []
        const offAll = onExtensionEvent('ext.collision', (data, key) => allSeen.push({ data, key }))
        assert.deepEqual(allSeen, [
            { data: { kind: 'global' }, key: undefined },
            { data: { kind: 'literal' }, key: '__global__' },
        ])
        offAll()

        const literalOnly: Array<{ data: unknown; key?: string }> = []
        const offLiteral = onExtensionEvent(
            'ext.collision',
            (data, key) => literalOnly.push({ data, key }),
            { sessionKey: '__global__' },
        )
        assert.deepEqual(literalOnly, [{ data: { kind: 'literal' }, key: '__global__' }])
        offLiteral()
    } finally {
        clearExtensionEventCache()
    }
})
