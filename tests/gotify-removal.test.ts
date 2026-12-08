import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')

/** 递归列出 dir 下内容（不区分大小写）匹配 needle 的文件路径。
 *  纯 Node 实现，等价于 `grep -rilI <needle> <dir>`：此前直接 execSync grep，
 *  在没有 grep/true 的环境（标准 Windows cmd、未把 Git usr/bin 放进 PATH）必败。 */
function findFilesMatching(dir: string, needle: RegExp): string[] {
    const hits: string[] = []
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
            hits.push(...findFilesMatching(full, needle))
        } else if (entry.isFile() && needle.test(readFileSync(full, 'utf8'))) {
            hits.push(full)
        }
    }
    return hits
}

test('gotify source files are fully removed', () => {
    assert.equal(existsSync(path.join(root, 'src/composables/useGotify.ts')), false)
    assert.equal(existsSync(path.join(root, 'src-tauri/src/gotify.rs')), false)
})

test('no gotify references remain in frontend sources', () => {
    // 排除 i18n 历史无关目录；这里直接全仓库 src 扫描
    assert.deepEqual(findFilesMatching(path.join(root, 'src'), /gotify/i), [])
})

test('no gotify references remain in tauri rust sources', () => {
    assert.deepEqual(findFilesMatching(path.join(root, 'src-tauri/src'), /gotify/i), [])
})

test('settings store no longer persists gotify fields', () => {
    const storeSource = readFileSync(path.join(root, 'src/stores/setting.ts'), 'utf8')
    assert.doesNotMatch(storeSource, /gotify/i)
})

test('SettingsView removed the gotify entry, modal and handlers', () => {
    const viewSource = readFileSync(path.join(root, 'src/views/SettingsView.vue'), 'utf8')
    assert.doesNotMatch(viewSource, /gotify/i)
    assert.doesNotMatch(viewSource, /BellIcon/)
})

test('i18n drops gotify-specific keys in zh and en', () => {
    const zhSource = readFileSync(path.join(root, 'src/i18n/zh.ts'), 'utf8')
    const enSource = readFileSync(path.join(root, 'src/i18n/en.ts'), 'utf8')
    for (const source of [zhSource, enSource]) {
        assert.doesNotMatch(source, /gotify/i)
        assert.doesNotMatch(source, /serverAddress/)
        assert.doesNotMatch(source, /clientToken/)
    }
})

test('useAppInit no longer initializes gotify', () => {
    const initSource = readFileSync(path.join(root, 'src/composables/useAppInit.ts'), 'utf8')
    assert.doesNotMatch(initSource, /gotify/i)
})
