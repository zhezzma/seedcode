<!-- 输入框上方唯一扩展挂载点：渲染动态注册的 chat-dock 扩展视图与核心 PendingQueueBar / 待处理交互导航。 -->
<script setup lang="ts">
import { computed } from 'vue'
import PendingQueueBar from './PendingQueueBar.vue'
import PendingInteractionsBar from './PendingInteractionsBar.vue'
import { getExtensionViewsBySlot } from '../../extensions/extension-registry'
import ExtensionViewHost from '../extensions/ExtensionViewHost.vue'
import { useChatState } from '../../composables/useChatState'

const emit = defineEmits<{
    /** 待处理项点击：定位当前分支内的原卡（HomeView 持有虚拟列表） */
    (e: 'locate-entry', entryId: string): void
}>()

const chatState = useChatState()

const currentSessionOwner = computed(() => chatState.currentSession?.ownerExtensionId)

const extensionDockViews = computed(() =>
    getExtensionViewsBySlot('chat-dock', { sessionOwner: currentSessionOwner.value, sessionCategory: chatState.currentSession?.sessionCategory }),
)
</script>

<template>
    <template v-for="v in extensionDockViews" :key="`${v.extensionId}:${v.id}:${v.hash ?? ''}`">
        <ExtensionViewHost :entry="v" :view-props="{ sessionKey: chatState.sessionKey }" />
    </template>
    <PendingQueueBar />
    <PendingInteractionsBar @locate="emit('locate-entry', $event)" />
</template>
