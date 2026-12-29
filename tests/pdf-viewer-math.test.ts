import test from 'node:test'
import assert from 'node:assert/strict'
import {
    PAGE_GAP, PAGE_PADDING, MIN_SCALE, MAX_SCALE,
    defaultScale, fitWidthScale, pageAtOffset, pageOrigin, anchorAt, scrollForAnchor, wheelZoomFactor,
    scrollAnchorAt, scrollTopForAnchor, pageTop,
    type PageSize,
} from '../src/components/workspace/pdf-viewer-math.ts'

const A4: PageSize = { width: 595.28, height: 841.89 }

test('默认缩放：页宽适配且不超过 100%；「适应宽度」允许超过 100%；两端夹在缩放范围内', () => {
    const phone = defaultScale(A4.width, 390)
    assert.ok(Math.abs(phone - (390 - 2 * PAGE_PADDING) / A4.width) < 1e-9, '手机宽度下按页宽适配')
    assert.equal(defaultScale(A4.width, 1440), 1, '宽面板下不超过 100%')
    assert.equal(fitWidthScale(A4.width, 1440), Math.min(MAX_SCALE, (1440 - 2 * PAGE_PADDING) / A4.width), '适应宽度可超过 100%')
    assert.equal(fitWidthScale(A4.width, 100), MIN_SCALE, '极窄视口不小于下限')
    assert.equal(fitWidthScale(1, 4000), MAX_SCALE, '极宽视口不大于上限')
    assert.equal(defaultScale(0, 800), 1, '页面宽度非法时退回 100% 而不是 NaN')
    assert.equal(defaultScale(Number.NaN, 800), 1)
    assert.equal(defaultScale(A4.width, 20), 1, '容器窄于留白（隐藏 / 未布局）时退回 100%')
    assert.equal(defaultScale(A4.width, 0), 1)
})

test('连续滚动布局：页面纵向偏移 = 留白 + 各页缩放后高度 + 页间距；页间空隙归属上一页', () => {
    const sizes: PageSize[] = [{ width: 100, height: 200 }, { width: 100, height: 300 }, { width: 100, height: 200 }]
    assert.equal(pageOrigin(sizes, 1, 1, 800).top, PAGE_PADDING)
    assert.equal(pageOrigin(sizes, 2, 1, 800).top, PAGE_PADDING + 200 + PAGE_GAP)
    assert.equal(pageOrigin(sizes, 3, 1, 800).top, PAGE_PADDING + 200 + PAGE_GAP + 300 + PAGE_GAP)
    assert.equal(pageOrigin(sizes, 3, 2, 800).top, PAGE_PADDING + 400 + PAGE_GAP + 600 + PAGE_GAP, '高度随缩放，页间距不变')

    assert.equal(pageAtOffset([], 500, 1), 0, '无页返回 0')
    assert.equal(pageAtOffset(sizes, 0, 1), 1)
    assert.equal(pageAtOffset(sizes, PAGE_PADDING + 199.9, 1), 1)
    assert.equal(pageAtOffset(sizes, PAGE_PADDING + 200, 1), 1, '页间空隙算上一页')
    assert.equal(pageAtOffset(sizes, PAGE_PADDING + 200 + PAGE_GAP, 1), 2)
    assert.equal(pageAtOffset(sizes, 100000, 1), 3, '越过末尾算最后一页')
    assert.equal(pageAtOffset(sizes, PAGE_PADDING + 400 + PAGE_GAP, 2), 2, '缩放后按比例定位')
})

