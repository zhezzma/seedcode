<script lang="ts">
/**
 * 模块级别的高度缓存，按 item key 存储测量高度。
 * 在组件卸载/重新挂载时保持数据（如首页 v-if 切换导致组件销毁并重建）。
 * 必须放在 <script>（非 setup）中，才是真正的模块级别代码。
 * 上界 5000 条（超出按写入序驱逐最早条目），防止长期跨会话积累无限增长。
 */
const MAX_GLOBAL_HEIGHTS = 5000
const WIDTH_CHANGE_THRESHOLD = 16
const globalHeights: Record<string, number> = {}
const globalHeightOrder = new Set<string>()
let globalHeightWidth = 0

const clearGlobalHeights = (): void => {
    for (const key of globalHeightOrder) {
        delete globalHeights[key]
    }
    globalHeightOrder.clear()
}
</script>

<script setup lang="ts">
import {
    ref,
    computed,
    watch,
    onMounted,
    onBeforeUnmount,
    nextTick,
} from 'vue'
import type { DisplayMessage, EditMessageSubmission } from '../../types/chat'
import type { BranchInfo } from './MessageBubble.vue'
import { computeBranchTailFlags } from '../../utils/chatBranchTail'
import { computeDisplayTailIndex } from '../../utils/chatDisplayTail'
import { shouldKeepCachedRowHeight } from '../../utils/imageDimensions'
import MessageBubble from './MessageBubble.vue'

// ──────────────────────────────────────────────────────────────────────────
// 属性 / 事件
// ──────────────────────────────────────────────────────────────────────────
const props = defineProps<{
    messages: DisplayMessage[]
    readEntryId?: string
    /** 已落盘消息投影（可选）：branchInfoMap 优先依赖它，避免流式每 chunk 全量重算分支信息 */
    settledMessages?: DisplayMessage[]
    isBusy: boolean
    scrollContainer: HTMLElement | null
    getBranchInfo: (msg: DisplayMessage) => BranchInfo | null
    /** 跳转定位闪光：与此 entryId 匹配的气泡短暂高亮（HomeView 定时清除） */
    flashEntryId?: string | null
}>()

const emit = defineEmits<{
    (event:"reply-visible",entryId:string):void
    (e: 'copy', msg: DisplayMessage): void
    (e: 'read-aloud', msg: DisplayMessage): void
    (e: 'retry', msg: DisplayMessage): void
    (e: 'fork', msg: DisplayMessage): void
    (e: 'edit', msg: DisplayMessage, submission: EditMessageSubmission, complete: (accepted: boolean) => void): void
    (e: 'navigate-branch', msg: DisplayMessage, dir: 'prev' | 'next'): void
    /** 引用回复点击（MessageBubble 冒泡）：交给宿主定位当前分支内的原卡 */
    (e: 'locate-entry', entryId: string): void
}>()

// 稳定事件转发函数，避免 v-for 模板每次渲染为每行生成新箭头闭包导致 MessageBubble 无效重渲
const handleCopy = (msg: DisplayMessage) => emit('copy', msg)
const handleReadAloud = (msg: DisplayMessage) => emit('read-aloud', msg)
const handleRetry = (msg: DisplayMessage) => emit('retry', msg)
const handleFork = (msg: DisplayMessage) => emit('fork', msg)
const handleEdit = (msg: DisplayMessage, submission: EditMessageSubmission, complete: (accepted: boolean) => void) => emit('edit', msg, submission, complete)
const handleNavigateBranch = (msg: DisplayMessage, dir: 'prev' | 'next') => emit('navigate-branch', msg, dir)
const handleLocateEntry = (entryId: string) => emit('locate-entry', entryId)

/** 气泡自身条目：首条 / 合并组尾 / 合并成员。若也命中可渲染的扩展块，
 *  MessageBubble 负责只闪该块；这里保留气泡归属供定位使用。 */
const ownsBubbleEntry = (msg: DisplayMessage, entryId: string): boolean =>
    msg.entryId === entryId
    || msg.lastEntryId === entryId
    || msg.mergedEntryIds?.includes(entryId) === true

/** 气泡是否拥有该条目：气泡自身条目 / 并入的扩展卡（ext-block 自带真实 entryId）。
 *  定位据此把条目 id 解析到所在行 */
