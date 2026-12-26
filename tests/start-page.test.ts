import test from 'node:test'
import assert from 'node:assert/strict'
import { createMemoryHistory, createRouter } from 'vue-router'
import { installStartPageGuards } from '../src/router/start-page.ts'
import { globalManifestViews } from '../src/extensions/extension-registry.ts'
import { extensionStartPages } from '../src/extensions/start-pages.ts'
import type { ExtensionUiManifestEntry, ExtensionViewSlot } from '../src/extensions/types.ts'
import { normalizeLastPage, normalizeStartPage } from '../src/utils/start-page.ts'

for (const available of [true, false]) {
    for (const pending of [true, false]) {
        test(`incoming deep link wins over startup (pending=${pending}, available=${available})`, async () => {
            const router = createRouter({ history: createMemoryHistory(), routes: [
                { path: '/', redirect: { name: 'chat' } },
                { path: '/chat/:sessionkey?', name: 'chat', component: {} },
                { path: '/new', component: {} },
            ] })
            const started = Promise.withResolvers<void>()
            const lookup = Promise.withResolvers<boolean>()
            installStartPageGuards(router, () => '/chat/previous', async () => {
                started.resolve()
                return lookup.promise
            })
            const launch = router.push('/')
            await started.promise
            const click = router.push('/chat/notification')
            if (!pending) await click
            lookup.resolve(available)
            await Promise.all([launch, click])
            assert.equal(router.currentRoute.value.path, '/chat/notification')
        })
    }
}

function entry(extensionId: string, id: string, slot: ExtensionViewSlot): ExtensionUiManifestEntry {
    return { extensionId, extensionName: extensionId, id, slot, mode: 'bundle', order: 0 }
}

test('start pages use each sidebar extension once and resolve section home instead of a detail view', () => {
    globalManifestViews.value = [
        { ...entry('tools', 'main', 'sidebar-page'), extensionName: '工具', label: { 'zh-CN': '工具', 'en-US': 'Tools' } },
        entry('tools', 'second', 'sidebar-page'), entry('tools', 'widget', 'sidebar-section'),
        { ...entry('collection', 'widget', 'sidebar-section'), label: { 'zh-CN': '最近打开', 'en-US': 'Recent' } },
        entry('collection', 'app', 'page'),
        entry('collection', 'home', 'page'), entry('other', 'widget', 'sidebar-section'),
        entry('other', 'index', 'page'), entry('no-route', 'widget', 'sidebar-section'),
        entry('hidden', 'home', 'page'), entry('settings', 'controls', 'extension-settings'),
        entry('bucket', 'sessions', 'sidebar-session-bucket'),
    ]
    try {
        assert.deepEqual(extensionStartPages('zh'), [
            { label: '工具', value: '/ext/tools/main' },
            { label: 'collection', value: '/ext/collection/home' },
            { label: 'other', value: '/ext/other/index' },
        ])
        assert.equal(extensionStartPages('en')[0].label, 'Tools')
        globalManifestViews.value = []
        assert.deepEqual(extensionStartPages('en'), [])
    } finally {
        globalManifestViews.value = []
    }
})

test('all standalone pages can be restored, excluding setup and transient parameters', () => {
    for (const value of [null, {}, 'https://example.org', '//host', '/setup', '/settings?token=abc', '/ext/x/..', '/ext/x/home?token=abc', '/chat/1#private']) {
        assert.equal(normalizeStartPage(value), 'home')
        assert.equal(normalizeLastPage(value), undefined)
    }
    assert.equal(normalizeStartPage('last'), 'last')
    assert.equal(normalizeStartPage('/ext/scheduler/cron'), '/ext/scheduler/cron')
    for (const path of ['/new', '/settings', '/logs', '/agents', '/models', '/extensions', '/prompts', '/mcp', '/chat/main-42', '/ext/spaces/app?id=my-space', '/ext/hooks/hooks']) {
        assert.equal(normalizeLastPage(path), path)
    }
})
