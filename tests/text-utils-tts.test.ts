import test from 'node:test'
import assert from 'node:assert/strict'

import { cleanTextForTTS } from '../src/utils/textUtils.ts'

test('cleanTextForTTS preserves normal parenthetical words containing lowercase o', () => {
    assert.equal(cleanTextForTTS('Check (foo) and (hello world) options (optional)'), 'Check (foo) and (hello world) options (optional)')
    assert.equal(cleanTextForTTS('配置说明（参考 protocol 文档）'), '配置说明（参考 protocol 文档）')
})

test('cleanTextForTTS still strips kaomoji parenthetical expressions', () => {
    assert.equal(cleanTextForTTS('好耶 (╯▽╰) 太棒了'), '好耶 太棒了')
    assert.equal(cleanTextForTTS('你好（≧▽≦）世界'), '你好世界')
})

test('cleanTextForTTS handles long unclosed parentheses in linear time without quadratic backtracking', () => {
    const pathological = '(' + 'a'.repeat(50_000)
    const start = performance.now()
    const out = cleanTextForTTS(pathological)
    const elapsedMs = performance.now() - start
    assert.equal(out, pathological)
    assert.ok(elapsedMs < 100, `expected linear time (<100ms), got ${elapsedMs.toFixed(1)}ms`)
})