const ownsEntry = (msg: DisplayMessage, entryId: string): boolean =>
    ownsBubbleEntry(msg, entryId)
    || msg.blocks.some(block => block.type === 'ext-block' && block.extEntryId === entryId)

const isFlashTarget = (msg: DisplayMessage): boolean => {
    const entryId = props.flashEntryId
    return !!entryId && ownsBubbleEntry(msg, entryId)
}

/** 行内条目锚点（MessageBubble 给扩展卡标的 data-entry-id）：按 dataset 比较，不拼选择器免转义 */
const findEntryAnchor = (row: HTMLElement, entryId: string): HTMLElement | null => {
    for (const el of Array.from(row.querySelectorAll<HTMLElement>('[data-entry-id]'))) {
        if (el.dataset.entryId === entryId) return el
    }
    return null
}

// ──────────────────────────────────────────────────────────────────────────
// 常量
// ──────────────────────────────────────────────────────────────────────────
// 视口上下额外渲染的像素范围（缓冲区）
const OVERSCAN_PX = 1200
// 容器尚未绑定时预挂载末尾行数（避免数百条历史消息一次性全量挂载）
const INITIAL_FALLBACK_COUNT = 20
// 行底部内边距（替代 CSS gap，使 ResizeObserver 能测量完整高度）
const ROW_GAP = 16 // px，等同于 space-y-4 / gap-4
// 未测量消息的预估高度
const ESTIMATED_HEIGHT = 120 + ROW_GAP

// ──────────────────────────────────────────────────────────────────────────
// 状态
// ──────────────────────────────────────────────────────────────────────────
/** 当前已挂载的 item key 集合（在缓冲区窗口内的行） */
const visibleKeys = ref<Set<string>>(new Set())

/** 视口中心线命中的 item key（滚动跟随高亮用，见 activeEntryId） */
const activeKey = ref<string | null>(null)

/** 监听每个已挂载行的 ResizeObserver */
let ro: ResizeObserver | null = null
/** 监听滚动容器宽度变化的 ResizeObserver（宽度显著变化时清空过期行高缓存并重测） */
let containerRo: ResizeObserver | null = null

// 无 entryId 的易失 idx-N 行高仅存组件实例局部 Map，避免污染跨会话的模块级 globalHeights
const localHeights = new Map<string, number>()

// key → DOM 元素的映射
const rowEls = new Map<string, HTMLElement>()
// key → 模板 :ref 回调缓存，避免每次重渲生成新函数导致全行 ResizeObserver unobserve+observe 风暴
const rowRefCallbacks = new Map<string, (el: Element | null) => void>()

// ──────────────────────────────────────────────────────────────────────────
// 辅助方法
// ──────────────────────────────────────────────────────────────────────────
// Pending rows can change order; retain their actual queue identity so a reused
// MarkdownRenderer cannot briefly show one message text with another action ID.
const itemKey = (msg: DisplayMessage, index: number) =>
    msg.entryId ?? (msg.pending ? `idx-pending-${msg.id}` : `idx-${index}`)

const isVolatileKey = (key: string): boolean => key.startsWith('idx-')

const areSetsEqual = (a: Set<string>, b: Set<string>): boolean => {
    if (a.size !== b.size) return false
    for (const key of a) {
        if (!b.has(key)) return false
    }
    return true
}

const getRawCachedHeight = (key: string): number | undefined =>
    isVolatileKey(key) ? localHeights.get(key) : globalHeights[key]

const getHeight = (key: string): number =>
    getRawCachedHeight(key) ?? ESTIMATED_HEIGHT

const setHeight = (key: string, height: number): void => {
    if (isVolatileKey(key)) {
        localHeights.set(key, height)
        return
    }
    globalHeights[key] = height
    globalHeightOrder.delete(key)
    globalHeightOrder.add(key)
    while (globalHeightOrder.size > MAX_GLOBAL_HEIGHTS) {
        const oldestKey = globalHeightOrder.keys().next().value
        if (oldestKey === undefined) break
        globalHeightOrder.delete(oldestKey)
        delete globalHeights[oldestKey]
    }
}

