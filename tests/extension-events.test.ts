import test from 'node:test'
import assert from 'node:assert/strict'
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
