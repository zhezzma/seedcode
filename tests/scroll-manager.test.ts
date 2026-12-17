import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import {
    collectIntersectingCandidatesByBinarySearch,
    getScrollStateAfterNonUserChange,
    hasViewportCoveringCandidate,
    selectScrollSaveTarget,
    shouldContinueScrollTopStabilization,
    shouldSuppressAutoBottomSync,
    type ScrollAnchorCandidate,
    type ScrollMetrics,
} from '../src/composables/useScrollManager.ts'

const decide = (metrics: ScrollMetrics, userScrolledUp: boolean) => {
    return getScrollStateAfterNonUserChange(metrics, userScrolledUp)
}

test('keeps the scroll-to-bottom button hidden when content no longer overflows after reset', () => {
    const decision = decide({
        scrollTop: 0,
        scrollHeight: 320,
        clientHeight: 320,
    }, true)

    assert.deepEqual(decision, {
        nextUserScrolledUp: false,
        shouldScrollToBottom: false,
    })
})

test('keeps bottom anchoring during viewport-only changes when the user did not manually scroll up', () => {
    const decision = decide({
        scrollTop: 1200,
        scrollHeight: 2200,
        clientHeight: 800,
    }, false)

    assert.deepEqual(decision, {
        nextUserScrolledUp: false,
        shouldScrollToBottom: true,
    })
})

test('does not force-scroll during viewport changes after the user manually scrolled up', () => {
    const decision = decide({
        scrollTop: 1200,
        scrollHeight: 2200,
        clientHeight: 800,
    }, true)

    assert.deepEqual(decision, {
        nextUserScrolledUp: true,
        shouldScrollToBottom: false,
    })
})

test('falls back to absolute scrollTop when only a giant intersecting candidate is available', () => {
    const target = selectScrollSaveTarget({
        scrollTop: 6000,
        viewportHeight: 474,
        rowCandidates: [],
        fallbackCandidates: [
            { key: 'huge-spacer', top: -1776, bottom: 6368.96875, height: 8144.96875 },
        ],
    })

    assert.deepEqual(target, {
        scrollTop: 6000,
        type: 'scrollTop',
    })
})

test('uses a nearby fallback anchor when it is reasonably bounded', () => {
    const target = selectScrollSaveTarget({
        scrollTop: 6000,
        viewportHeight: 474,
        rowCandidates: [],
        fallbackCandidates: [
            { key: 'nearby-row-like', top: -120, bottom: 220, height: 300 },
        ],
    })

    assert.deepEqual(target, {
        type: 'anchor',
        entryId: 'nearby-row-like',
        offset: -120,
    })
})

test('falls back to absolute scrollTop when only a giant row candidate is available', () => {
    const target = selectScrollSaveTarget({
        scrollTop: 6000,
        viewportHeight: 474,
        rowCandidates: [
            { key: 'huge-row', top: -1504, bottom: 2346.25, height: 3850.25 },
        ],
        fallbackCandidates: [],
    })

    assert.deepEqual(target, {
        scrollTop: 6000,
        type: 'scrollTop',
    })
})

test('continues scrollTop stabilization when layout jumps far away from target after restore', () => {
    assert.equal(
        shouldContinueScrollTopStabilization({
            expectedScrollTop: 6000,
            actualScrollTop: 55156,
            attempts: 0,
        }),
        true,
    )
})

test('stops scrollTop stabilization when already close enough to target', () => {
    assert.equal(
        shouldContinueScrollTopStabilization({
            expectedScrollTop: 6000,
            actualScrollTop: 6012,
            attempts: 0,
        }),
        false,
    )
})

test('suppresses auto bottom sync while a saved-position restore is in progress', () => {
    assert.equal(
        shouldSuppressAutoBottomSync({
            isRestoringSavedPosition: true,
            hasSavedPosition: true,
        }),
        true,
    )
})

test('does not suppress auto bottom sync when no saved-position restore is active', () => {
    assert.equal(
        shouldSuppressAutoBottomSync({
            isRestoringSavedPosition: false,
            hasSavedPosition: true,
        }),
        false,
    )
})

test('scrollToBottom guards in-flight nextTick with autoScrollSeq and schedules post-rAF messages sync', () => {
    const src = readFileSync(resolve('src/composables/useScrollManager.ts'), 'utf8')
    assert.match(src, /let autoScrollSeq = 0/)
    assert.match(src, /const seq = \+\+autoScrollSeq/)
    assert.match(src, /if \(unmounted \|\| seq !== autoScrollSeq \|\| !isAutoScrolling\.value\) return/)
    assert.match(src, /releaseAutoScrollByUserIntent[\s\S]{0,200}\+\+autoScrollSeq/)
    assert.match(src, /clearAllTimers[\s\S]{0,120}\+\+autoScrollSeq/)
    assert.match(src, /restoreScrollPosition[\s\S]{0,260}\+\+autoScrollSeq/)
    assert.match(src, /if \(autoScrollReleaseRafId !== null\) \{\s*if \(typeof cancelAnimationFrame === 'function'\) \{\s*cancelAnimationFrame\(autoScrollReleaseRafId\)\s*\}\s*autoScrollReleaseRafId = null/)
    assert.match(src, /let messagesSyncRafId: number \| null = null/)
    assert.match(src, /clearAllTimers[\s\S]{0,200}clearMessagesSyncRaf\(\)/)
    assert.match(src, /watch\(messages,[\s\S]*?messagesSyncRafId = requestAnimationFrame\([\s\S]*?!isAutoScrolling\.value && !userScrolledUp\.value[\s\S]*?syncScrollStateAfterNonUserChange\(\)/)
})

test('hasViewportCoveringCandidate short-circuits full DOM scan when a tall row covers the viewport', () => {
    assert.equal(
        hasViewportCoveringCandidate(
            [{ key: 'tall', top: -1500, bottom: 2300, height: 3800 }],
            474,
        ),
        true,
    )
    assert.equal(
        hasViewportCoveringCandidate(
            [{ key: 'partial', top: -200, bottom: 200, height: 400 }],
            474,
        ),
        false,
    )
    assert.equal(hasViewportCoveringCandidate([], 474), false)
})

test('collectIntersectingCandidatesByBinarySearch finds only visible nodes in O(log N + K) measurements', () => {
    // 2000 个垂直堆叠的节点（每行 100px），视口在 [100_050, 100_550]（viewportHeight = 500）
    const total = 2000
    const rowHeight = 100
    const scrollOffset = 100_050
    const viewportHeight = 500
    const nodes: ScrollAnchorCandidate[] = Array.from({ length: total }, (_, i) => {
        const top = i * rowHeight - scrollOffset
        return { key: `row-${i}`, top, bottom: top + rowHeight, height: rowHeight }
    })

    let measureCount = 0
    const visible = collectIntersectingCandidatesByBinarySearch(nodes, viewportHeight, (node) => {
        measureCount += 1
        return node
    })

    // 应精准命中 row-1000..row-1005 共 6 条相交节点
    assert.deepEqual(
        visible.map(v => v.key),
        ['row-1000', 'row-1001', 'row-1002', 'row-1003', 'row-1004', 'row-1005'],
    )
    // 二分(<=12) + 顺序扫相交节点(<=7) + 终止检查(1) << 2000
    assert.ok(measureCount < 30, `expected O(log N + K) measurements (< 30), got ${measureCount}`)
})
