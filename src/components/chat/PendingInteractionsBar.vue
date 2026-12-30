<!-- 输入框上方的待处理交互导航：列出当前分支仍挂起的回答 / 审批卡，点击定位到对话中的原卡。
     数据与刷新时机见 usePendingInteractions；组件只负责折叠展示与点击上抛。 -->
<script setup lang="ts">
import { ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronDownIcon, ExclamationCircleIcon } from '@heroicons/vue/24/outline'
import { usePendingInteractions } from '../../composables/usePendingInteractions'

const emit = defineEmits<{
    /** 点击待处理项：定位当前分支内的原卡（宿主仅滚动 + 闪光，不切分支） */
    (e: 'locate', entryId: string): void
}>()

const { t } = useI18n()
const { items } = usePendingInteractions()
const expanded = ref(false)

// 列表清空（全部处理完 / 切会话）即收起，下次出现从折叠态开始
watch(() => items.value.length, (length) => {
    if (length === 0) expanded.value = false
})

const toggle = () => {
    expanded.value = !expanded.value
}

// 定位后收起：把输入区上方的空间还给对话
const locate = (entryId: string) => {
    expanded.value = false
    emit('locate', entryId)
}
</script>

<template>
    <!-- Its own strip: a tinted background and stronger top border keep it from reading as part of the
         extension dock panel (e.g. Background Subagents) rendered directly above. -->
    <div v-if="items.length > 0" class="border-t-2 border-warning/30 bg-warning/5 dark:bg-warning/10 px-4 py-1 text-xs select-none"
        data-testid="pending-interactions-bar">
        <div class="mx-auto w-full max-w-3xl">
            <button type="button" data-testid="pending-interactions-toggle" :aria-expanded="expanded"
                class="flex w-full items-center gap-1.5 py-1.5 text-left text-base-content/70 hover:text-base-content transition-colors cursor-pointer"
                @click="toggle">
                <ExclamationCircleIcon class="h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
                <span class="font-medium shrink-0">{{ t('chat.pendingInteractions.count', { n: items.length }) }}</span>
                <span class="text-base-content/40 truncate">· {{ t('chat.pendingInteractions.hint') }}</span>
                <ChevronDownIcon class="ml-auto h-3.5 w-3.5 shrink-0 transition-transform duration-200"
                    :class="{ 'rotate-180': expanded }" />
            </button>
            <div v-if="expanded" class="flex flex-col gap-1 pb-1.5 pt-1 max-h-64 overflow-y-auto">
                <button v-for="item in items" :key="`${item.extensionId}:${item.entryId}`" type="button"
                    data-testid="pending-interaction-item" :data-entry-id="item.entryId" :data-kind="item.interaction.kind"
                    class="flex min-h-9 w-full items-center gap-2 rounded-lg border border-base-300 bg-base-200 px-2 py-1.5 text-left hover:border-primary/50 transition-colors cursor-pointer"
                    :title="t('chat.pendingInteractions.locate')" @click="locate(item.entryId)">
                    <span class="badge badge-ghost badge-xs shrink-0 font-normal"
                        :class="item.interaction.kind === 'approval' ? 'text-warning border-warning/40' : 'text-info border-info/40'">
                        {{ item.interaction.kind === 'approval' ? t('chat.pendingInteractions.approval') : t('chat.pendingInteractions.answer') }}
                    </span>
                    <span class="min-w-0 flex-1 truncate">{{ item.interaction.label }}</span>
                </button>
            </div>
        </div>
    </div>
</template>
