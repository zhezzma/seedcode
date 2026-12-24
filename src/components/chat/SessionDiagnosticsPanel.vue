<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import { ArrowPathIcon } from '@heroicons/vue/24/outline'
import { useI18n } from 'vue-i18n'
import { apiGet } from '../../composables/api-client'
import { useUiSettingsStore } from '../../stores/setting'
import { type SessionDiagnostics } from '../../types/session-diagnostics'

const props = defineProps<{ sessionId: string }>()
const { t, locale } = useI18n()
const settings = useUiSettingsStore()
const data = ref<SessionDiagnostics | null>(null)
const loading = ref(false)
const failed = ref(false)
let controller: AbortController | undefined
const prefix = 'sidebar.sessionInfo.diagnostic.'
const label = (key: string) => t(prefix + key)
const date = (value: number) => new Date(value).toLocaleString(locale.value)
const number = (value: number) => new Intl.NumberFormat(locale.value).format(value)
const usd = (value: number) => new Intl.NumberFormat(locale.value, { style: 'currency', currency: 'USD', maximumFractionDigits: 6 }).format(value)

function cancel() {
    controller?.abort()
    controller = undefined
    loading.value = false
    data.value = null
    failed.value = false
}
async function load() {
    cancel()
    const request = new AbortController()
    controller = request
    loading.value = true
    try {
        const value = await apiGet<SessionDiagnostics>(`/api/sessions/${encodeURIComponent(props.sessionId)}/diagnostics`, true, request.signal)
        if (controller === request) data.value = value
    } catch {
        if (controller === request) failed.value = true
    } finally {
        if (controller === request) {
            controller = undefined
            loading.value = false
        }
    }
}
// Only mount when the user picks Diagnosis. Gateway/identity changes discard old samples immediately.
watch(() => props.sessionId, load, { immediate: true, flush: 'sync' })
// A gateway switch must cancel, never query the old session ID against a new server.
watch([() => settings.activeGatewayId, () => settings.apiBaseUrl, () => settings.token], cancel, { flush: 'sync' })
onBeforeUnmount(cancel)
</script>

