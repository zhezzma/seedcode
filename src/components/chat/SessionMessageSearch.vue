<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { MagnifyingGlassIcon, XMarkIcon, ChevronRightIcon, FunnelIcon, CheckIcon, CommandLineIcon, ChevronDownIcon } from '@heroicons/vue/24/outline'
import { useI18n } from 'vue-i18n'
import { buildSessionMessageSearchPath, splitSearchSnippet, type SessionMessageHit, type SessionMessageSearchResult } from '../../utils/session-message-search'
import { apiGet } from '../../composables/api-client'
import { filterPaletteItems, nextPaletteIndex, type PaletteItem, type PaletteMode } from '../../utils/command-palette'

const props = defineProps<{ agents: Array<{ id: string; name?: string }>; opening?: boolean; openingError?: string; mode: PaletteMode; commands: PaletteItem[] }>()
const emit = defineEmits<{ close: []; select: [hit: SessionMessageHit]; 'update:mode': [mode: PaletteMode]; command: [id: string] }>()
const { t } = useI18n()
const dialog = ref<HTMLDialogElement | null>(null)
const field = ref<HTMLInputElement | null>(null)
const filterButton = ref<HTMLButtonElement | null>(null)
const filterOpen = ref(false)
const viewportTop = ref(0)
const viewportLeft = ref(0)
const viewportRight = ref(0)
const topGap = ref(8)
const availableHeight = ref(640)
const messageQuery = ref('')
const commandQuery = ref('')
const commandMode = computed(() => props.mode === 'commands')
const query = computed({ get: () => commandMode.value ? commandQuery.value : messageQuery.value,
    set: value => { if (commandMode.value) commandQuery.value = value; else messageQuery.value = value } })
const filteredCommands = computed(() => filterPaletteItems(props.commands, commandQuery.value))
const activeCommand = ref(0)
const composing = ref(false)
const results = ref<HTMLElement | null>(null)
const currentCommand = computed(() => filteredCommands.value[activeCommand.value])
watch(filteredCommands, () => { activeCommand.value = 0 }, { flush: "sync" })
function switchMode() {
    if (props.opening) return
    emit('update:mode', commandMode.value ? 'messages' : 'commands')
    filterOpen.value = false
    void nextTick(() => field.value?.focus())
}
function chooseCommand(item?: PaletteItem) {
    if (item && !props.opening && !composing.value) emit('command', item.id)
}
function submit() {
    if (commandMode.value) chooseCommand(currentCommand.value)
    else void load(false)
}
function commandKeydown(event: KeyboardEvent) {
    if (!commandMode.value || event.isComposing || event.keyCode === 229 || composing.value) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        activeCommand.value = nextPaletteIndex(activeCommand.value, event.key === 'ArrowDown' ? 1 : -1, filteredCommands.value.length)
        void nextTick(() => results.value?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }))
    } else if (event.key === 'Enter') {
        event.preventDefault()
        chooseCommand(currentCommand.value)
    }
}

const agent = ref('')
const hits = ref<SessionMessageHit[]>([])
const total = ref(0)
const nextOffset = ref(0)
const partial = ref(false)
const loading = ref(false)
const error = ref('')
const trimmed = computed(() => messageQuery.value.trim())
let seq = 0
let timer: ReturnType<typeof setTimeout> | undefined
let controller: AbortController | undefined

const agentName = (id: string) => props.agents.find(a => a.id === id)?.name || id
const time = (ts: number) => new Date(ts).toLocaleString()
const agentOptions = computed(() => [
    { id: '', name: t('sidebar.searchAllAgents') },
    ...props.agents.map(a => ({ id: a.id, name: a.name || a.id })),
])
function visibleSnippet(hit: SessionMessageHit) {
    const parts = splitSearchSnippet(hit)
    const before = Array.from(parts.before.replace(/\s+/g, ' '))
    return {
        before: before.length > 24 ? '…' + before.slice(-24).join('') : before.join(''),
        match: parts.match.replace(/\s+/g, ' '),
        after: parts.after.replace(/\s+/g, ' '),
    }
}
function updateViewport() {
    const viewport = window.visualViewport
    viewportTop.value = viewport?.offsetTop ?? 0
    const width = viewport?.width ?? window.innerWidth
    viewportLeft.value = viewport?.offsetLeft ?? 0
    viewportRight.value = Math.max(0, window.innerWidth - viewportLeft.value - width)
    topGap.value = width >= 640 ? 48 : 8
    availableHeight.value = Math.max(100, (viewport?.height ?? window.innerHeight) - topGap.value - 8)
}
function toggleFilter() {
    filterOpen.value = !filterOpen.value
    if (filterOpen.value) field.value?.blur()
}
function chooseAgent(id: string) {
    agent.value = id
    filterOpen.value = false
    filterButton.value?.focus({ preventScroll: true })
}
function cancelSearch() {
    if (filterOpen.value) {
        filterOpen.value = false
        filterButton.value?.focus({ preventScroll: true })
    } else emit('close')
}

