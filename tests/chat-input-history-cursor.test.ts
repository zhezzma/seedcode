import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const testDir = path.dirname(fileURLToPath(import.meta.url))
const source = readFileSync(path.resolve(testDir, '../src/composables/useChatInput.ts'), 'utf8')

test('ArrowUp history navigation moves the caret to the start for continuous back-browsing', () => {
    // ArrowUp 触发历史回溯的条件是「光标在第一行」；切换历史后 v-model 重置
    // textarea.value，浏览器会把光标默认放到末尾——多行历史下再按 ArrowUp
    // 会退化为普通光标上移，无法连续往前翻。因此回溯后必须显式把光标落回开头。
    assert.match(
        source,
        /savedDraft\.value = inputText\.value[\s\S]{0,600}?inputText\.value = history\[historyIndex\.value\][\s\S]{0,300}?focusTextareaAt\(0\)/,
        'ArrowUp history branch should move the caret to position 0 after switching history',
    )
})

test('ArrowDown history navigation moves the caret to the end for continuous forward-browsing', () => {
    // ArrowDown 触发条件是「光标在最后一行」；显式落尾兜住恢复草稿与当前文本
    // 相同、DOM 不更新、光标停留原处的边界，保证可连续往后翻。
    assert.match(
        source,
        /inputText\.value = savedDraft\.value[\s\S]{0,400}?focusTextareaAt\(inputText\.value\.length\)/,
        'ArrowDown history branch should move the caret to the end after switching history',
    )
})
