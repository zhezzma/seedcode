<script lang="ts">
// A reopened settings tab must read after any earlier write for the same session.
const pendingWrites = new Map<string, Promise<void>>()
</script>

<script setup lang="ts">
import { ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowsPointingInIcon, AdjustmentsHorizontalIcon, ArchiveBoxIcon, ClockIcon, QueueListIcon } from '@heroicons/vue/24/outline'
import { useToast } from '../../composables/useToast'
import { apiGet, apiPost } from '../../composables/api-client'
import { useUiSettingsStore } from '../../stores/setting'

interface CompactionPolicy {
    enabled?: boolean
    reserveTokens?: number
    keepRecentTokens?: number
    backgroundTokens?: number
}
interface SessionCompaction extends CompactionPolicy {
    modelOverrides?: Record<string, CompactionPolicy>
}

const props = defineProps<{ sessionId: string }>()
const { t } = useI18n()
const settings = useUiSettingsStore()
const gateway = () => [settings.activeGatewayId, settings.apiBaseUrl, settings.token].join('\0')

const loading = ref(false)
const loaded = ref(false)
const mode = ref<'follow' | 'override'>('follow')
const enabled = ref(true)
const reserveTokens = ref<number | ''>('')
const keepRecentTokens = ref<number | ''>('')
const backgroundTokens = ref<number | ''>('')
let echoSeq = 0
let editSeq = 0
let committed: SessionCompaction | null = null
let modelOverrides: SessionCompaction['modelOverrides']

function tokenInvalid(value: number | ''): boolean {
    return value !== '' && (!Number.isSafeInteger(value) || value < 0)
}

function apply(stored: SessionCompaction | null) {
    mode.value = stored ? 'override' : 'follow'
    enabled.value = stored?.enabled ?? true
    reserveTokens.value = stored?.reserveTokens ?? ''
    keepRecentTokens.value = stored?.keepRecentTokens ?? ''
    backgroundTokens.value = stored?.backgroundTokens ?? ''
    modelOverrides = stored?.modelOverrides
}

watch([() => props.sessionId, gateway], async ([id, scope]) => {
    if (!id) return
    const seq = ++echoSeq
    apply(null)
    loaded.value = false
    loading.value = true
    try {
        await pendingWrites.get(scope + '\0' + id)
        if (seq !== echoSeq) return
        const res = await apiGet<{ compaction: SessionCompaction | null }>(
            `/api/chat/${encodeURIComponent(id)}/compaction`, true,
        )
        if (seq !== echoSeq) return
        committed = res.compaction
        apply(committed)
        loaded.value = true
    } catch {
        if (seq === echoSeq) useToast().error(t('chat.compaction.loadFailed'))
    } finally {
        if (seq === echoSeq) loading.value = false
    }
}, { immediate: true })

function save(event: Event) {
    if (!loaded.value) return
    if (mode.value === 'override' && (tokenInvalid(reserveTokens.value)
        || tokenInvalid(keepRecentTokens.value) || tokenInvalid(backgroundTokens.value))) return
    if (event.target instanceof HTMLInputElement && event.target.validity.badInput) return
    const id = props.sessionId
    const scope = gateway()
    const key = scope + '\0' + id
    const seq = echoSeq
    const edit = ++editSeq
    const compaction: SessionCompaction | null = mode.value === 'follow' ? null : {
        enabled: enabled.value,
        ...(reserveTokens.value !== '' ? { reserveTokens: reserveTokens.value } : {}),
        ...(keepRecentTokens.value !== '' ? { keepRecentTokens: keepRecentTokens.value } : {}),
        ...(backgroundTokens.value !== '' ? { backgroundTokens: backgroundTokens.value } : {}),
        ...(modelOverrides !== undefined ? { modelOverrides } : {}),
    }
    if (compaction === null) modelOverrides = undefined
    const write = (pendingWrites.get(key) ?? Promise.resolve()).then(async () => {
        if (scope !== gateway()) return
        try {
            await apiPost(`/api/chat/${encodeURIComponent(id)}/compaction`, { compaction }, true)
            if (seq === echoSeq) committed = compaction
        } catch (error) {
            if (scope !== gateway()) return
            useToast().error(error instanceof Error ? error.message : String(error))
            if (seq === echoSeq && edit === editSeq) apply(committed)
        }
    }).finally(() => {
        if (pendingWrites.get(key) === write) pendingWrites.delete(key)
    })
    pendingWrites.set(key, write)
}

