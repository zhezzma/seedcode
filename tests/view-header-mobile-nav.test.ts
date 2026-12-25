import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const read = (rel: string) => readFileSync(path.join(root, rel), 'utf8')

const viewHeaderSource = read('src/components/ViewHeader.vue')
const mainLayoutSource = read('src/layouts/MainLayout.vue')
const homeViewSource = read('src/views/HomeView.vue')
const zhSource = read('src/i18n/zh.ts')
const enSource = read('src/i18n/en.ts')

test('ViewHeader goBack falls back to home when there is no in-app history', () => {
    // 深链直达/重启落地时 history.state.back 为空，router.back() 会空转甚至退出 webview；
    // 兜底回首页（home 会 redirect 到 chat/new），语义与 AgentsView.clearSelection 一致
    assert.match(
        viewHeaderSource,
        /history\.state[\s\S]{0,80}?\.back/,
        'goBack should inspect history.state.back before calling router.back()',
    )
    assert.match(
        viewHeaderSource,
        /router\.replace\(\{\s*name:\s*'home'/,
        'goBack should fall back to the home route when no back entry exists',
    )
})

test('mobile top-level pages share the drawer entry and detail pages retain Back', () => {
    assert.match(viewHeaderSource, /v-if="isMainPage"[\s\S]*?@click="openSidebar"[\s\S]*?lg:hidden[\s\S]*?common\.openSidebar/)
    assert.match(viewHeaderSource, /v-else type="button" @click="goBack"[\s\S]*?common\.back/)
    assert.match(viewHeaderSource, /getElementById\('sidebar-drawer'\)/)
    assert.match(viewHeaderSource, /drawer instanceof HTMLInputElement && !drawer.checked/)
    const chatHeader = read('src/components/chat/ChatHeader.vue')
    assert.match(chatHeader, /<ViewHeader(?:[^"'>]|"[^"]*"|'[^']*')*\bis-main-page(?:\s|>)/)
    assert.doesNotMatch(chatHeader, /sidebar-drawer/)
})

test('sidebar drawer node and router-view live exactly once, in MainLayout', () => {
    const mainLayoutTemplate = mainLayoutSource.replace(/<!--[\s\S]*?-->/g, '')
    assert.equal(
        mainLayoutTemplate.match(/id="sidebar-drawer"/g)?.length,
        1,
        'MainLayout should host exactly one global mobile sidebar drawer node',
    )
    assert.equal(
        mainLayoutTemplate.match(/<router-view\b/g)?.length,
        1,
        'MainLayout should host a single persistent <router-view /> across breakpoints',
    )
    assert.match(
        mainLayoutSource,
        /AppSidebar/,
        'MainLayout should render AppSidebar',
    )
    assert.match(
        mainLayoutSource,
        /:aria-label="\$t\('common\.closeSidebar'\)"/,
        'drawer overlay label should be localized',
    )
    assert.doesNotMatch(
        homeViewSource,
        /sidebar-drawer/,
        'HomeView must no longer mount its own drawer copy (would shadow the layout node)',
    )
    assert.doesNotMatch(
        homeViewSource,
        /import AppSidebar/,
        'HomeView no longer renders AppSidebar directly, the orphan import must go',
    )
})

test('drawer label keys exist in both locales', () => {
    const zhCommon = zhSource.match(/common:\s*\{([\s\S]*?)\n    \},/)?.[1] ?? ''
    const enCommon = enSource.match(/common:\s*\{([\s\S]*?)\n    \},/)?.[1] ?? ''
    for (const [name, block] of [['zh', zhCommon], ['en', enCommon]] as const) {
        for (const key of ['openSidebar', 'closeSidebar']) {
            assert.match(
                block,
                new RegExp(`${key}:\\s*['"][^'"]+['"]`),
                `${name}.ts common should define ${key}`,
            )
        }
    }
})