<template>
    <div class="space-y-4 text-sm" :aria-busy="loading">
        <div class="flex items-center justify-between gap-2">
            <span class="text-xs text-base-content/60 min-w-0 break-words">
                {{ data ? $t(prefix + 'sampledAt', { time: date(data.sampledAt) }) : label('note') }}
            </span>
            <button type="button" class="btn btn-ghost btn-sm gap-1 shrink-0" :disabled="loading"
                :aria-label="label('refresh')" @click="load">
                <ArrowPathIcon class="w-4 h-4" /><span>{{ label('refresh') }}</span>
            </button>
        </div>
        <p v-if="loading" class="py-8 text-base-content/60 text-center" role="status">{{ $t('common.loading') }}</p>
        <p v-else-if="failed || !data" class="py-8 text-base-content/60 text-center break-words" role="alert">{{ label('unavailable') }}</p>
        <template v-else>
            <section class="space-y-2">
                <h3 class="font-semibold text-sm">{{ label('runtime') }}</h3>
                <dl class="grid grid-cols-2 gap-2 rounded-lg bg-base-200/40 p-3 break-words">
                    <div><dt class="text-xs text-base-content/60">{{ label('branch') }}</dt><dd class="font-mono">#{{ data.branchId }}</dd></div>
                    <div><dt class="text-xs text-base-content/60">{{ label('slot') }}</dt><dd>{{ label(data.active ? 'loaded' : 'notLoaded') }}</dd></div>
                    <div><dt class="text-xs text-base-content/60">{{ label('run') }}</dt><dd>{{ label(data.runActive ? 'running' : 'noRun') }}</dd></div>
                    <div><dt class="text-xs text-base-content/60">{{ label('turns') }}</dt><dd>{{ data.runTurns ?? '—' }}</dd></div>
                    <div><dt class="text-xs text-base-content/60">{{ label('compaction') }}</dt><dd>{{ data.compactionCount }}</dd></div>
                    <div><dt class="text-xs text-base-content/60">{{ label('queue') }}</dt><dd>{{ data.queue.steer }} / {{ data.queue.followUp }} / {{ data.queue.write }}</dd></div>
                    <div v-if="data.retry" class="col-span-2 text-warning"><dt>{{ label('retry') }}</dt><dd>{{ $t(prefix + 'retryAt', { attempt: data.retry.attempt, time: date(data.retry.at) }) }}</dd></div>
                    <div v-if="data.deferredPollAt !== null" class="col-span-2"><dt class="text-xs text-base-content/60">{{ label('deferred') }}</dt><dd>{{ date(data.deferredPollAt) }}</dd></div>
                    <div v-if="data.failureReason" class="col-span-2"><dt class="text-xs text-base-content/60">{{ label('lastFailure') }}</dt><dd class="text-warning">{{ label('failure.' + data.failureReason) }}</dd></div>
                    <div v-if="data.compactionFailure" class="col-span-2"><dt class="text-xs text-base-content/60">{{ label('compactionFailed') }}</dt><dd class="text-warning">{{ label('compactionReason.' + data.compactionFailure) }}</dd></div>
                </dl>
            </section>
            <section class="space-y-2">
                <h3 class="font-semibold text-sm">{{ label('modelTools') }}</h3>
                <div class="rounded-lg bg-base-200/40 p-3 space-y-2">
                    <div class="break-all font-medium">{{ data.model ? `${data.model.provider}/${data.model.modelId}` : label('noModel') }}</div>
                    <p v-if="data.model" class="text-xs text-base-content/60">{{ $t('sidebar.sessionInfo.thinkingLevel') }} · {{ data.model.thinkingLevel }}</p>
                    <p class="text-xs text-base-content/60">{{ $t(prefix + 'offeredTools', { count: data.tools.length, deferred: data.deferredToolCount }) }}</p>
                    <div v-if="data.tools.length" class="flex flex-wrap gap-1">
                        <span v-for="(tool, index) in data.tools" :key="index" class="rounded bg-base-300/60 px-1.5 py-0.5 text-xs font-mono break-all max-w-full">{{ tool }}</span>
                    </div>
                    <p v-else class="text-xs text-base-content/60">{{ label('noTools') }}</p>
                </div>
            </section>
            <section class="space-y-2">
                <h3 class="font-semibold text-sm">{{ label('usage') }}</h3>
                <p class="text-xs text-base-content/60">{{ label('usageNote') }}</p>
                <dl class="grid grid-cols-2 gap-2 rounded-lg bg-base-200/40 p-3">
                    <div><dt class="text-xs text-base-content/60">{{ label('input') }}</dt><dd>{{ number(data.modelUsage.input) }}</dd></div>
                    <div><dt class="text-xs text-base-content/60">{{ label('output') }}</dt><dd>{{ number(data.modelUsage.output) }}</dd></div>
                    <div><dt class="text-xs text-base-content/60">{{ label('cacheRead') }}</dt><dd>{{ number(data.modelUsage.cacheRead) }}</dd></div>
                    <div><dt class="text-xs text-base-content/60">{{ label('cacheWrite') }}</dt><dd>{{ number(data.modelUsage.cacheWrite) }}</dd></div>
                    <div class="col-span-2"><dt class="text-xs text-base-content/60">{{ label('cost') }}</dt><dd>{{ usd(data.modelUsage.cost) }}</dd></div>
                </dl>
            </section>
            <section class="space-y-2">
                <h3 class="font-semibold text-sm">{{ label('tasks') }} · {{ data.tasks.length }}{{ data.truncated ? '+' : '' }}</h3>
                <p v-if="data.truncated" class="text-xs text-base-content/60">{{ label('truncated') }}</p>
                <p v-if="!data.tasks.length" class="text-xs text-base-content/60">{{ label('noTasks') }}</p>
                <ul v-else class="divide-y divide-base-300 rounded-lg bg-base-200/40 px-3">
                    <li v-for="task in data.tasks" :key="task.id" class="py-2 space-y-1">
                        <div class="flex flex-wrap items-baseline gap-x-2 gap-y-0.5"><span class="font-mono min-w-0 break-all flex-1">#{{ task.id }} {{ task.kind }}</span><span class="text-xs shrink-0" :class="task.abortRequested ? 'text-warning' : 'text-base-content/75'">{{ label('state.' + task.status) }}</span></div>
                        <div class="text-xs text-base-content/60 flex flex-wrap gap-x-2">
                            <span v-if="task.background">{{ label('background') }}</span><span v-if="task.abortRequested" class="text-warning">{{ label('abortRequested') }}</span>
                            <span v-if="task.restarts">{{ $t(prefix + 'restarts', { count: task.restarts }) }}</span>
                            <span v-if="task.waitingCount !== undefined">{{ $t(prefix + 'waitingCount', { count: task.waitingCount }) }}</span>
                            <span v-if="task.wakeAt">{{ $t(prefix + 'wakeAt', { time: date(task.wakeAt) }) }}</span>
                        </div>
                    </li>
                </ul>
            </section>
        </template>
    </div>
</template>