const deleteHeight = (key: string): void => {
    if (isVolatileKey(key)) {
        localHeights.delete(key)
        return
    }
    delete globalHeights[key]
    globalHeightOrder.delete(key)
}

const estimateTopForKey = (targetKey: string): number => {
    let top = 0
    for (const item of enrichedItems.value) {
        if (item.key === targetKey) return top
        top += getHeight(item.key)
    }
    return -1
}

// ──────────────────────────────────────────────────────────────────────────
// 增强后的消息列表
// ──────────────────────────────────────────────────────────────────────────
interface EnrichedItem {
    msg: DisplayMessage
    key: string
    index: number
    isLast: boolean
    isBranchTail: boolean
}

interface TopologySnapshot {
    key: string
    role: DisplayMessage['role']
    pending: boolean
}

let prevEnrichedItems: EnrichedItem[] = []
let prevTopology: TopologySnapshot[] = []

const enrichedItems = computed<EnrichedItem[]>(() => {
    const messages = props.messages
    // 流式末尾追加 token 时 messages 长度与各条 key/role/pending 拓扑未变：
    // 单遍遍历同时校验拓扑并惰性克隆变更项，跳过 O(N) computeBranchTailFlags / computeDisplayTailIndex
    if (messages.length === prevEnrichedItems.length && messages.length > 0) {
        let topologyUnchanged = true
        let next: EnrichedItem[] | null = null
        for (let i = 0; i < messages.length; i++) {
            const msg = messages[i]
            const snap = prevTopology[i]
            const prev = prevEnrichedItems[i]
            if (
                itemKey(msg, i) !== snap.key ||
                msg.role !== snap.role ||
                Boolean(msg.pending) !== snap.pending
            ) {
                topologyUnchanged = false
                break
            }
            if (msg !== prev.msg) {
                if (next === null) next = prevEnrichedItems.slice()
                next[i] = {
                    msg,
                    key: prev.key,
                    index: i,
                    isLast: prev.isLast,
                    isBranchTail: prev.isBranchTail,
                }
            }
        }
        if (topologyUnchanged) {
            if (next === null) return prevEnrichedItems
            prevEnrichedItems = next
            return next
        }
    }

    // 分支尾锚判定抽到 utils/chatBranchTail.ts 的纯函数：公式虽一行，但正确性是
    // 拓扑相关的（死胡同末项 / 续写分支 / 正常回合 / 排队尾 / 瞬态行各有期望值），
    // 独立导出后可逐拓扑表驱动断言，而不是在 SFC 里只能做源码字符串钉子。
    const branchTailFlags = computeBranchTailFlags(props.messages)
    // 尾锚跳过排队态气泡（见 chatDisplayTail 头注：常驻渲染键与 loading 指示器要落在
    // 真正的对话尾部，而不是尚未进对话流的排队气泡上）
    const tailIndex = computeDisplayTailIndex(props.messages)
    const nextTopology: TopologySnapshot[] = new Array(messages.length)
    const next = messages.map((msg, i) => {
        const key = itemKey(msg, i)
        nextTopology[i] = {
            key,
            role: msg.role,
            pending: Boolean(msg.pending),
        }
        return {
            msg,
            key,
            index: i,
            isLast: i === tailIndex,
            isBranchTail: branchTailFlags[i],
        }
    })
    prevTopology = nextTopology
    prevEnrichedItems = next
    return next
})

// 按 entryId 缓存 branchInfo：优先依赖 settledMessages（流式 token 期间引用不变 → 零重算），
// 未传 settledMessages 时回退 props.messages；内容与索引不变时复用对象引用
let prevBranchInfoMap = new Map<string, BranchInfo | null>()
const branchInfoMap = computed(() => {
    const source = props.settledMessages ?? props.messages
    const map = new Map<string, BranchInfo | null>()
    for (const msg of source) {
        const entryId = msg.entryId
        if (!entryId || map.has(entryId)) continue
        const next = props.getBranchInfo(msg)
        const prev = prevBranchInfoMap.get(entryId)
        if (
            next && prev &&
            next.currentIndex === prev.currentIndex &&
            next.siblings.length === prev.siblings.length &&
            next.siblings.every((id, idx) => id === prev.siblings[idx])
        ) {
            map.set(entryId, prev)
        } else {
            map.set(entryId, next)
        }
    }
    prevBranchInfoMap = map
    return map
})

