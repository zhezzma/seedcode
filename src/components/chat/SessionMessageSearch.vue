<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { MagnifyingGlassIcon, XMarkIcon, ChevronRightIcon } from '@heroicons/vue/24/outline'
import { useI18n } from 'vue-i18n'
import { buildSessionMessageSearchPath, splitSearchSnippet, type SessionMessageHit, type SessionMessageSearchResult } from '../../utils/session-message-search'
import { apiGet } from '../../composables/api-client'

const props = defineProps<{ agents: Array<{ id: string; name?: string }>; opening?: boolean; openingError?: string }>()
const emit = defineEmits<{ close: []; select: [hit: SessionMessageHit] }>()
const { t } = useI18n()
const dialog = ref<HTMLDialogElement | null>(null)
const field = ref<HTMLInputElement | null>(null)
const query = ref('')
const agent = ref('')
const hits = ref<SessionMessageHit[]>([])
const total = ref(0)
const nextOffset = ref(0)
const partial = ref(false)
const loading = ref(false)
const error = ref('')
const trimmed = computed(() => query.value.trim())
let seq = 0
let timer: ReturnType<typeof setTimeout> | undefined
let controller: AbortController | undefined

const agentName = (id: string) => props.agents.find(a => a.id === id)?.name || id
const time = (ts: number) => new Date(ts).toLocaleString()

function reset() {
    seq++
    controller?.abort()
    clearTimeout(timer)
    hits.value = []
    total.value = 0
    nextOffset.value = 0
    partial.value = false
    error.value = ''
    loading.value = Boolean(trimmed.value)
    if (trimmed.value) timer = setTimeout(() => void load(false), 250)
}
watch([trimmed, agent], reset)
async function load(more: boolean) {
    clearTimeout(timer)
    if (!trimmed.value || (more && (loading.value || partial.value || nextOffset.value > 1000))) return
    const request = ++seq
    controller?.abort()
    const signal = (controller = new AbortController()).signal
    if (!more) { hits.value = []; total.value = 0; nextOffset.value = 0; partial.value = false }
    loading.value = true
    error.value = ''
    try {
        const result = await apiGet<SessionMessageSearchResult>(buildSessionMessageSearchPath(trimmed.value, agent.value, more ? nextOffset.value : 0), true, signal)
        if (request !== seq) return
        const seen = new Set<string>()
        hits.value = (more ? [...hits.value, ...result.hits] : result.hits).filter(hit => {
            const key = `${hit.sessionId}:${hit.entryId}`
            if (seen.has(key)) return false
            seen.add(key)
            return true
        })
        nextOffset.value = result.hits.length ? result.offset + result.hits.length : result.total
        total.value = result.total
        partial.value = result.partial
    } catch (err) {
        if (request === seq) error.value = err instanceof Error ? err.message : String(err)
    } finally {
        if (request === seq) loading.value = false
    }
}
onMounted(async () => {
    dialog.value?.showModal()
    await nextTick()
    field.value?.focus()
})
onBeforeUnmount(() => { seq++; controller?.abort(); clearTimeout(timer) })
</script>

