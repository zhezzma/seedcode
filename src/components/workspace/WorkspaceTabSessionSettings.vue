<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'

import { useSessionsState, getSessionCapabilities } from '../../composables/useSessionsState'
import { useUiSettingsStore } from '../../stores/setting'
import { useToast } from '../../composables/useToast'
import { getExtensionViewsBySlot } from '../../extensions/extension-registry'
import ExtensionViewHost from '../extensions/ExtensionViewHost.vue'
import SessionCompactionSettings from '../chat/SessionCompactionSettings.vue'

const props = defineProps<{ sessionId: string; agentId: string }>()
const { t } = useI18n()
const sessions = useSessionsState()
const settings = useUiSettingsStore()
const row = computed(() => sessions.findSessionLocal(props.sessionId))
const views = computed(() => getExtensionViewsBySlot('session-settings', {
    sessionOwner: row.value?.ownerExtensionId,
    sessionCategory: row.value?.sessionCategory,
}))
const infoRows = computed(() => {
    const s = row.value
    if (!s) return []
    return [
        { label: 'sidebar.sessionInfo.name', value: s.name },
        { label: 'sidebar.sessionInfo.id', value: props.sessionId },
        { label: 'sidebar.sessionInfo.agent', value: s.agentName || s.agentId },
        { label: 'sidebar.sessionInfo.model', value: s.model },
        { label: 'sidebar.sessionInfo.created', value: s.created ? new Date(s.created).toLocaleString() : undefined },
    ].filter(item => item.value)
})
const saving = ref(false)
const gateway = () => [settings.activeGatewayId, settings.apiBaseUrl, settings.token].join('\0')

async function changeMode(event: Event) {
    const select = event.target as HTMLSelectElement
    const interactionMode = select.value
    if (saving.value || !row.value?.interactionModeEditable || (interactionMode !== 'task' && interactionMode !== 'messaging')) return
    const id = props.sessionId, scope = gateway()
    saving.value = true
    try {
        await sessions.changeInteractionMode(id, interactionMode)
    } catch (error) {
        if (scope === gateway()) useToast().error(error instanceof Error ? error.message : String(error))
    } finally {
        if (row.value?.interactionMode) select.value = row.value.interactionMode
        saving.value = false
    }
}
</script>

<template>
    <div class="h-full overflow-y-auto p-3 space-y-4" data-testid="session-settings">
        <section v-if="infoRows.length">
            <h3 class="text-sm font-semibold text-base-content/70 mb-2 px-1">{{ t('sidebar.sessionInfo.title') }}</h3>
            <dl class="rounded-lg bg-base-100 divide-y divide-base-300">
                <div v-for="item in infoRows" :key="item.label" class="flex items-center justify-between gap-3 px-3 py-2.5 text-sm">
                    <dt class="shrink-0 font-medium">{{ t(item.label) }}</dt>
                    <dd class="min-w-0 text-right text-xs text-base-content/70" :class="item.label === 'sidebar.sessionInfo.id' ? 'font-mono break-all select-text' : 'truncate'" :title="item.value">{{ item.value }}</dd>
                </div>
            </dl>
        </section>
        <section v-if="row?.interactionMode || views.length">
            <h3 class="text-sm font-semibold text-base-content/70 mb-2 px-1">{{ t('workspace.sessionGeneral') }}</h3>
            <div class="rounded-lg bg-base-100 divide-y divide-base-300">
                <label v-if="row?.interactionMode" class="flex items-center justify-between gap-3 px-3 py-2.5 text-sm font-semibold">
                    <span class="min-w-0">{{ t('workspace.interactionMode') }}</span>
                    <select class="select select-bordered select-sm w-[48%] min-w-0 max-w-44 shrink-0 font-normal" :value="row.interactionMode"
                        :disabled="saving || !row.interactionModeEditable" @change="changeMode">
                        <option value="task">{{ t('workspace.interactionTask') }}</option>
                        <option value="messaging">{{ t('workspace.interactionMessaging') }}</option>
                    </select>
                </label>
                <ExtensionViewHost v-for="view in views" :key="`${view.extensionId}:${view.id}:${view.hash ?? ''}`"
                    :entry="view" :view-props="{ sessionKey: sessionId, agentId }" class="w-full px-3 py-2.5" />
            </div>
        </section>
        <SessionCompactionSettings v-if="row && getSessionCapabilities(row).compaction" :session-id="sessionId" />
    </div>
</template>