// ──────────────────────────────────────────────────────────────────────────
// 可见范围计算
// ──────────────────────────────────────────────────────────────────────────
const updateVisibleRange = () => {
    const container = props.scrollContainer

    if (!container) {
        // 容器尚未挂载 — 仅预挂载末尾少量行，避免一次性全量挂载数百条历史消息；
        // 待 scrollContainer 绑定后 watch 会立即按视口重算可见窗口
        const items = enrichedItems.value
        const start = Math.max(0, items.length - INITIAL_FALLBACK_COUNT)
        const initial = new Set<string>()
        for (let i = start; i < items.length; i++) {
            initial.add(items[i].key)
        }
        if (!areSetsEqual(visibleKeys.value, initial)) {
            visibleKeys.value = initial
        }
        return
    }

    const scrollTop = container.scrollTop
    const clientHeight = container.clientHeight
    const winTop = scrollTop - OVERSCAN_PX
    const winBottom = scrollTop + clientHeight + OVERSCAN_PX

    const next = new Set<string>()
    let accum = 0

    // 视口中心线的绝对 Y 坐标：落在哪条消息上，rail 的加粗短横就指向哪条
    const centerLine = scrollTop + clientHeight / 2
    let centerKey: string | null = null
    let closestDistance = Infinity

    for (const item of enrichedItems.value) {
        const h = getHeight(item.key)
        const top = accum
        const bottom = accum + h

        if (bottom > winTop && top < winBottom) {
            next.add(item.key)
        }

        // 视口中心命中的消息（尚未命中时取最近的一条，避免消息间隙/空档时丢失指示）
        const distance = centerLine >= top && centerLine < bottom
            ? 0
            : Math.min(Math.abs(centerLine - top), Math.abs(centerLine - bottom))
        if (distance < closestDistance) {
            closestDistance = distance
            centerKey = item.key
        }

        // 始终保持最后一条消息渲染（流式输出 / 加载指示器）
        if (item.isLast) next.add(item.key)

        accum += h
    }

    // 播放中的媒体行不卸载（虚拟滚动音频中断修复）：visibleKeys 决定行是真实
    // DOM 还是 spacer——屏幕外的行整体卸载，行内 <audio>/<video> 随之销毁，
    // 正在播的音乐敷然而止。对即将离屏的行检测播放中的媒体，命中则保持挂载：
    // 行的垂直位置由前置 spacer/行高度累积决定（只是离屏，不影响布局），滚动
    // 回来时是同一个元素，进度/播放态原样保留；媒体暂停/结束后，下一次滚动
    // 更新自然回收（spacer 顶替，高度已缓存）。
    for (const key of visibleKeys.value) {
        if (next.has(key)) continue
        const rowEl = rowEls.get(key)
        if (!rowEl) continue
        const playing = Array.from(rowEl.querySelectorAll('audio, video')).some(
            el => el instanceof HTMLMediaElement && !el.paused,
        )
        if (playing) next.add(key)
    }

    // 扩展视图（含 Shadow DOM）播放中的媒体行保活
    for (const key of visibleKeys.value) {
        if (next.has(key)) continue
        if (rowEls.get(key)?.querySelector('[data-ext-media-playing]')) next.add(key)
    }

    // 编辑中的行不卸载（虚拟滚动编辑态丢失修复）：isEditing/editText 是
    // MessageBubble 组件本地状态，行离屏换 spacer 即整体销毁——滚回来重挂载
    // 变回原样，半成品编辑文本无声丢失。对位上方媒体保活：DOM 标记检测，
    // data-editing 随编辑框 v-if 卸载而消失，提交/取消后下一次滚动更新自然
    // 回收该行（spacer 顶替，高度已缓存）。
    for (const key of visibleKeys.value) {
        if (next.has(key)) continue
        if (rowEls.get(key)?.querySelector('[data-editing]')) next.add(key)
    }

    if (!areSetsEqual(visibleKeys.value, next)) {
        visibleKeys.value = next
    }
    if (activeKey.value !== centerKey) {
        activeKey.value = centerKey
    }
}