<template>
    <Teleport to="body">
        <dialog ref="dialog" class="modal" :aria-label="t('sidebar.searchMessages')" @cancel.prevent="emit('close')" @click.self="emit('close')">
            <section class="modal-box w-[calc(100%-1rem)] max-w-2xl max-h-[calc(100dvh-1rem)] h-[min(660px,85dvh)] flex flex-col p-0 overflow-hidden">
                <header class="shrink-0 flex items-center justify-between gap-2 px-4 py-3">
                    <h2 class="font-semibold text-base">{{ t('sidebar.searchMessages') }}</h2>
                    <button type="button" class="btn btn-ghost btn-sm btn-circle" :aria-label="t('common.close')" @click="emit('close')"><XMarkIcon class="w-5 h-5" /></button>
                </header>
                <form class="shrink-0 px-4 pb-3 flex flex-wrap gap-2 border-b border-base-300" @submit.prevent="load(false)">
                    <label class="input input-bordered flex flex-1 min-w-[180px] items-center gap-2">
                        <MagnifyingGlassIcon class="w-5 h-5 shrink-0 opacity-60" />
                        <input ref="field" v-model="query" type="search" maxlength="200" class="min-w-0 flex-1" :aria-label="t('sidebar.searchMessages')" :placeholder="t('sidebar.searchMessagePlaceholder')" />
                    </label>
                    <select v-model="agent" class="select select-bordered max-w-full sm:w-36" :aria-label="t('sidebar.searchAgentFilter')">
                        <option value="">{{ t('sidebar.searchAllAgents') }}</option>
                        <option v-for="a in agents" :key="a.id" :value="a.id">{{ a.name || a.id }}</option>
                    </select>
                </form>
                <p v-if="openingError" class="shrink-0 px-4 pt-2 text-sm text-error" role="alert">{{ openingError }}</p>
                <div class="flex-1 min-h-0 overflow-y-auto p-3">
                    <p v-if="!trimmed" class="text-sm text-base-content/55 text-center py-10">{{ t('sidebar.searchMessageHint') }}</p>
                    <div v-else-if="loading && !hits.length" class="py-10 text-center text-sm text-base-content/60" role="status">{{ t('common.loading') }}</div>
                    <div v-else-if="error" class="py-6 text-sm text-error text-center break-words" role="alert">
                        {{ error }} <button class="btn btn-ghost btn-sm" type="button" @click="load(false)">{{ t('sidebar.searchRetry') }}</button>
                    </div>
                    <p v-else-if="!hits.length" class="text-center py-10 text-sm text-base-content/60">{{ t(partial ? 'sidebar.searchPartial' : 'sidebar.searchNoMessages') }}</p>
                    <template v-else>
                        <p class="px-2 py-1 text-xs text-base-content/55">{{ partial ? t('sidebar.searchPartial') : t('sidebar.searchResultCount', { count: total }) }}</p>
                        <button v-for="hit in hits" :key="`${hit.sessionId}:${hit.entryId}`" type="button" :disabled="opening"
                            class="w-full flex items-center gap-3 text-left rounded-lg p-3 min-h-16 hover:bg-base-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary border-b border-base-300/50"
                            @click="emit('select', hit)">
                            <span class="min-w-0 flex-1">
                                <span class="flex flex-wrap items-baseline gap-1 text-xs text-base-content/65"><span class="font-medium text-sm text-base-content">{{ hit.sessionName || hit.sessionId }}</span> · {{ agentName(hit.agentId) }}</span>
                                <span class="block text-sm leading-relaxed whitespace-pre-wrap break-words my-1">{{ splitSearchSnippet(hit).before }}<mark class="bg-warning/30 text-base-content rounded-sm">{{ splitSearchSnippet(hit).match }}</mark>{{ splitSearchSnippet(hit).after }}</span>
                                <span class="flex flex-wrap gap-x-2 text-xs text-base-content/55">{{ hit.role === 'user' ? t('sidebar.searchRoleUser') : t('sidebar.searchRoleAssistant') }} · {{ t('sidebar.searchBranch') }} · {{ time(hit.timestamp) }}</span>
                            </span>
                            <ChevronRightIcon class="w-4 h-4 shrink-0 text-base-content/50" />
                        </button>
                        <button v-if="!partial && nextOffset < total && nextOffset <= 1000" type="button" class="btn btn-ghost btn-sm block mx-auto mt-3" :disabled="loading" @click="load(true)">{{ loading ? t('common.loading') : t('sidebar.searchLoadMore') }}</button>
                        <p v-if="!partial && nextOffset < total && nextOffset > 1000" class="py-3 text-center text-xs text-base-content/60">{{ t('sidebar.searchNarrow') }}</p>
                    </template>
                </div>
            </section>
        </dialog>
    </Teleport>
</template>
