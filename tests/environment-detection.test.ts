import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const read = (rel: string) => readFileSync(path.join(root, rel), 'utf8')

const environmentSource = read('src/utils/environment.ts')
const consumers = [
    'src/components/ViewHeader.vue',
    'src/components/AppSidebar.vue',
    'src/components/WindowControls.vue',
    'src/components/workspace/WorkspacePanel.vue',
]

test('environment util exposes a single source of truth for Tauri & mobile detection', async () => {
    assert.match(
        environmentSource,
        /export const isTauri =/,
        'utils/environment.ts should export lazy isTauri()',
    )
    assert.match(
        environmentSource,
        /export const isMobile =/,
        'utils/environment.ts should export lazy isMobile()',
    )
    assert.match(
        environmentSource,
        /export const isDesktopTauri = isTauri\(\) && !isMobile\(\)/,
        'utils/environment.ts should derive isDesktopTauri from isTauri() && !isMobile()',
    )
    assert.match(
        environmentSource,
        /typeof window !== 'undefined'[\s\S]*__TAURI_INTERNALS__/,
        'isTauri must guard window for Node tests and check __TAURI_INTERNALS__',
    )
    assert.doesNotMatch(
        environmentSource,
        /__TAURI__\b/,
        'isTauri should drop Tauri v1 __TAURI__ fallback',
    )
    assert.match(
        environmentSource,
        /Android\|iPhone\|iPad\|iPod/,
        'isMobile must match mobile user agents',
    )

    // Node 环境下安全可导入、不击穿，且惰性响应 window.__TAURI_INTERNALS__ 变化
    const envMod = await import('../src/utils/environment.ts')
    assert.equal(envMod.isTauri(), false)
    assert.equal(envMod.isDesktopTauri, false)
})

test('all four window-decoration consumers import isDesktopTauri instead of inlining detection', () => {
    for (const rel of consumers) {
        const source = read(rel)
        assert.match(
            source,
            /import \{ isDesktopTauri \} from ['"][^'"]*utils\/environment(\.ts)?['"]/,
            `${rel} should import isDesktopTauri from utils/environment`,
        )
        assert.doesNotMatch(
            source,
            /__TAURI_INTERNALS__/,
            `${rel} must not inline the Tauri runtime detection anymore`,
        )
        assert.doesNotMatch(
            source,
            /Android\|iPhone\|iPad\|iPod/,
            `${rel} must not inline the mobile UA exclusion anymore`,
        )
    }
})