// ──────────────────────────────────────────────────────────────────────────
// ResizeObserver — 测量真实行高度
// ──────────────────────────────────────────────────────────────────────────
const setupRO = () => {
    ro = new ResizeObserver(entries => {
        let changed = false
        for (const entry of entries) {
            const key = (entry.target as any).__vl_key as string | undefined
            if (!key) continue

            // 使用 borderBoxSize（含内边距），使测量值等于行在布局中占据的完整垂直空间
            const newH =
                entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height

            const cachedH = getRawCachedHeight(key)
            if (newH > 0 && cachedH !== newH) {
                // 行内图片未加载完时禁止把缓存高度改小：此刻真实高度是「加载中」
                // 的临时值，写回会让该行卸载后的 spacer 塌缩，scrollHeight 骤降
                // 触发浏览器钳制（用户视口被甩向底部）
                const rowEl = entry.target as HTMLElement
                let hasIncompleteImages = false
                if (cachedH !== undefined && newH < cachedH - 50) {
                    const imgs = rowEl.getElementsByTagName('img')
                    for (let i = 0; i < imgs.length; i++) {
                        if (!imgs[i].complete) {
                            hasIncompleteImages = true
                            break
                        }
                    }
                }
                if (shouldKeepCachedRowHeight(cachedH, newH, hasIncompleteImages)) {
                    // 拦截期间可能发生真实收缩（折叠思考块/工具卡）：图片全部
                    // 加载完成后强制重测一次，防止缓存冻结在偏大值（spacer 持续
                    // 偏高、下方行偏移漂移）
                    scheduleRowRemeasure(rowEl)
                } else {
                    setHeight(key, newH)
                    changed = true
                }
            }
        }
        if (changed) handleScrollUpdate()
    })
}

/**
 * RO 守卫拦截更新后：行内图片全部加载完成（含 error——error 也算 complete）
 * 时通过 unobserve+observe 触发 RO 初始回调，走正常路径补录真实高度。
 * __vl_remeasure 标记防止重复挂监听。
 */
const scheduleRowRemeasure = (rowEl: HTMLElement) => {
    if ((rowEl as any).__vl_remeasure) return
    ;(rowEl as any).__vl_remeasure = true
    const settle = () => {
        if (!rowEl.isConnected || !ro) {
            ;(rowEl as any).__vl_remeasure = false
            return
        }
        if (Array.from(rowEl.querySelectorAll('img')).some(img => !(img as HTMLImageElement).complete)) return
        ;(rowEl as any).__vl_remeasure = false
        ro.unobserve(rowEl)
        ro.observe(rowEl)
    }
    rowEl.querySelectorAll('img').forEach(node => {
        const img = node as HTMLImageElement
        if (!img.complete) {
            img.addEventListener('load', settle, { once: true })
            img.addEventListener('error', settle, { once: true })
        }
    })
    settle()
}

const observeEl = (el: HTMLElement, key: string) => {
    ; (el as any).__vl_key = key
    ro?.observe(el)
}

const unobserveEl = (el: HTMLElement) => {
    ro?.unobserve(el)
}

// ──────────────────────────────────────────────────────────────────────────
// 模板 ref 回调（Vue 对每个 v-if 行调用；按 key 缓存回调避免每次重渲重绑 RO）
// ──────────────────────────────────────────────────────────────────────────
const setRowRef = (key: string) => {
    let cb = rowRefCallbacks.get(key)
    if (!cb) {
        cb = (el: Element | null) => {
            if (el instanceof HTMLElement) {
                const prev = rowEls.get(key)
                if (prev === el) return
                if (prev) unobserveEl(prev)
                rowEls.set(key, el)
                observeEl(el, key)
            } else {
                const old = rowEls.get(key)
                if (old) {
                    unobserveEl(old)
                    rowEls.delete(key)
                }
            }
        }
        rowRefCallbacks.set(key, cb)
    }
    return cb
}

// ──────────────────────────────────────────────────────────────────────────
// 滚动容器绑定（scroll 事件走 rAF 合帧，watch 与 scrollToEntry 仍同步计算）
// ──────────────────────────────────────────────────────────────────────────
let scrollRafId: number | null = null

const cancelScheduledScrollUpdate = () => {
    if (scrollRafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(scrollRafId)
    }
    scrollRafId = null
}

