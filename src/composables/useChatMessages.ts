import { computed } from 'vue'
import { useUiSettingsStore } from '../stores/setting'
import type { ChatStateShape, DisplayBlock, DisplayMessage } from '../types/chat'
import { ensureRenderableBlocks, markErroredToolBlocks } from '../utils/chatMessageRender'
import { isLiveStreamBlock, isActiveStreamBlock } from '../utils/chat-attach'
import { messagingDisplayItems } from '../utils/messaging-queue'
import { resolveMediaUrl } from '../utils/media-url'
import { i18n } from '../i18n'
import { findMessageBlockView } from '../extensions/extension-registry.ts'

/** 将普通消息内容转换为显示块。 */
export function createContentConverter() {
    const convertToBlocks = (content: any): DisplayBlock[] => {
        const blocks: DisplayBlock[] = []

        // 如果 content 是数组，遍历处理
        if (Array.isArray(content)) {
            for (const item of content) {
                if (item.type === 'text') {
                    if (item.text) {
                        const live = isLiveStreamBlock(content, item)
                        blocks.push(live ? { type: 'text', text: item.text, streaming: true } : { type: 'text', text: item.text })
                    }
                } else if (item.type === 'toolCall') {
                    const block: DisplayBlock = {
                        type: 'tool',
                        toolCallId: item.id,
                        toolName: item.name,
                        toolArgs: item.arguments,
                        toolState: item.toolState || 'calling',
                        toolResult: item.toolResult,
                        toolError: item.toolError,
                        toolDetails: item.toolDetails,
                    }
                    blocks.push(block)
                } else if (item.type === 'image') {
                    // 硬切仅渲染 URL 图片块（历史 base64-only 块无 url，跳过不渲染）
                    const resolvedUrl = resolveMediaUrl(item.url, settings.apiBaseUrl)
                    if (resolvedUrl) {
                        blocks.push({
                            type: 'image',
                            source: {
                                type: 'url',
                                media_type: item.mimeType,
                                rawUrl: item.url,
                                url: resolvedUrl,
                            },
                        })
                    }
                } else if (item.type === 'thinking') {
                    // 过滤掉空的或仅包含空白的思考过程；
                    // streaming：该块是流内活跃增长块（delta 正落在它上）→ ThinkingBlock 用纯文本
                    // 直播；否则（已定格/历史消息）→ markdown 一次性渲染。数据驱动判定，
                    // 不依赖「是否最后一个块」位置启发（交错推理/合并气泡下会误判）
                    if (item.thinking && item.thinking.trim().length > 0) {
                        blocks.push({
                            type: 'thinking',
                            text: item.thinking,
                            streaming: isLiveStreamBlock(content, item),
                            // 三点动画判定：该块是否为最近活跃块（正在思考）。
                            // 与 streaming 分离：streaming 是渲染策略（曾增长过），
                            // active 是用户感知（正在思考）——见 chat-attach 两标记分工注释
                            active: isActiveStreamBlock(content, item)
                        })
                    }
                } else {
                    // 未知类型，转为 JSON 字符串显示
                    blocks.push({
                        type: 'unknown',
                        text: JSON.stringify(item)
                    })
                }
            }
        } else if (typeof content === 'string') {
            blocks.push({ type: 'text', text: content })
        }
        return blocks
    }
    const settings = useUiSettingsStore()

    return convertToBlocks
}

/** 命令回执类 customType：独立成泡（面板「并入前一条 assistant 气泡」语义不
 *  适用于回执——它是命令执行的产出，不是 AI 回复的内嵌附件；也不吃
 *  assistantMsgMerge）。服务端在 custom_message 里权威标注，客户端只认集合。 */
const RECEIPT_CUSTOM_TYPES = new Set(['bash-receipt', 'command-response'])

