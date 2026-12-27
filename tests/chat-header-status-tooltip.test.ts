import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { statusTooltipSpace, statusTooltipLeft } from '../src/utils/header-status-tooltip.ts'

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
    const actionsMatch = viewHeaderSource.match(/<div class="([^"]*justify-end gap-2\.5)">/)
    assert.ok(actionsMatch, 'ViewHeader shared actions wrapper must exist')
    assert.doesNotMatch(
        actionsMatch[1],
        /\brelative\b/,
        'ViewHeader shared actions wrapper must not set relative (narrow containing block would clamp tooltip 100% width)',
    )

    const tipMatch = chatHeaderSource.match(
        /<div id="chat-status-tooltip" role="tooltip"[\s\S]*?class="([^"]*)"/,
    )
    assert.ok(tipMatch, 'ChatHeader must render #chat-status-tooltip')
    const tipClass = tipMatch[1]

    assert.match(tipClass, /\bw-max\b/, 'status tooltip must use w-max so short text does not collapse into a narrow column')
    assert.match(tipClass, /\bwrap-anywhere\b/, 'status tooltip must wrap unbreakable tokens within max-w')
    assert.doesNotMatch(tipClass, /\bwhitespace-nowrap\b/, 'status tooltip must not use whitespace-nowrap (causes mobile horizontal overflow)')

    assert.match(chatHeaderSource, /ref="statusTipAnchor"/)
    assert.match(chatHeaderSource, /anchor\.getBoundingClientRect\(\)/)
    assert.match(chatHeaderSource, /statusTooltipLeft\(rect, space, width\)/)
    assert.match(chatHeaderSource, /tip\.style\.maxWidth/)
    assert.match(chatHeaderSource, /window\.visualViewport/)
    assert.match(chatHeaderSource, /ResizeObserver/)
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
    assert.match(view, /<div class="[^"]*justify-end gap-2\.5">\s*<slot name="actions"><\/slot>/)
    assert.doesNotMatch(view, /justify-center overflow-hidden/, 'center slot must not clip an extension badge or popup')
})

test('status tooltip centers below the indicator when it fits and clamps at mobile edges', () => {
    const header = { left: 0, right: 360, bottom: 48 }
    const viewport = { left: 0, right: 360, top: 0, bottom: 800 }
    const center = { left: 174, right: 186, top: 18, bottom: 30 }
    const space = statusTooltipSpace(header, viewport, center)
    assert.equal(space.width, 344)
    assert.equal(space.top, 54)
    assert.equal(statusTooltipLeft(center, space, 120), 120)
    assert.equal(statusTooltipLeft({ left: 12, right: 24 }, space, 180), 8)
    assert.equal(statusTooltipLeft({ left: 342, right: 354 }, space, 180), 172)
    assert.equal(statusTooltipLeft(center, space, 344), 8)
})

test('status tooltip respects narrow desktop chat panel and zoomed mobile viewport', () => {
    const desktop = statusTooltipSpace({ left: 240, right: 680, bottom: 48 }, { left: 0, right: 1000, top: 0, bottom: 800 }, { left: 500, right: 512, top: 18, bottom: 30 })
    assert.equal(desktop.width, 424)
    assert.equal(statusTooltipLeft({ left: 500, right: 512 }, desktop, 384), 288)
    const zoomed = statusTooltipSpace({ left: 0, right: 360, bottom: 48 }, { left: 70, right: 300, top: 0, bottom: 300 }, { left: 250, right: 262, top: 18, bottom: 30 })
    assert.equal(zoomed.width, 214)
    assert.equal(zoomed.height, 238)
    assert.equal(statusTooltipLeft({ left: 250, right: 262 }, zoomed, 214), 78)
})

test('status tooltip rebinds positioning when a centered header remounts the actions slot', () => {
    const source = read('src/components/chat/ChatHeader.vue')
    assert.match(source, /watch\(\[statusTipVisible, statusTipAnchor, statusTipEl\], \(\[visible\]\) => \{\s*stopStatusTipPositioning\(\)/)
    assert.match(source, /statusTipObserver\?\.disconnect\(\)/)
    assert.match(source, /onBeforeUnmount\(stopStatusTipPositioning\)/)
    assert.match(source, /\{ flush: 'post' \}/)
})

test('status tooltip clamps below the visible top and hides when its indicator is offscreen', () => {
    const header = { left: 0, right: 360, bottom: 48 }
    const viewport = { left: 70, right: 300, top: 24, bottom: 300 }
    const partlyVisible = { left: 250, right: 262, top: 18, bottom: 30 }
    const space = statusTooltipSpace(header, viewport, partlyVisible)
    assert.equal(space.top, 54)
    assert.equal(space.height, 238)
    const higherHeader = { ...header, bottom: 26 }
    const clamped = statusTooltipSpace(higherHeader, { ...viewport, top: 29 }, partlyVisible)
    assert.equal(clamped.top, 37)
    assert.equal(clamped.height, 255)
    assert.equal(statusTooltipSpace(header, { ...viewport, top: 31 }, partlyVisible).height, 0)
    assert.equal(statusTooltipSpace(header, viewport, { ...partlyVisible, left: 20, right: 32 }).height, 0)
})