test('水平定位：页比内容区窄时居中，更宽时贴左留白并撑开内容区', () => {
    const sizes: PageSize[] = [{ width: 100, height: 200 }]
    assert.equal(pageOrigin(sizes, 1, 1, 400).left, PAGE_PADDING + (400 - 2 * PAGE_PADDING - 100) / 2, '窄页居中')
    assert.equal(pageOrigin(sizes, 1, 5, 400).left, PAGE_PADDING, '页宽超过视口时贴左')
    // 混排：以最宽的页撑开内容区，窄页在更宽的内容区里居中
    const mixed: PageSize[] = [{ width: 100, height: 200 }, { width: 300, height: 200 }]
    assert.equal(pageOrigin(mixed, 1, 1, 200).left, PAGE_PADDING + (300 - 100) / 2)
    assert.equal(pageOrigin(mixed, 2, 1, 200).left, PAGE_PADDING)
})

test('缩放锚点：锚点下的内容点缩放前后都落在容器内同一位置', () => {
    const sizes: PageSize[] = [{ width: 100, height: 200 }, { width: 100, height: 300 }, { width: 100, height: 200 }]
    const viewportWidth = 800
    for (const [scrollLeft, scrollTop, anchorX, anchorY] of [[0, 0, 400, 300], [120, 517, 0, 0], [40, 733, 212.5, 611]]) {
        const before = { scrollLeft, scrollTop, anchorX, anchorY }
        // 同比例：原样返回当前滚动位置（身份变换）
        const identity = anchorAt(sizes, 1, viewportWidth, scrollLeft, scrollTop, anchorX, anchorY)
        assert.deepEqual(scrollForAnchor(sizes, identity, 1, 1, viewportWidth, anchorX, anchorY), { left: scrollLeft, top: scrollTop })
        // 放大 / 缩小：换算到新比例后，再用同一公式反推，应回到同一内容锚点
        for (const next of [0.5, 2, 1.25]) {
            const anchor = anchorAt(sizes, 1, viewportWidth, scrollLeft, scrollTop, anchorX, anchorY)
            const offset = scrollForAnchor(sizes, anchor, 1, next, viewportWidth, anchorX, anchorY)
            const origin = pageOrigin(sizes, anchor.page, next, viewportWidth)
            const unclamped = {
                left: origin.left + anchor.offsetX * next - anchorX,
                top: origin.top + anchor.offsetY * next - anchorY,
            }
            // 内容缩到比视口小、目标位置落在内容起点之前时无法保持锚点（滚动位置不能为负），应钳到 0
            if (unclamped.top >= 0 && unclamped.left >= 0) {
                // 锚点仍落在同一页的同一相对位置：页内偏移随缩放等比变化
                const restored = anchorAt(sizes, next, viewportWidth, offset.left, offset.top, anchorX, anchorY)
                assert.equal(restored.page, anchor.page, `scale ${next}`)
                assert.ok(Math.abs(restored.offsetX - anchor.offsetX * next) < 1e-9, `scale ${next}: offsetX ${restored.offsetX}`)
                assert.ok(Math.abs(restored.offsetY - anchor.offsetY * next) < 1e-9, `scale ${next}: offsetY ${restored.offsetY}`)
            } else {
                assert.equal(unclamped.top < 0 ? offset.top : offset.left, 0, `scale ${next} clamps to the content start`)
            }
        }
    }
    // 越过页间空隙的锚点：页内偏移按比例缩放，页本身按新布局定位
    const across = { scrollLeft: 0, scrollTop: PAGE_PADDING + 200 + 6, anchorX: 0, anchorY: 0 }
    const anchor = anchorAt(sizes, 1, viewportWidth, across.scrollLeft, across.scrollTop, across.anchorX, across.anchorY) // 第 1 页底边下方 6px（空隙内）
    assert.equal(anchor.page, 1)
    const offset = scrollForAnchor(sizes, anchor, 1, 2, viewportWidth, 0, 0)
    assert.equal(offset.top, pageOrigin(sizes, 1, 2, viewportWidth).top + (200 + 6) * 2, '空隙内的点也随页内偏移一起缩放')
    assert.equal(scrollForAnchor(sizes, { page: 1, offsetX: -500, offsetY: -500 }, 1, 2, viewportWidth, 0, 0).top, 0, '滚动偏移不为负')
})