const handleScrollUpdate = () => {
    if (typeof requestAnimationFrame !== 'function') {
        updateVisibleRange()
        return
    }
    if (scrollRafId !== null) return
    scrollRafId = requestAnimationFrame(() => {
        scrollRafId = null
        updateVisibleRange()
    })
}

const handleContainerWidth = (width: number) => {
    if (width <= 0) return
    if (globalHeightWidth === 0) {
        globalHeightWidth = width
        return
    }
    if (Math.abs(width - globalHeightWidth) < WIDTH_CHANGE_THRESHOLD) return
    globalHeightWidth = width
    clearGlobalHeights()
    localHeights.clear()
    // 宽度显著变化后折行高度整体失效：通过 unobserve+observe 触发已挂载行按新宽度重测
    if (ro) {
        for (const el of rowEls.values()) {
            ro.unobserve(el)
            ro.observe(el)
        }
    }
    handleScrollUpdate()
}

const attachContainerResize = (el: HTMLElement | null) => {
    detachContainerResize()
    if (!el || typeof ResizeObserver === 'undefined') return
    handleContainerWidth(el.offsetWidth)
    containerRo = new ResizeObserver((entries) => {
        const width = entries[0]?.borderBoxSize?.[0]?.inlineSize ?? el.offsetWidth
        handleContainerWidth(width)
    })
    containerRo.observe(el)
}

const detachContainerResize = () => {
    containerRo?.disconnect()
    containerRo = null
}

const attachScroll = (el: HTMLElement | null) => {
    el?.addEventListener('scroll', handleScrollUpdate, { passive: true })
    attachContainerResize(el)
}
const detachScroll = (el: HTMLElement | null) => {
    el?.removeEventListener('scroll', handleScrollUpdate)
    detachContainerResize()
    cancelScheduledScrollUpdate()
}

watch(
    () => props.scrollContainer,
    (newEl, oldEl) => {
        detachScroll(oldEl ?? null)
        attachScroll(newEl ?? null)
        nextTick(updateVisibleRange)
    }
)

// 消息列表变化时重新计算：长度或任何 key 变化
// （流式结束时最后一条消息的 key 从 idx-N 变为真实 entryId）
// 同时将旧 key 的测量高度迁移到新 key，保持位置准确。
let prevKeys: string[] = []
watch(
    enrichedItems,
    (items) => {
        // 流式 token 期间长度与所有 key 均未变化，零分配早退（不再每次构造临时 key 数组）
        if (prevKeys.length === items.length) {
            let same = true
            for (let i = 0; i < items.length; i++) {
                if (prevKeys[i] !== items[i].key) {
                    same = false
                    break
                }
            }
            if (same) return
        }
        const newKeys = items.map(i => i.key)
        // 仅当长度相同且变化的 key 数量很少时才做高度迁移（流式重命名场景）。
        // 如果大量 key 变化（会话切换），跳过迁移以避免破坏已有的高度数据。
        if (prevKeys.length === newKeys.length) {
            const changedIndexes: number[] = []
            for (let i = 0; i < newKeys.length; i++) {
                if (prevKeys[i] !== newKeys[i]) {
                    changedIndexes.push(i)
                    if (changedIndexes.length > 2) break // 超过2个就不是 rename
                }
            }
            if (changedIndexes.length > 0 && changedIndexes.length <= 2) {
                for (const i of changedIndexes) {
                    if (newKeys.includes(prevKeys[i]) || prevKeys.includes(newKeys[i])) continue
                    const oldH = getRawCachedHeight(prevKeys[i])
                    if (oldH !== undefined) {
                        setHeight(newKeys[i], oldH)
                        deleteHeight(prevKeys[i])
                    }
                }
            }
        }
        // 回收已离开列表的 key 对应的 ref 回调与局部易失行高，防止切会话/流式重命名后缓存增长
        const newKeySet = new Set(newKeys)
        for (const cachedKey of rowRefCallbacks.keys()) {
            if (!newKeySet.has(cachedKey)) {
                rowRefCallbacks.delete(cachedKey)
            }
        }
        for (const localKey of localHeights.keys()) {
            if (!newKeySet.has(localKey)) {
                localHeights.delete(localKey)
            }
        }
        prevKeys = newKeys
        nextTick(updateVisibleRange)
    }
)