function finishNumber(event: KeyboardEvent) {
    const input = event.target as HTMLInputElement
    input.blur()
}
</script>

<template>
    <section>
        <h3 class="text-sm font-semibold text-base-content/70 mb-2 px-1">{{ t('chat.compaction.title') }}</h3>
        <div v-if="loading" class="px-3 py-2.5 text-sm opacity-60">{{ t('common.loading') }}…</div>
        <template v-else>
            <div class="rounded-lg bg-base-100 divide-y divide-base-300">
                <label class="flex min-h-10 items-center gap-3 px-3 py-2.5 text-sm font-medium">
                    <ArrowsPointingInIcon class="w-5 h-5 shrink-0 text-base-content/55" aria-hidden="true" /><span class="min-w-0 flex-1">{{ t('workspace.compactionStrategy') }}</span>
                    <select v-model="mode" :disabled="!loaded" @change="save" class="select select-bordered select-sm w-[48%] min-w-0 max-w-44 shrink-0 font-normal">
                        <option value="follow">{{ t('chat.compaction.followAgent') }}</option>
                        <option value="override">{{ t('chat.compaction.override') }}</option>
                    </select>
                </label>
                <template v-if="mode === 'override'">
                    <label class="flex min-h-10 items-center gap-3 px-3 py-2.5 text-sm font-medium">
                        <AdjustmentsHorizontalIcon class="w-5 h-5 shrink-0 text-base-content/55" aria-hidden="true" /><span class="min-w-0 flex-1">{{ t('chat.compaction.enabled') }}</span>
                        <input type="checkbox" v-model="enabled" @change="save" class="toggle toggle-sm toggle-primary" />
                    </label>
                    <label class="flex min-h-10 items-center gap-3 px-3 py-2.5 text-sm font-medium">
                        <ArchiveBoxIcon class="w-5 h-5 shrink-0 text-base-content/55" aria-hidden="true" /><span class="min-w-0 flex-1">{{ t('chat.compaction.reserveTokens') }}</span>
                        <input type="number" min="0" step="1" v-model.number="reserveTokens" @input="editSeq++" @change="save" @keydown.enter.prevent="finishNumber"
                            class="input input-bordered input-sm w-[48%] min-w-0 max-w-44 shrink-0 font-normal" :class="{ 'input-error': tokenInvalid(reserveTokens) }"
                            :placeholder="t('chat.compaction.tokenPlaceholder')" />
                    </label>
                    <label class="flex min-h-10 items-center gap-3 px-3 py-2.5 text-sm font-medium">
                        <ClockIcon class="w-5 h-5 shrink-0 text-base-content/55" aria-hidden="true" /><span class="min-w-0 flex-1">{{ t('chat.compaction.keepRecentTokens') }}</span>
                        <input type="number" min="0" step="1" v-model.number="keepRecentTokens" @input="editSeq++" @change="save" @keydown.enter.prevent="finishNumber"
                            class="input input-bordered input-sm w-[48%] min-w-0 max-w-44 shrink-0 font-normal" :class="{ 'input-error': tokenInvalid(keepRecentTokens) }"
                            :placeholder="t('chat.compaction.tokenPlaceholder')" />
                    </label>
                    <label class="flex min-h-10 items-center gap-3 px-3 py-2.5 text-sm font-medium" :title="t('chat.compaction.backgroundHint')">
                        <QueueListIcon class="w-5 h-5 shrink-0 text-base-content/55" aria-hidden="true" /><span class="min-w-0 flex-1">{{ t('chat.compaction.backgroundTokens') }}</span>
                        <input type="number" min="0" step="1" v-model.number="backgroundTokens" @input="editSeq++" @change="save" @keydown.enter.prevent="finishNumber"
                            class="input input-bordered input-sm w-[48%] min-w-0 max-w-44 shrink-0 font-normal" :class="{ 'input-error': tokenInvalid(backgroundTokens) }"
                            :placeholder="t('chat.compaction.tokenPlaceholder')" />
                    </label>
                </template>
            </div>
        </template>
    </section>
</template>