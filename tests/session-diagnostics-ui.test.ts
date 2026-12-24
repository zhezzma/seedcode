import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
const source = (p: string) => readFileSync(new URL('../src/' + p, import.meta.url), 'utf8')

test('diagnostics are lazy inside the existing SessionInfoModal, not a global navigation or polling loop', () => {
    const modal = source('components/chat/SessionInfoModal.vue')
    const panel = source('components/chat/SessionDiagnosticsPanel.vue')
    assert.match(modal, /ref<'info' \| 'diagnostics'>\('info'\)/)
    assert.match(modal, /v-else-if="tab === 'diagnostics'"/)
    assert.match(panel, /\/api\/sessions\/\$\{encodeURIComponent\(props\.sessionId\)\}\/diagnostics/)
    assert.doesNotMatch(panel, /setInterval|setTimeout/)
    assert.match(panel, /@click="load"/)
})

test('diagnostic identity/gateway changes discard old work rather than query an old session on a new gateway', () => {
    const panel = source('components/chat/SessionDiagnosticsPanel.vue')
    assert.match(panel, /controller\?\.abort\(\)/)
    assert.match(panel, /if \(controller === request\) data\.value = value/)
    assert.match(panel, /watch\(\[\(\) => settings\.activeGatewayId, \(\) => settings\.apiBaseUrl, \(\) => settings\.token\], cancel/)
    assert.match(panel, /onBeforeUnmount\(cancel\)/)
    assert.doesNotMatch(panel, /err\.message|error\.message|v-html|JSON\.stringify/)
})

test('diagnostics tell the user cumulative ledger totals are not current context length and task list is bounded', () => {
    const zh = source('i18n/zh.ts')
    const en = source('i18n/en.ts')
    assert.match(zh, /不是当前上下文长度/)
    assert.match(en, /not current context size/)
    assert.match(zh, /估算模型成本（USD）/)
    assert.match(zh, /并非实际账单/)
    assert.match(en, /Estimated model cost \(USD\)/)
    assert.match(en, /not an actual bill/)
    assert.match(zh, /仅显示最近 50 项任务/)
    assert.match(en, /Only the 50 newest tasks are shown/)
})