// ──────────────────────────────────────────────────────────────────────────
// 生命周期
// ──────────────────────────────────────────────────────────────────────────
onMounted(() => {
    setupRO()
    attachScroll(props.scrollContainer)
    nextTick(updateVisibleRange)
})

/**
 * 视口中心当前命中的消息 entryId（滚动跟随高亮）。
 * 中心落在伪消息（streaming-pending / 压缩行，通常在列表末尾；streaming-pending
 * 之后也可能跟排队中的 user 气泡）上时，回退到之前最近一条有 entryId 的消息，
 * 避免流式期间 rail 丢失加粗指示。
 */
const activeEntryId = computed(() => {
    const items = enrichedItems.value
    const index = items.findIndex(item => item.key === activeKey.value)
    if (index < 0) return null
    for (let i = index; i >= 0; i--) {
        const entryId = items[i].msg.entryId
        if (entryId) return entryId
    }
    return null
})

const scrollToEntry = async (entryId: string, stillCurrent = () => true): Promise<boolean> => {
    const container = props.scrollContainer
    if (!container) return false

    // 条目 id 可指向气泡首条、合并成员或并入的扩展卡，统一解析到所在行
    const findItem = () => enrichedItems.value.find(item => ownsEntry(item.msg, entryId))
    const valid = () => stillCurrent() && props.scrollContainer === container && container.isConnected
    // Virtual spacers share data-key; success requires an actual mounted message row.
    // A short retry lets a normal pending Vue render/measurement settle, but never claims a spacer.
    for (let attempt = 0; attempt < 3; attempt++) {
        if (!valid()) return false
        const item = findItem()
        if (!item) return false
        const estimatedTop = estimateTopForKey(item.key)
        if (estimatedTop < 0) return false

        container.scrollTop = Math.max(0, estimatedTop - container.clientHeight / 2 + getHeight(item.key) / 2)
        updateVisibleRange()
        await nextTick()
        if (!valid() || !findItem()) return false

        const isRow = (el: HTMLElement | undefined): el is HTMLElement =>
            Boolean(el && el.isConnected && container.contains(el) && el.classList.contains('virtual-row'))
        const cached = rowEls.get(item.key)
        const row = isRow(cached) ? cached : Array.from(container.querySelectorAll<HTMLElement>('[data-key]'))
            .find(el => el.dataset.key === item.key && isRow(el))
        if (row) {
            // 长行 / 长合并气泡内精确落到目标：并入的扩展卡命中块级锚点则居中到卡，否则整行居中
            const anchor = item.msg.entryId === entryId ? null : findEntryAnchor(row, entryId)
            const focus = anchor ?? row
            focus.scrollIntoView({ block: 'center', inline: 'nearest' })
            updateVisibleRange()
            return true
        }
        if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 16))
    }
    return false
}
// The end of the actual rendered reply bubble, not a virtual spacer or
// the start of a long merged reasoning/tool bubble, must enter the viewport.
const readMarker=ref<HTMLElement|null>(null)
let readObserver:IntersectionObserver|undefined
let readFrame=0
let readVisibilityTimer:ReturnType<typeof setInterval>|undefined
function isReadReply(msg:DisplayMessage){
    const id=props.readEntryId
    return !!id&&msg.role==='assistant'&&(msg.entryId===id||msg.mergedEntryIds?.includes(id))
}
function reportVisibleReply(){
    if(readFrame)cancelAnimationFrame(readFrame)
    readFrame=requestAnimationFrame(()=>{
        readFrame=0
        const marker=readMarker.value,root=props.scrollContainer,id=props.readEntryId
        if(!id||!marker?.isConnected||!root?.contains(marker)||document.visibilityState!=='visible'||!document.hasFocus())return
        const rect=marker.getBoundingClientRect(),clip=root.getBoundingClientRect()
        const x=Math.min(rect.right-1,Math.max(rect.left+1,(rect.left+rect.right)/2)),y=rect.top+rect.height/2
        if(rect.height<=0||y<Math.max(clip.top,0)||y>=Math.min(clip.bottom,window.innerHeight)||x<0||x>=window.innerWidth)return
        const top=document.elementFromPoint(x,y)
        if(!top||!marker.closest('.virtual-row')?.contains(top))return
        emit('reply-visible',id)
    })
}
watch([readMarker,()=>props.readEntryId,()=>props.scrollContainer],()=>{
    readObserver?.disconnect()
    readObserver=undefined
    if(readVisibilityTimer!==undefined){clearInterval(readVisibilityTimer);readVisibilityTimer=undefined}
    if(readMarker.value&&props.scrollContainer&&props.readEntryId){
        readObserver=new IntersectionObserver(rows=>{if(rows.some(row=>row.isIntersecting))reportVisibleReply()},{root:props.scrollContainer})
        readObserver.observe(readMarker.value)
        // A mobile drawer or native modal can finish closing without changing
        // the marker intersection; check only while this exact unread row exists.
        readVisibilityTimer=setInterval(reportVisibleReply,250)
        reportVisibleReply()
    }
},{flush:'post'})
onMounted(()=>{
    document.addEventListener('visibilitychange',reportVisibleReply)
    window.addEventListener('focus',reportVisibleReply)
    document.addEventListener('pointerup',reportVisibleReply)
})
onBeforeUnmount(()=>{
    readObserver?.disconnect()
    if(readVisibilityTimer!==undefined)clearInterval(readVisibilityTimer)
    if(readFrame)cancelAnimationFrame(readFrame)
    document.removeEventListener('visibilitychange',reportVisibleReply)
    window.removeEventListener('focus',reportVisibleReply)
    document.removeEventListener('pointerup',reportVisibleReply)
})
defineExpose({ scrollToEntry, activeEntryId })

