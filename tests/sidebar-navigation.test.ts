import test from 'node:test'
import assert from 'node:assert/strict'
import { hiddenSessionSidebarPage, initialSidebarPins, normalizeSidebarPins, sidebarMenuPlacement, toggleSidebarPin } from '../src/utils/sidebar-navigation.ts'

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

test('More prefers right, flips left if needed, and clamps a short mobile viewport', () => {
    const desktop = { left: 0, top: 0, width: 1440, height: 900 }
    const right = sidebarMenuPlacement({ left: 12, top: 120, width: 264, height: 32 }, desktop, 320)
    assert.equal(right.left, 284)
    assert.equal(right.top, 120)

    const left = sidebarMenuPlacement({ left: 1100, top: 800, width: 264, height: 32 }, desktop, 320)
    assert.equal(left.left, 828)
    assert.equal(left.top, 572)

    const viewport = { left: 0, top: 0, width: 320, height: 480 }
    const mobile = sidebarMenuPlacement({ left: 12, top: 330, width: 296, height: 32 }, viewport, 400)
    assert.ok(mobile.left >= 8 && mobile.left + mobile.width <= 312)
    assert.ok(mobile.top >= 8 && mobile.top + mobile.maxHeight <= 472)
    assert.ok(mobile.top + mobile.maxHeight <= 322)
})

test('only a unique sidebar page represents its active hidden extension session', () => {
    const familiar = { extensionId: 'familiar', id: 'home' }
    const scheduler = { extensionId: 'scheduler', id: 'cron' }
    const entries = [familiar, scheduler]
    const hidden = { ownerExtensionId: familiar.extensionId, hiddenFromListings: true }
    assert.equal(hiddenSessionSidebarPage(hidden, entries), familiar)
    const native = { hiddenFromListings: true, sessionCategory: 'familiar', origin: { 'familiar-dedicated': { mode: 'companion' } } }
    assert.equal(hiddenSessionSidebarPage(native, entries), familiar)
    const unknownOld = { hiddenFromListings: true, sessionCategory: 'default', origin: { familiar: { mode: 'companion' } } }
    assert.equal(hiddenSessionSidebarPage(unknownOld, entries), undefined)
    assert.equal(hiddenSessionSidebarPage({ ...native, hiddenFromListings: false }, entries), undefined)
    assert.equal(hiddenSessionSidebarPage({ ...native, ownerDisabled: true }, entries), undefined)
    assert.equal(hiddenSessionSidebarPage({ ...native, ownerExtensionId: 'scheduler' }, entries), scheduler)

    assert.equal(hiddenSessionSidebarPage({ ...hidden, hiddenFromListings: false }, entries), undefined)
    assert.equal(hiddenSessionSidebarPage({ ...hidden, ownerDisabled: true }, entries), undefined)
    assert.equal(hiddenSessionSidebarPage({ ...hidden, deleted: true }, entries), undefined)
    assert.equal(hiddenSessionSidebarPage({ ...hidden, ownerExtensionId: 'uninstalled' }, entries), undefined)
    assert.equal(hiddenSessionSidebarPage(hidden, [...entries, { extensionId: 'familiar', id: 'another' }]), undefined)
    assert.equal(hiddenSessionSidebarPage(null, entries), undefined)
})
