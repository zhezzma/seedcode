import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const read = (rel: string) => readFileSync(path.join(root, rel), 'utf8')

const viewHeaderSource = read('src/components/ViewHeader.vue')
const chatHeaderSource = read('src/components/chat/ChatHeader.vue')

test('ViewHeader 顶栏显式声明 relative 作为全宽包含块', () => {
    assert.match(
        viewHeaderSource,
        /<div class="relative shrink-0 navbar min-h-\[3rem\]"/,
        'ViewHeader root navbar must explicitly set relative so header tooltips resolve 100% against the header width',
    )
})

test('ChatHeader 状态 tooltip 使用全宽包含块 + w-max + wrap-anywhere，避免移动端溢屏与桌面塌缩', () => {
    const actionsMatch = chatHeaderSource.match(/<template #actions>\s*<div class="([^"]*)">/)
    assert.ok(actionsMatch, 'ChatHeader #actions wrapper div must exist')
    assert.doesNotMatch(
        actionsMatch[1],
        /\brelative\b/,
        'ChatHeader #actions wrapper must not set relative (narrow containing block would clamp tooltip 100% width)',
    )

    const tipMatch = chatHeaderSource.match(
        /<div id="chat-status-tooltip" role="tooltip"[\s\S]*?class="([^"]*)"/,
    )
    assert.ok(tipMatch, 'ChatHeader must render #chat-status-tooltip')
    const tipClass = tipMatch[1]

    assert.match(tipClass, /\bw-max\b/, 'status tooltip must use w-max so short text does not collapse into a narrow column')
    assert.match(tipClass, /\bwrap-anywhere\b/, 'status tooltip must wrap unbreakable tokens within max-w')
    assert.doesNotMatch(tipClass, /\bwhitespace-nowrap\b/, 'status tooltip must not use whitespace-nowrap (causes mobile horizontal overflow)')

    // 常规态与 Desktop Tauri wcPad 态均基于包含块 100% 限宽
    assert.match(
        chatHeaderSource,
        /right-2 max-w-\[min\(24rem,calc\(100%-1rem\)\)\]/,
        'default alignment must clamp tooltip inside ViewHeader width with safe margin',
    )
    assert.match(
        chatHeaderSource,
        /right-\[144px\] max-w-\[min\(24rem,calc\(100%-144px-0\.5rem\)\)\]/,
        'Desktop Tauri wcPad mode must align under actions and subtract 144px from max-w',
    )
})

test('ChatHeader 状态 tooltip 过滤触屏 pointer 悬停且 Escape/点外部均清空悬停态', () => {
    assert.match(
        chatHeaderSource,
        /onStatusPointerEnter[\s\S]*?pointerType !== 'touch'/,
        'pointerenter handler must ignore touch pointers to prevent sticky hover',
    )
    assert.match(
        chatHeaderSource,
        /onStatusPointerLeave[\s\S]*?pointerType !== 'touch'/,
        'pointerleave handler must ignore touch pointers',
    )

    const outsideMatch = chatHeaderSource.match(/const handleClickOutside = [\s\S]*?\n\}/)
    assert.ok(outsideMatch, 'handleClickOutside must exist')
    assert.match(outsideMatch[0], /showStatusTip\.value = false/, 'handleClickOutside must clear showStatusTip')
    assert.match(outsideMatch[0], /statusTipHover\.value = false/, 'handleClickOutside must clear statusTipHover')

    assert.match(
        chatHeaderSource,
        /@keydown\.escape="showStatusTip = false; statusTipHover = false"/,
        'Escape key must dismiss both pinned and hovered tooltip states',
    )
})

test('optional center extension substitutes normal title only for matching sessions', () => {
    const chat = readFileSync(new URL('../src/components/chat/ChatHeader.vue', import.meta.url), 'utf8')
    const view = readFileSync(new URL('../src/components/ViewHeader.vue', import.meta.url), 'utf8')
    assert.match(chat, /getExtensionViewsBySlot\('chat-header-center', sessionViewMatch.value\)/)
    assert.match(chat, /sessionCategory: currentSessionRow.value\?\.sessionCategory/)
    assert.match(chat, /:centered="headerCenterViews.length > 0"/)
    assert.match(chat, /v-if="!headerCenterViews.length"/)
    assert.match(chat, /#center[\s\S]*?ExtensionViewHost v-for="v in headerCenterViews"/)
    assert.match(view, /grid-template-columns: minmax\(min-content, 1fr\) minmax\(0, max-content\) minmax\(min-content, 1fr\)/)
    assert.match(view, /<slot v-else name="actions"><\/slot>/)
    assert.doesNotMatch(view, /justify-center overflow-hidden/, 'center slot must not clip an extension badge or popup')
})
