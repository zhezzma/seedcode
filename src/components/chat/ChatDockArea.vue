<!-- 输入框上方唯一扩展挂载点：渲染动态注册的 chat-dock 扩展视图与核心 PendingQueueBar。 -->
<script setup lang="ts">
import { computed } from 'vue'
import PendingQueueBar from './PendingQueueBar.vue'
import { getExtensionViewsBySlot } from '../../extensions/extension-registry'
import ExtensionViewHost from '../extensions/ExtensionViewHost.vue'
import { useChatState } from '../../composables/useChatState'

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
</template>
