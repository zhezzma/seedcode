import test from 'node:test'
import assert from 'node:assert/strict'
import { initialSidebarPins, normalizeSidebarPins, toggleSidebarPin } from '../src/utils/sidebar-navigation.ts'

test('initial navigation fixes at most four extension pages without core management items', () => {
    const core = ['agents', 'models', 'extensions', 'prompts', 'mcp'].map(id => ({ id, extension: false }))
    const extras = ['a', 'b', 'c', 'd', 'e'].map(id => ({ id, extension: true }))
    assert.deepEqual(initialSidebarPins([...core, ...extras]), ['a', 'b', 'c', 'd'])
    assert.deepEqual(initialSidebarPins(core), [])
})

test('pins have no count limit and preserve absent extension preferences', () => {
    const initial = ['a', 'b', 'c', 'd', 'disabled-extension']
    const next = toggleSidebarPin(initial, 'models')
    assert.deepEqual(next, [...initial, 'models'])
    assert.deepEqual(toggleSidebarPin(next, 'b'), ['a', 'c', 'd', 'disabled-extension', 'models'])
    assert.deepEqual(toggleSidebarPin(['models'], 'models'), [])
})

test('persisted empty list is distinct from default and invalid values are normalized', () => {
    assert.equal(normalizeSidebarPins(undefined), null)
    assert.equal(normalizeSidebarPins('bad'), null)
    assert.deepEqual(normalizeSidebarPins([]), [])
    assert.deepEqual(normalizeSidebarPins(['a', '', null, 'a', 3, 'b']), ['a', 'b'])
})
