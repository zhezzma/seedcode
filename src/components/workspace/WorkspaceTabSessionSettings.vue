<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChatBubbleLeftRightIcon, IdentificationIcon, UserCircleIcon, CpuChipIcon, CalendarDaysIcon } from '@heroicons/vue/24/outline'

import { useSessionsState, getSessionCapabilities } from '../../composables/useSessionsState'
import { getExtensionViewsBySlot } from '../../extensions/extension-registry'
import ExtensionViewHost from '../extensions/ExtensionViewHost.vue'
import SessionCompactionSettings from '../chat/SessionCompactionSettings.vue'

const props = defineProps<{ sessionId: string; agentId: string }>()
const { t } = useI18n()
const sessions = useSessionsState()
const row = computed(() => sessions.findSessionLocal(props.sessionId))
const views = computed(() => getExtensionViewsBySlot('session-settings', {
    sessionOwner: row.value?.ownerExtensionId,
    sessionCategory: row.value?.sessionCategory,
}))
const infoRows = computed(() => {
    const s = row.value
    if (!s) return []
    return [
        { icon: ChatBubbleLeftRightIcon, label: 'sidebar.sessionInfo.name', value: s.name },
        { icon: IdentificationIcon, label: 'sidebar.sessionInfo.id', value: props.sessionId },
        { icon: UserCircleIcon, label: 'sidebar.sessionInfo.agent', value: s.agentName || s.agentId },
        { icon: CpuChipIcon, label: 'sidebar.sessionInfo.model', value: s.model },
        { icon: CalendarDaysIcon, label: 'sidebar.sessionInfo.created', value: s.created ? new Date(s.created).toLocaleString() : undefined },
    ].filter(item => item.value)
})
</script>

<template>
    <div class="h-full overflow-y-auto p-3 space-y-4" data-testid="session-settings">
        <section v-if="infoRows.length">
            <h3 class="text-sm font-semibold text-base-content/70 mb-2 px-1">{{ t('sidebar.sessionInfo.title') }}</h3>
            <dl class="rounded-lg bg-base-100 divide-y divide-base-300">
                <div v-for="item in infoRows" :key="item.label" class="flex min-h-10 items-center gap-3 px-3 py-2.5">
                    <component :is="item.icon" class="w-5 h-5 shrink-0 text-base-content/55" aria-hidden="true" />
                    <div class="min-w-0 flex-1">
                        <dt class="block text-sm font-medium">{{ t(item.label) }}</dt>
                        <dd class="block text-xs text-base-content/60 break-words" :class="item.label === 'sidebar.sessionInfo.id' ? 'font-mono break-all select-text' : ''" :title="item.value">{{ item.value }}</dd>
                    </div>
                </div>
            </dl>
        </section>
        <section v-if="views.length">
            <h3 class="text-sm font-semibold text-base-content/70 mb-2 px-1">{{ t('workspace.sessionGeneral') }}</h3>
            <div class="rounded-lg bg-base-100 divide-y divide-base-300">
                <div v-for="view in views" :key="`${view.extensionId}:${view.id}:${view.hash ?? ''}`" class="px-3 py-2.5">
                    <ExtensionViewHost :entry="view" :view-props="{ sessionKey: sessionId, agentId }" class="w-full" />
                </div>
            </div>
        </section>
        <SessionCompactionSettings v-if="row && getSessionCapabilities(row).compaction" :session-id="sessionId" />
    </div>
</template>