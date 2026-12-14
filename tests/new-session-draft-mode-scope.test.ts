import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const chatInputSource = readFileSync(path.join(root, 'src/composables/useChatInput.ts'), 'utf8')

test('new-session draft sentinel keys differ per gateway entry', async () => {
    // 各网关条目是不同服务器的输入框，切换账号时 switchGateway 还会把
    // 路由改写到 /new 再 reload——共用单值哨兵会让一台服务器上打的草稿在另一台上恢复出来
    const { newSessionDraftKeyFor } = await import('../src/stores/inputHistory.ts')

    assert.notEqual(newSessionDraftKeyFor('local'), newSessionDraftKeyFor('gw-a'))
    assert.notEqual(newSessionDraftKeyFor('gw-a'), newSessionDraftKeyFor('gw-b'))
    // 同一条目多次取值必须稳定
    assert.equal(newSessionDraftKeyFor('gw-a'), newSessionDraftKeyFor('gw-a'))
    // 本地托管条目 id 固定为 'local'，与旧版 local 哨兵兼容
    assert.equal(newSessionDraftKeyFor('local'), '__new_session_local__')
})

test('useChatInput routes the /new sentinel through the active gateway id on both write and restore', () => {
    // useChatInput 依赖 Vue/router 无法在 node:test 里 import，按仓库惯例做源码结构断言：
    // 草稿的写入（watch inputText）与恢复（restoreSessionDraft）两处都必须用条目感知的哨兵 key
    assert.match(
        chatInputSource,
        /const clearKey = _sessionKeyResolver\?\.\(\) \|\| newSessionDraftKeyFor\(useUiSettingsStore\(\)\.activeGatewayId\)[\s\S]*?setDraft\(clearKey, val\)/,
        'draft clear must use the gateway-scoped new-session sentinel key',
    )
    assert.match(
        chatInputSource,
        /scheduleDraftSave\(_sessionKeyResolver\?\.\(\) \|\| newSessionDraftKeyFor\(useUiSettingsStore\(\)\.activeGatewayId\), val\)/,
        'draft debounced write must use the gateway-scoped new-session sentinel key',
    )
    assert.match(
        chatInputSource,
        /const key = _sessionKeyResolver\?\.\(\) \|\| newSessionDraftKeyFor\(useUiSettingsStore\(\)\.activeGatewayId\)/,
        'draft restore must use the gateway-scoped new-session sentinel key',
    )
})
