<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronDownIcon, DocumentIcon, XMarkIcon } from '@heroicons/vue/24/outline'
import { useChatState } from '../../composables/useChatState'
import { useMediaPreview } from '../../composables/useMediaPreview'
import { useUiSettingsStore } from '../../stores/setting'
import { openSessionAttachment } from '../../composables/open-session-attachment'
import {
    extractAttachmentsFromText,
    type ParsedAttachmentMarker,
} from '../../utils/attachment-markers'
import { resolveMediaUrl } from '../../utils/media-url'
import type { PendingItem } from '../../types/chat'

// 自取全局 store（扩展自包含约定：容器不传 props）
const chatState = useChatState()
const uiSettings = useUiSettingsStore()
const { openLightbox } = useMediaPreview()

const { t } = useI18n()
const expanded = ref(false)

/** 扩展受保护回执（busy 期入队：对话流不渲染为用户气泡，仅本条可见且不可删） */
const isProtectedReceipt = (item: PendingItem) => item.source === 'extension'

/** 预计算展示条目，避免模板渲染期对每条排队项反复解析附件标记、图片 URL 与预览文案 */
const displayItems = computed(() => {
    if (!expanded.value) return []
    const apiBaseUrl = uiSettings.apiBaseUrl
    return chatState.pendingQueue.map((item) => {
        const isProtected = isProtectedReceipt(item)
        if (isProtected) {
            return {
                item,
                isProtected,
                preview: item.queuePreview || item.text,
                imageUrls: [] as string[],
                attachments: [] as ParsedAttachmentMarker[],
            }
        }
        const extracted = extractAttachmentsFromText(item.text)
        const imageUrls: string[] = []
        if (item.images && item.images.length > 0) {
            for (const img of item.images) {
                const resolved = resolveMediaUrl(img.url, apiBaseUrl)
                if (resolved) imageUrls.push(resolved)
            }
        }
        const parts: string[] = []
        // 展示摘要优先；附件仍从服务端 text 解析（chips 与普通回显对账同口径）
        const previewText = item.queuePreview ?? extracted.text
        if (previewText) parts.push(previewText)
        if ((item.imageCount ?? 0) > 0 && imageUrls.length === 0) {
            parts.push(t('chat.pendingQueue.imageTag', { n: item.imageCount }))
        }
        if (extracted.attachments.length > 0 && !extracted.text && (item.imageCount ?? 0) === 0) {
            parts.push(t('chat.pendingQueue.attachmentTag', { n: extracted.attachments.length }))
        }
        return {
            item,
            isProtected,
            preview: parts.join(' · '),
            imageUrls,
            attachments: extracted.attachments,
        }
    })
})

/** 点击排队中的附件 chip：复用共享会话附件分流（≤32MB 图灯箱、音视频播放、二进制直下、文本预览） */
const openPendingAttachment = (att: ParsedAttachmentMarker) => openSessionAttachment(att)
</script>

<template>
    <!-- busy 期间 steer/follow-up 的排队提示条：挂在会话页输入框上方，队列非空才显示 -->
    <div v-if="chatState.pendingQueue.length > 0" class="border-t border-base-300 bg-base-100/40 px-4 py-1 text-xs select-none">
        <div class="mx-auto w-full max-w-3xl">
            <button type="button"
                class="flex w-full items-center gap-1.5 py-0.5 text-left text-base-content/70 hover:text-base-content transition-colors cursor-pointer"
                @click="expanded = !expanded">
                <span aria-hidden="true">⏳</span>
                <span class="font-medium">{{ t('chat.pendingQueue.count', { n: chatState.pendingQueue.length }) }}</span>
                <span class="text-base-content/40 truncate">· {{ t('chat.pendingQueue.hint') }}</span>
                <ChevronDownIcon class="ml-auto h-3.5 w-3.5 shrink-0 transition-transform duration-200"
                    :class="{ 'rotate-180': expanded }" />
            </button>
            <div v-if="expanded" class="flex flex-col gap-1 pb-1.5 pt-1 max-h-64 overflow-y-auto">
                <div v-for="{ item, preview, imageUrls, attachments } in displayItems" :key="item.id"
                    class="rounded-lg border border-base-300 bg-base-200 px-2 py-1.5">
                    <!-- 首行垂直居中：徽标/正文/删除钮同轴（items-start + mt-0.5 会让徽标
                         比正文低 2px，且正文贴顶不与 24px 高的删除钮居中） -->
                    <div class="flex items-center gap-2">
                        <span v-if="isProtectedReceipt(item)" class="badge badge-ghost badge-xs shrink-0 font-normal border-dashed border-base-content/20">
                            {{ t('chat.pendingQueue.extensionBadge') }}
                        </span>
                        <span v-else class="badge badge-ghost badge-xs shrink-0 font-normal">
                            {{ item.mode === 'follow' ? t('chat.pendingQueue.followBadge') : t('chat.pendingQueue.steerBadge') }}
                        </span>
                        <span v-if="preview" class="min-w-0 flex-1 truncate text-base-content/80" :title="preview">
                            {{ preview }}
                        </span>
                        <button v-if="!isProtectedReceipt(item)" type="button"
                            class="btn btn-ghost btn-xs btn-circle shrink-0 text-base-content/50 hover:text-error"
                            :title="t('chat.pendingQueue.removeHint')" :aria-label="t('chat.pendingQueue.removeHint')"
                            @click="chatState.removePendingItem(item.id)">
                            <XMarkIcon class="h-3.5 w-3.5" />
                        </button>
                    </div>
                    <!-- 排队图片缩略图 + 非图片附件 chips（可点击预览/下载）：独立一行，不参与首行居中 -->
                    <div v-if="!isProtectedReceipt(item) && (imageUrls.length > 0 || attachments.length > 0)"
                        class="mt-1.5 flex flex-wrap items-center gap-1.5">
                        <img v-for="(imgSrc, idx) in imageUrls" :key="`pq-img-${idx}`"
                            :src="imgSrc"
                            class="h-8 w-8 rounded object-cover border border-base-300 cursor-pointer hover:opacity-80"
                            @click.stop="openLightbox(imgSrc)" />
                        <button v-for="(att, idx) in attachments" :key="`pq-att-${idx}`"
                            type="button"
                            class="inline-flex items-center gap-1 rounded border border-base-content/20 bg-base-100/70 px-1.5 py-0.5 text-[11px] text-base-content/80 hover:border-primary/50 hover:bg-base-100 cursor-pointer max-w-[200px]"
                            :title="`${att.name} (${att.sizeText})`"
                            @click.stop="openPendingAttachment(att)">
                            <DocumentIcon class="h-3.5 w-3.5 shrink-0 opacity-60" />
                            <span class="truncate">{{ att.name }}</span>
                            <span class="shrink-0 opacity-50">{{ att.sizeText }}</span>
                        </button>
                    </div>
                </div>
            </div>
        </div>
    </div>
</template>