export function useChatMessages(state: ChatStateShape) {

    // 1. 转换已落盘历史消息为显示格式，并合并工具调用结果。
    //    独立于 chatStream / liveToolPatches / pendingQueue / compacting / chatSending / chatRunId，
    //    确保高频 text_delta / thinking_delta / tool_execution_update 流式输出时完全不重算历史消息。
    const settledResult = computed(() => {
        const allMessages = state.chatMessages || []
        const displayMessages: DisplayMessage[] = []

        // 工具调用注册表: map toolCallId -> { messageIndex, blockIndex }
        // 用于快速查找并更新 Tool Call 状态
        const toolCallRegistry = new Map<string, { msgIdx: number, blockIdx: number }>()
        const settings = useUiSettingsStore()
        // 读取 apiBaseUrl 以保持历史图片 URL 对 API 基址变化的响应性
        void settings.apiBaseUrl

        const convertToBlocks = createContentConverter()

        // 1. 处理历史消息
        for (const msg of allMessages) {
            // pi 消息通用语义：display=false 面向模型（扩展注入的隐性提醒等），
            // 不进用户聊天记录——流式路径本就不渲染（custom 白名单不命中），
            // 历史/attach/abort 快照路径在此统一过滤，两路径自洽
            if (msg.display === false) continue

            // 1.1 处理 Tool Result 消息 (后端返回的独立消息 role='toolResult')
            if (msg.role === 'toolResult') {
                const toolCallId = msg.toolCallId;
                if (toolCallId) {
                    const reg = toolCallRegistry.get(toolCallId)
                    if (reg) {
                        const targetMsg = displayMessages[reg.msgIdx]
                        if (targetMsg) {
                            const targetBlock = targetMsg.blocks[reg.blockIdx]
                            // 更新目标 Tool Block 的状态和结果
                            if (targetBlock && targetBlock.type === 'tool') {
                                targetBlock.toolResult = msg.content
                                // 刷新/重进后从历史恢复 toolDetails（subagent 进度与
                                // subagentSessionId 轨迹定位信息都在这里，丢失则「查看轨迹」入口不可用）
                                if (msg.details) targetBlock.toolDetails = msg.details

                                // 简单的错误检测逻辑
                                let isError = false
                                let errorMsg = ''

                                if (msg.isError) {
                                    isError = true
                                    errorMsg = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content)
                                } else if (msg.details?.status === 'error') {
                                    isError = true
                                    errorMsg = msg.details.error || 'Unknown error'
                                }

                                if (isError) {
                                    targetBlock.toolState = 'error'
                                    targetBlock.toolError = errorMsg
                                } else if (!targetBlock.toolState || targetBlock.toolState === 'calling') {
                                    targetBlock.toolState = 'success'
                                }

                                // 操作锚点跟随 toolResult（组内最后一条 entry）：toolResult
                                // 恒后于其 toolCall 的 assistant entry，按序遍历下刷新即收敛到
                                // 组内最后条目——fork 锚定在 toolCall 半截会把 fork 出的会话
                                // 停在悬空调用上（引擎只能 missing_result 兑底，工具卡永久转圈）。
                                // 以 registry 定位的 owner 气泡为目标（非列表尾）：toolCall 可能
                                // 在更早气泡；后续 assistant 合并/面板并入会以自己的 entry 覆盖。
                                if (msg.entryId) targetMsg.lastEntryId = msg.entryId
                            }
                        }
                    }
                }
                continue // Tool Result 不作为独立气泡显示，而是更新对应 Tool Call
            }

            // 1.15 展示类 custom 消息（面板/图片卡/命令回执）：服务端 /messages 投影与
            // SSE live 统一为 type==='custom_message'；默认并入前一条 assistant 气泡，
            // 命令回执或显式声明 placement === 'standalone' 的扩展卡片独立成泡。
            if (msg.type === 'custom_message') {
                // 扩展注册的 message-block 视图（通用 custom_message 协议，按 placement 决定独立成泡还是并入）
                const matchedExtView = msg.customType ? findMessageBlockView(msg.customType) : undefined
                let panelBlocks: DisplayBlock[]
                let customPlacement: 'standalone' | 'inline' | undefined
                if (matchedExtView && msg.customType) {
                    const payloadObj = msg.content && typeof msg.content === 'object' && !Array.isArray(msg.content)
                        ? (msg.content as Record<string, unknown>)
                        : undefined
                    if (payloadObj?.placement === 'standalone' || payloadObj?.placement === 'inline') {
                        customPlacement = payloadObj.placement
                    }
                    panelBlocks = [{
                        type: 'ext-block',
                        extCustomType: msg.customType,
                        extPayload: msg.content,
                    }]
                } else {
                    panelBlocks = convertToBlocks(msg.content)
                }
                if (panelBlocks.length === 0) continue
                // 命令回执或显式声明 placement === 'standalone' 的扩展卡片：独立成 assistant 气泡
                if (customPlacement === 'standalone' || (msg.customType && RECEIPT_CUSTOM_TYPES.has(msg.customType))) {
                    displayMessages.push({
                        id: msg.id || `${state.sessionKey || 'temp'}-msg-${displayMessages.length}`,
                        role: 'assistant',
                        blocks: panelBlocks,
                        timestamp: msg.timestamp,
                        entryId: msg.entryId,
                        parentEntryId: msg.parentEntryId,
                    })
                    continue
                }
                // 合并目标：向前回溯最近的 assistant 气泡（跳过中间的 user 气泡）。
                const anchor = (() => {
                    for (let i = displayMessages.length - 1; i >= 0; i--) {
                        if (displayMessages[i].role === 'assistant') return displayMessages[i]
                    }
                    return null
                })()
                if (anchor) {
                    anchor.blocks.push(...panelBlocks)
                    if (msg.entryId) anchor.lastEntryId = msg.entryId
                } else {
                    displayMessages.push({
                        id: msg.id || `${state.sessionKey || 'temp'}-msg-${displayMessages.length}`,
                        role: 'assistant',
                        blocks: panelBlocks,
                        timestamp: msg.timestamp,
                        entryId: msg.entryId,
                        parentEntryId: msg.parentEntryId,
                    })
                }
                continue
            }

            // 1.15 双面 InputEntry（role === 'user' 且携带扩展 customType）：
            // 主模型读取普通 user 文本，前端若命中已注册的 message-block 扩展视图则渲染为结构化扩展回执卡
            if (msg.role === 'user' && msg.customType) {
                const matchedDualView = findMessageBlockView(msg.customType)
                if (matchedDualView) {
                    const extData = (msg as any).details ?? msg.content
                    displayMessages.push({
                        id: msg.id || `${state.sessionKey || 'temp'}-msg-${displayMessages.length}`,
                        role: 'assistant',
                        blocks: [{
                            type: 'ext-block',
                            extCustomType: msg.customType,
                            extPayload: extData,
                        }],
                        timestamp: msg.timestamp,
                        entryId: msg.entryId,
                        parentEntryId: msg.parentEntryId,
                    })
                    continue
                }
            }

            // 1.2 处理普通消息 (User / Assistant)
            const convertedBlocks = convertToBlocks(msg.content)
            // 中断签名（stopReason === 'aborted'，用户停止 / 扩展设计内中断如在线压缩前的 abort）：有意中断而非故障。
            // 空内容 → 完全不渲染（压缩窗口由瞬态压缩行接管展示；ensureRenderableBlocks
            // 的空 assistant 保锚点逻辑会复活它，必须在锚点复活前拦截）；
            // 半截内容 → 保留内容但不加任何错误块/中断标记（用户停止有自己的按钮态反馈）
            const msgAborted = msg.role === 'assistant' && msg.stopReason === 'aborted'
            if (msgAborted && convertedBlocks.length === 0) continue

            const blocks: DisplayBlock[] = ensureRenderableBlocks(
                {
                    role: msg.role,
                    entryId: msg.entryId,
                },
                convertedBlocks,
            )

            // 顶级错误信息处理（真错误保持红色错误块；aborted 不加气泡级错误块，
            // 但无论是否携带 errorMessage 都必须收敛未执行的 toolCall 防永久转圈）
            if (msgAborted) {
                markErroredToolBlocks(blocks, msg.errorMessage || 'Aborted')
            } else if (msg.errorMessage) {
                // 消息级错误时其中的 toolCall 从未执行（不会有 toolResult），
                // 先标成 error 态，避免渲染成永远转圈的 calling 卡
                markErroredToolBlocks(blocks, msg.errorMessage)
                blocks.push({ type: 'error', error: msg.errorMessage })
            }

            if (blocks.length > 0) {
                // 判断是否合并消息 (Assistant 连续发言)
                const lastMsg = displayMessages.length > 0 ? displayMessages[displayMessages.length - 1] : null
                let shouldMerge = false;

                // 仅当双方均无 sender（普通单 Agent 多轮工具流）时合并，防止多方会话跨成员串泡
                const msgSender = (msg as { sender?: DisplayMessage['sender'] }).sender
                if (settings.assistantMsgMerge && msg.role === 'assistant' && !msgSender) {
                    if (lastMsg && lastMsg.role === 'assistant' && !lastMsg.sender) {
                        shouldMerge = true;
                    }
                }

                if (shouldMerge && lastMsg) {
                    // 记录合并前的起始 Block 索引
                    const baseBlockIdx = lastMsg.blocks.length
                    lastMsg.blocks.push(...blocks)

                    // 合并气泡的操作锚点跟随组内最后一条 entry：
                    // fork「从此处分叉」应分叉到最后一轮回复，而不是停留在第一条的 entryId
                    if (msg.entryId) {
                        lastMsg.lastEntryId = msg.entryId
                        ;(lastMsg.mergedEntryIds ??= []).push(msg.entryId)
                    }

                    // 注册合并后的 Tool Call
                    blocks.forEach((b, idx) => {
                        if (b.type === 'tool' && b.toolCallId) {
                            toolCallRegistry.set(b.toolCallId, { msgIdx: displayMessages.length - 1, blockIdx: baseBlockIdx + idx })
                        }
                    })
                } else {
                    // 创建新消息
                    const newMsg: DisplayMessage = {
                        id: msg.id || `${state.sessionKey || 'temp'}-msg-${displayMessages.length}`,
                        role: (msg.role === 'user' || msg.role === 'system' ? msg.role : 'assistant'),
                        blocks,
                        timestamp: msg.timestamp,
                        entryId: msg.entryId,
                        parentEntryId: msg.parentEntryId,
                        ...((msg as { sender?: DisplayMessage['sender'] }).sender
                            ? { sender: (msg as { sender?: DisplayMessage['sender'] }).sender }
                            : {}),
                    }
                    displayMessages.push(newMsg)
                    // 注册新消息中的 Tool Call
                    blocks.forEach((b, idx) => {
                        if (b.type === 'tool' && b.toolCallId) {
                            toolCallRegistry.set(b.toolCallId, { msgIdx: displayMessages.length - 1, blockIdx: idx })
                        }
                    })
                }
            }
        }

        return {
            messages: displayMessages,
            toolCallRegistry,
        }
    })

    // 已落盘消息的只读投影（供 sessionTreeItems 等不关心流式末条的消费者复用）
    const settledMessages = computed(() => settledResult.value.messages)

    // 2. 在已落盘结果之上叠加运行中工具补丁、流式输出、加载占位、压缩行与排队消息。
    //    始终返回新的顶层数组，并在修改/合并气泡时浅克隆目标消息及 blocks，绝不原地 mutate settledResult。
    const processedResult = computed(() => {
        const settled = settledResult.value
        const displayMessages = settled.messages.slice()
        const settings = useUiSettingsStore()

        // 2.0 叠加仅在 SSE 活跃期存活的历史工具卡增量补丁（tool_execution_update），
        //     只浅克隆被命中的消息与块，不击穿 settledResult 缓存
        const liveToolPatches = state.liveToolPatches
        if (liveToolPatches) {
            const patchEntries = Object.entries(liveToolPatches)
            if (patchEntries.length > 0) {
                const clonedMsgIndexes = new Set<number>()
                for (const [toolCallId, patch] of patchEntries) {
                    const reg = settled.toolCallRegistry.get(toolCallId)
                    if (!reg) continue
                    let targetMsg = displayMessages[reg.msgIdx]
                    if (!targetMsg) continue
                    const targetBlock = targetMsg.blocks[reg.blockIdx]
                    if (!targetBlock || targetBlock.type !== 'tool') continue
                    if (!clonedMsgIndexes.has(reg.msgIdx)) {
                        targetMsg = { ...targetMsg, blocks: targetMsg.blocks.slice() }
                        displayMessages[reg.msgIdx] = targetMsg
                        clonedMsgIndexes.add(reg.msgIdx)
                    }
                    targetMsg.blocks[reg.blockIdx] = {
                        ...targetBlock,
                        ...(patch.arguments !== undefined ? { toolArgs: patch.arguments } : {}),
                        ...(patch.toolResult !== undefined ? { toolResult: patch.toolResult } : {}),
                        ...(patch.toolDetails !== undefined ? { toolDetails: patch.toolDetails } : {}),
                        ...(patch.toolState !== undefined ? { toolState: patch.toolState } : {}),
                        ...(patch.toolError !== undefined ? { toolError: patch.toolError } : {}),
                    }
                }
            }
        }

        // 【条件说明】只有当 chatStream 非空且能转换出实际展示内容时，才进入流式渲染分支。
        //
        // 为什么不用 "chatStream != null" 作为条件？
        //   - sendMessage 时 chatStream 被初始化为 []（空数组）
        //   - 服务器会先回显用户消息（发一对 message_start/message_end），此期间 stream 保持 []
        //   - 空数组虽然是 truthy，但没有内容可渲染，这时应该显示 loading 动画而非空 bubble
        //   - 如果条件是 "chatStream != null"，空数组会进入此分支，跳过 loading placeholder 的 else if，
        //     导致 loading 动画消失，用户无法感知系统正在工作
        //   - 同理：stream 非空但全是空块（message_start 播种的位置占位块，convertToBlocks
        //     过滤后为空）也必须落回 placeholder 分支——否则首个 delta 到达前气泡区域无任何指示
        const compacting = state.compacting === true
        const streamArr = state.chatStream
        const pendingQueue = state.pendingQueue || []
        const messagingQueue = state.messagingQueue
        const hasStream = Boolean(streamArr && Array.isArray(streamArr) && streamArr.length > 0)
        const hasPending = pendingQueue.length > 0
        const hasMessaging = Boolean(messagingQueue && messagingQueue.items.length > 0)
        const convertToBlocks = (hasStream || hasPending || hasMessaging) ? createContentConverter() : null

        const streamBlocks: DisplayBlock[] = hasStream && convertToBlocks
            ? convertToBlocks(streamArr)
            : []

        if (streamBlocks.length > 0) {
            const lastIdx = displayMessages.length - 1
            const lastMsg = lastIdx >= 0 ? displayMessages[lastIdx] : null

            // 根据设置决定是否合并到上一条 assistant 消息（多轮工具调用场景；多方署名消息不合并）
            const shouldMergeStream = settings.assistantMsgMerge && lastMsg && lastMsg.role === 'assistant' && !lastMsg.sender

            if (shouldMergeStream && lastMsg) {
                // 合并模式：浅克隆末条消息与 blocks，绝不原地修改 settledResult 中的对象
                displayMessages[lastIdx] = {
                    ...lastMsg,
                    blocks: [...lastMsg.blocks, ...streamBlocks],
                }
            } else {
                // 独立模式：作为新的 streaming bubble 插入
                displayMessages.push({
                    id: 'streaming-pending',
                    role: 'assistant',
                    blocks: streamBlocks,
                    timestamp: Date.now()
                })
            }
        }
        if (streamBlocks.length === 0 && !compacting && (state.chatSending || Boolean(state.chatRunId))) {
            // 3. 等待中状态（Loading placeholder）
            // 压缩窗口内不插入占位气泡：此刻模型不在生成（压缩指示行接管展示，
            // 避免点动画与压缩行叠加误导用户「在等待生成」）
            // 触发条件：chatStream 为 null 或空数组，但仍在发送中（chatSending 或 chatRunId 未清除）
            // 场景：
            //   a. 刚发送消息，等待服务器第一个响应
            //   b. user 消息回显的 message_end 后，等待 assistant 开始答复
            //   c. 两条 assistant 消息之间（多轮工具调用）
            const lastMsg = displayMessages.length > 0 ? displayMessages[displayMessages.length - 1] : null
            if (!lastMsg || lastMsg.role !== 'assistant') {
                // 仅当最后一条不是 assistant 时插入占位符，避免重复
                displayMessages.push({
                    id: 'streaming-pending',
                    role: 'assistant',
                    blocks: [{ type: 'text', text: '' }], // 空 block，由 MessageBubble 渲染为 loading 动画
                    timestamp: Date.now()
                })
            }
        }

        // 3.5 瞬态压缩行（compaction_start → end 窗口内存在）：伪消息形式追加在列表
        // 末尾——随 processedMessages 参与虚拟列表与滚动贴底逻辑（用户视口贴底时
        // 天然可见；早期版本挂在列表头部/最后一条气泡内容栈顶，长会话里全程在视口
        // 外，真机上「指示器不可见」的根因）。压缩结束即从列表消失，零痕迹。
        // 伪消息不设 entryId（非真实条目，不参与分支导航/操作按钮锚点）
        if (compacting) {
            displayMessages.push({
                id: 'context-compacting',
                role: 'assistant',
                blocks: [{ type: 'compacting' }],
            })
        }


        // 4. 排队中的 steer / follow-up（busy 期间发送）：追加在列表末尾；
        //    回显命中（message_start 消费）或服务端 queue_state 快照修正后无缝转正为正式气泡
        for (const entry of pendingQueue) {
            if (entry.source === 'extension') continue
            // entry.text 已包含标准附件标记行（本地入队与服务端 queue_state 同口径），直接交给 MessageBubble 统一渲染卡片
            const pendingBlocks: DisplayBlock[] = entry.text && convertToBlocks
                ? convertToBlocks(entry.text)
                : []
            if (entry.images && entry.images.length > 0) {
                for (const img of entry.images) {
                    const resolvedUrl = resolveMediaUrl(img.url, settings.apiBaseUrl)
                    if (resolvedUrl) {
                        pendingBlocks.push({
                            type: 'image',
                            source: {
                                type: 'url',
                                media_type: img.mimeType,
                                url: resolvedUrl,
                            },
                        })
                    }
                }
            } else if ((entry.imageCount ?? 0) > 0) {
                pendingBlocks.push({
                    type: 'text',
                    text: `[🖼 ×${entry.imageCount}]`,
                })
            }
            displayMessages.push({
                id: entry.id,
                role: 'user',
                blocks: pendingBlocks.length > 0 ? pendingBlocks : [{ type: 'text', text: entry.text }],
                timestamp: entry.timestamp,
                pending: entry.mode,
            })
        }

        // 5. 通用 messaging 队列（默认 false 能力）：与普通 pendingQueue 完全分离，
        //    按 requestId 精确对账（绝不按文本匹配），复用 user 气泡渲染。
        //    已上屏（entryId 在当次历史可见）的已提交项由 messagingDisplayItems 过滤，避免双气泡。
        if (hasMessaging && convertToBlocks) {
            const visibleEntryIds = new Set(
                displayMessages.map(message => message.entryId).filter((id): id is string => Boolean(id)),
            )
            for (const item of messagingDisplayItems(messagingQueue!, visibleEntryIds)) {
                const blocks: DisplayBlock[] = item.text ? convertToBlocks(item.text) : []
                if (item.images && item.images.length > 0) {
                    for (const img of item.images) {
                        const resolvedUrl = resolveMediaUrl(img.url, settings.apiBaseUrl)
                        if (resolvedUrl) {
                            blocks.push({
                                type: 'image',
                                source: {
                                    type: 'url',
                                    media_type: img.mimeType,
                                    rawUrl: img.url,
                                    url: resolvedUrl,
                                },
                            })
                        }
                    }
                }
                displayMessages.push({
                    id: `messaging-${item.requestId}`,
                    role: 'user',
                    blocks: blocks.length > 0 ? blocks : [{ type: 'text', text: item.text }],
                    timestamp: item.timestamp,
                    messaging: {
                        requestId: item.requestId,
                        status: item.status,
                        canRetry: !!item.requestBody && ['failed', 'unsent', 'cancelled'].includes(item.status),
                        ...(item.error ? { error: item.error } : {}),
                        ...(item.local ? { local: true } : {}),
                    },
                })
            }
        }

        return {
            messages: displayMessages,
        }
    })


    const processedMessages = computed(() => processedResult.value.messages)

    const isLoading = computed(() => state.chatLoading)
    const isBusy = computed(() => state.chatSending || Boolean(state.chatRunId))



    return {
        processedMessages,
        settledMessages,
        isLoading,
        isBusy,
    }
}