test('滚动锚点补偿：页尺寸回填后，视口中点所在的内容点保持原位（跳页后视口与页码不错位）', () => {
    // 占位布局：全部沿用首页尺寸（高 200）；视口高 300，中点落在第 3 页顶边下 40px 处
    const placeholder: PageSize[] = Array.from({ length: 5 }, () => ({ width: 100, height: 200 }))
    const viewportHeight = 300
    const scrollTop = pageTop(placeholder, 3, 1) + 40 - viewportHeight / 2
    assert.ok(scrollTop > 0)
    const anchor = scrollAnchorAt(placeholder, scrollTop, viewportHeight, 1)
    assert.equal(anchor.page, 3)
    assert.equal(anchor.offsetY, 40)
    // 尺寸未变：补偿是恒等变换
    assert.equal(scrollTopForAnchor(placeholder, anchor, viewportHeight, 1), scrollTop)

    // 回填第 2 页真实高度 600（+400）：其后所有页下移 400，scrollTop 必须同步 +400，否则视口里变成第 2 页
    const backfilled: PageSize[] = placeholder.map((size, index) => index === 1 ? { width: 100, height: 600 } : size)
    const compensated = scrollTopForAnchor(backfilled, anchor, viewportHeight, 1)
    assert.equal(compensated, scrollTop + 400, '上方页变高多少就补多少')
    assert.equal(pageAtOffset(backfilled, compensated + viewportHeight / 2, 1), 3, '补偿后视口中点仍是原来的页')

    // 回填锚点所在页自身：顶边不动，无需补偿；回填下方页：无影响（都从占位布局出发，排除其它页的干扰）
    assert.equal(scrollTopForAnchor(placeholder.map((s, i) => i === 2 ? { width: 100, height: 1000 } : s), anchor, viewportHeight, 1), scrollTop)
    assert.equal(scrollTopForAnchor(placeholder.map((s, i) => i === 4 ? { width: 100, height: 1000 } : s), anchor, viewportHeight, 1), scrollTop)

    // 缩放也参与：同一布局在 scale=2 下按比例换算
    const scaledAnchor = scrollAnchorAt(backfilled, scrollTop * 2, viewportHeight, 2)
    assert.equal(scrollTopForAnchor(backfilled, scaledAnchor, viewportHeight, 2), scrollTop * 2)

    // 顶部（scrollTop=0）：锚在第 1 页，回填下方页不产生滚动；内容起点之前钳到 0
    const topAnchor = scrollAnchorAt(placeholder, 0, 200, 1)
    assert.equal(topAnchor.page, 1)
    assert.equal(scrollTopForAnchor(backfilled, topAnchor, 200, 1), 0)
    assert.equal(scrollTopForAnchor(placeholder, { page: 3, offsetY: -10000 }, viewportHeight, 1), 0, '滚动位置不为负')
    // 无页：退化为不滚动
    assert.deepEqual(scrollAnchorAt([], 100, 500, 1), { page: 1, offsetY: 100 + 250 - PAGE_PADDING })
})

test('滚轮缩放系数：一格（deltaY=100）放大约 1.25 倍，放大与缩小互逆，行 / 页模式先归一到像素', () => {
    const up = wheelZoomFactor(-100, 0)
    assert.ok(Math.abs(up - 1.25) < 1e-9, `一格放大 = ${up}`)
    const down = wheelZoomFactor(100, 0)
    assert.ok(Math.abs(up * down - 1) < 1e-12, '互逆')
    assert.equal(wheelZoomFactor(-3, 1), wheelZoomFactor(-48, 0), 'deltaMode=1（行）按 16px 归一')
    assert.equal(wheelZoomFactor(1, 2), wheelZoomFactor(100, 0), 'deltaMode=2（页）按 100px 归一')
    assert.equal(wheelZoomFactor(0, 0), 1)
})