onBeforeUnmount(() => {
    ro?.disconnect()
    ro = null
    detachScroll(props.scrollContainer)
    rowRefCallbacks.clear()
    rowEls.clear()
    localHeights.clear()
    prevEnrichedItems = []
    prevTopology = []
})
</script>

<template>
    <!--
        每行是一个带 padding-bottom (= ROW_GAP) 的 div。
        ResizeObserver 使用 borderBoxSize，捕获内容 + 内边距，
        确保累计位置用于可见范围计算时的准确性。

        屏幕外的行用一个高度等于最后测量值的 spacer div 替代。
    -->
    <div class="virtual-message-list">
        <template v-for="item in enrichedItems" :key="item.key">
            <!-- 已挂载的行 -->
            <div v-if="visibleKeys.has(item.key)" :ref="setRowRef(item.key) as any" class="virtual-row" :data-key="item.key">
                <MessageBubble :message="item.msg" :is-loading="isBusy && (item.isLast || item.msg.id === 'streaming-pending')" :is-busy="isBusy"
                    :is-branch-tail="item.isBranchTail"
                    :flash="isFlashTarget(item.msg)" :flash-entry-id="flashEntryId"
                    :branch-info="item.msg.entryId ? (branchInfoMap.get(item.msg.entryId) ?? null) : null"
                    @copy="handleCopy"
                    @read-aloud="handleReadAloud"
                    @retry="handleRetry" @fork="handleFork"
                    @edit="handleEdit"
                    @locate-entry="handleLocateEntry"
                    @navigate-branch="handleNavigateBranch" />
                <span v-if="isReadReply(item.msg)" :ref="el => { readMarker = el as HTMLElement | null }" class="block h-px w-full opacity-0 pointer-events-none" data-read-reply-cursor aria-hidden="true" />
            </div>

            <!-- 占位符：行卸载时保持滚动高度稳定 -->
            <div v-else class="virtual-spacer" :data-key="item.key" :style="{ height: getHeight(item.key) + 'px' }" />
        </template>
    </div>
</template>

<style scoped>
.virtual-message-list {
    display: flex;
    flex-direction: column;
}

/*
  每行的 padding-bottom 形成行间距。
  使用 padding（而非 gap/margin），使 ResizeObserver 的 borderBoxSize
  能捕获行占据的完整垂直空间。
*/
.virtual-row {
    padding-bottom: 16px;
    /* ROW_GAP — 需与常量保持同步 */
}

.virtual-spacer {
    flex-shrink: 0;
}
</style>