function reset() {
    seq++
    controller?.abort()
    clearTimeout(timer)
    hits.value = []
    total.value = 0
    nextOffset.value = 0
    partial.value = false
    error.value = ''
    loading.value = !commandMode.value && Boolean(trimmed.value)
    if (!commandMode.value && trimmed.value) timer = setTimeout(() => void load(false), 250)
}
watch([trimmed, agent, commandMode], reset)
watch(commandMode, () => { filterOpen.value = false; activeCommand.value = 0 })
async function load(more: boolean) {
    clearTimeout(timer)
    if (commandMode.value || !trimmed.value || (more && (loading.value || partial.value || nextOffset.value > 1000))) return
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
    updateViewport()
    window.addEventListener('resize', updateViewport)
    window.visualViewport?.addEventListener('resize', updateViewport)
    window.visualViewport?.addEventListener('scroll', updateViewport)
    dialog.value?.showModal()
    await nextTick()
    field.value?.focus()
})
onBeforeUnmount(() => {
    seq++
    controller?.abort()
    clearTimeout(timer)
    window.removeEventListener('resize', updateViewport)
    window.visualViewport?.removeEventListener('resize', updateViewport)
    window.visualViewport?.removeEventListener('scroll', updateViewport)
})
</script>

<template>
    <Teleport to="body">
        <dialog ref="dialog" class="modal search-dialog" :aria-label="t(commandMode ? 'sidebar.commandPalette' : 'sidebar.searchMessages')"
            :style="{ paddingTop: viewportTop + topGap + 'px', paddingLeft: viewportLeft + 8 + 'px', paddingRight: viewportRight + 8 + 'px' }"
            @cancel.prevent="cancelSearch" @click.self="emit('close')">
            <section class="modal-box search-popup w-full max-w-[560px] flex flex-col p-0 rounded-xl overflow-hidden"
                :style="{ maxHeight: availableHeight + 'px' }">
                <form class="shrink-0 flex items-center gap-1.5 p-2.5" @submit.prevent="submit">
                    <button type="button" class="btn btn-ghost btn-sm shrink-0 gap-0 px-1" :aria-label="t(commandMode ? 'sidebar.switchToMessages' : 'sidebar.switchToCommands')" :title="t(commandMode ? 'sidebar.switchToMessages' : 'sidebar.switchToCommands')" :disabled="opening" @click="switchMode">
                        <CommandLineIcon v-if="commandMode" class="w-5 h-5" /><MagnifyingGlassIcon v-else class="w-5 h-5" /><ChevronDownIcon class="w-3 h-3 text-base-content/60" />
                    </button>
                    <input ref="field" v-model="query" type="text" :role="commandMode ? 'combobox' : 'searchbox'" :inputmode="commandMode ? 'text' : 'search'" :enterkeyhint="commandMode ? 'go' : 'search'"
                        autocomplete="off" maxlength="200" class="min-w-0 flex-1 h-9 px-1 bg-transparent text-sm outline-none"
                        :aria-label="t(commandMode ? 'sidebar.commandPalette' : 'sidebar.searchMessages')" :placeholder="t(commandMode ? 'sidebar.commandPlaceholder' : 'sidebar.searchMessagePlaceholder')"
                        :aria-expanded="commandMode ? true : undefined" :aria-controls="commandMode ? 'palette-command-list' : undefined"
                        :aria-activedescendant="commandMode && currentCommand ? 'palette-command-' + activeCommand : undefined"
                        @keydown="commandKeydown" @compositionstart="composing = true" @compositionend="composing = false" @focus="filterOpen = false" />
                    <button v-if="!commandMode" ref="filterButton" type="button" class="btn btn-ghost btn-sm btn-square shrink-0"
                        :class="{ 'text-primary bg-primary/10': filterOpen || agent }"
                        :aria-label="agent ? t('sidebar.searchAgentFilter') + ' · ' + agentName(agent) : t('sidebar.searchAgentFilter')" :title="agent ? agentName(agent) : t('sidebar.searchAgentFilter')"
                        :aria-expanded="filterOpen" @click="toggleFilter">
                        <FunnelIcon class="w-5 h-5" />
                    </button>
                    <button type="button" class="btn btn-ghost btn-sm btn-square shrink-0 text-base-content/60"
                        :aria-label="t('common.close')" @click="emit('close')">
                        <XMarkIcon class="w-5 h-5" />
                    </button>
                </form>
                <div v-if="commandMode" ref="results" class="border-t border-base-300/60 min-h-0 max-h-[420px] overflow-y-auto px-1.5 py-1.5">
                    <p v-if="openingError" class="px-2 py-2 text-xs text-error" role="alert">{{ openingError }}</p>
                    <p v-if="!filteredCommands.length" class="px-2 py-3 text-sm text-base-content/60">{{ t('sidebar.commandNoResults') }}</p>
                    <div id="palette-command-list" role="listbox" :aria-label="t('sidebar.commandPalette')">
                        <button v-for="(item, index) in filteredCommands" :key="item.id" :id="'palette-command-' + index" type="button" role="option"
                            :aria-selected="index === activeCommand" :disabled="opening" class="w-full flex items-center gap-2 rounded-md px-2 min-h-10 sm:min-h-9 text-left text-sm hover:bg-base-200"
                            :class="{ 'bg-base-200': index === activeCommand }" @click="chooseCommand(item)">
                            <component :is="item.icon || CommandLineIcon" class="w-4 h-4 shrink-0 text-base-content/60" />
                            <span class="min-w-0 flex-1 truncate">{{ item.label }}</span>
                            <span v-if="item.detail" class="max-w-[36%] truncate text-xs text-base-content/50">{{ item.detail }}</span>
                            <ChevronRightIcon class="w-4 h-4 shrink-0 text-base-content/40" />
                        </button>
                    </div>
                </div>
                <div v-else-if="filterOpen" class="border-t border-base-300/60 min-h-0 overflow-y-auto py-1.5 px-2">
                    <p class="text-xs text-base-content/55 px-2 pb-1">{{ t('sidebar.searchAgentFilter') }}</p>
                    <button v-for="option in agentOptions" :key="option.id" type="button"
                        class="w-full flex items-center gap-2 min-h-10 sm:min-h-9 px-2 rounded-md text-left text-sm hover:bg-base-200"
                        :class="{ 'bg-base-200 text-base-content font-medium': agent === option.id }"
                        :aria-pressed="agent === option.id" @click="chooseAgent(option.id)">
                        <span class="min-w-0 flex-1 truncate">{{ option.name }}</span>
                        <CheckIcon v-if="agent === option.id" class="w-4 h-4 text-primary shrink-0" />
                    </button>
                </div>
                <div v-else class="min-h-0 overflow-y-auto border-t border-base-300/60">
                    <p v-if="openingError" class="px-3 py-2 text-xs text-error" role="alert">{{ openingError }}</p>
                    <p v-if="!trimmed" class="text-xs text-base-content/50 px-3 py-3">{{ t('sidebar.searchMessageHint') }}</p>
                    <div v-else-if="loading && !hits.length" class="px-3 py-3 flex items-center gap-2 text-sm text-base-content/60" role="status">
                        <span class="loading loading-spinner loading-xs" />{{ t('common.loading') }}
                    </div>
                    <div v-else-if="error" class="px-3 py-2 text-sm text-error break-words" role="alert">
                        {{ error }} <button class="btn btn-ghost btn-sm" type="button" @click="load(false)">{{ t('sidebar.searchRetry') }}</button>
                    </div>
                    <p v-else-if="!hits.length" class="px-3 py-3 text-sm text-base-content/60">{{ t(partial ? 'sidebar.searchPartial' : 'sidebar.searchNoMessages') }}</p>
                    <template v-else>
                        <p class="px-3 pt-2 pb-1 text-xs text-base-content/50">{{ partial ? t('sidebar.searchPartial') : t('sidebar.searchResultCount', { count: total }) }}</p>
                        <div class="px-1.5 pb-1.5">
                            <button v-for="hit in hits" :key="`${hit.sessionId}:${hit.entryId}`" type="button" :disabled="opening"
                                class="w-full flex items-center gap-2 text-left rounded-md px-2 py-2 hover:bg-base-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
                                @click="emit('select', hit)">
                                <span class="min-w-0 flex-1">
                                    <span class="flex items-baseline min-w-0 gap-1.5">
                                        <span class="font-medium text-sm truncate">{{ hit.sessionName || hit.sessionId }}</span>
                                        <span class="text-xs text-base-content/50 truncate shrink">{{ agentName(hit.agentId) }}</span>
                                    </span>
                                    <span class="block text-sm text-base-content/75 leading-relaxed whitespace-pre-wrap break-words line-clamp-3 sm:line-clamp-2 my-0.5">{{ visibleSnippet(hit).before }}<mark class="bg-warning/35 text-base-content rounded-sm">{{ visibleSnippet(hit).match }}</mark>{{ visibleSnippet(hit).after }}</span>
                                    <span class="block truncate text-xs text-base-content/50">{{ hit.role === 'user' ? t('sidebar.searchRoleUser') : t('sidebar.searchRoleAssistant') }} · {{ t('sidebar.searchBranch') }} · {{ time(hit.timestamp) }}</span>
                                </span>
                                <ChevronRightIcon class="w-4 h-4 shrink-0 text-base-content/40" />
                            </button>
                        </div>
                        <button v-if="!partial && nextOffset < total && nextOffset <= 1000" type="button" class="btn btn-ghost btn-sm block mx-auto mb-2" :disabled="loading" @click="load(true)">{{ loading ? t('common.loading') : t('sidebar.searchLoadMore') }}</button>
                        <p v-if="!partial && nextOffset < total && nextOffset > 1000" class="pb-3 text-center text-xs text-base-content/60">{{ t('sidebar.searchNarrow') }}</p>
                    </template>
                </div>
            </section>
        </dialog>
    </Teleport>
</template>

<style scoped>
.search-dialog {
    align-items: start;
    justify-items: center;
}
.search-popup {
    min-height: 0;
    box-shadow: 0 8px 32px rgb(0 0 0 / 18%);
}
</style>