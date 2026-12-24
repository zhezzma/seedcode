<script setup lang="ts">
import { computed, nextTick, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronDownIcon, PencilIcon, PlusIcon, TrashIcon } from '@heroicons/vue/24/outline'
import type { AdditionalDirectory } from '../../composables/useAgentsState'
import type { WorkspaceResolvePayload } from '../../composables/useWorkspaceBinding'
import WorkspacePathField from '../workspace/WorkspacePathField.vue'

const props = defineProps<{
    modelValue: AdditionalDirectory[]
    agentId?: string
    primaryPath?: string
    originalDirectories: AdditionalDirectory[]
    disabled?: boolean
}>()
const emit = defineEmits<{
    (e: 'update:modelValue', value: AdditionalDirectory[]): void
    (e: 'valid', value: boolean): void
}>()
const { t } = useI18n()
const validated = reactive(new Map<string, { input: string; canonical: string }>())
const expandedId = ref<string | null>(null)
const sectionRef = ref<HTMLElement | null>(null)
const MAX_ROOTS = 32
const controls = /[\u0000-\u001f\u007f-\u009f]/
const absolute = (path: string) => path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path) || /^\\\\[^\\/]+[\\/][^\\/]+/.test(path)
const pathKey = (path: string) => /^[A-Za-z]:[\\/]|^\\\\/.test(path)
    ? path.replace(/\\/g, '/').replace(/\/$/, '').toLowerCase()
    : path.replace(/\/$/, '')
const validName = (value: string) => value.trim().length > 0 && value.trim().length <= 100 && !controls.test(value)
const validPath = (value: string) => value.trim().length <= 4096 && !controls.test(value) && absolute(value.trim())

const original = (directory: AdditionalDirectory) => props.originalDirectories.find(item => item.id === directory.id)
const pathUnchanged = (directory: AdditionalDirectory) => original(directory)?.path === directory.path.trim()
const resolvedPath = (directory: AdditionalDirectory) => {
    if (pathUnchanged(directory)) return original(directory)!.path
    const checked = validated.get(directory.id)
    return checked?.input === directory.path ? checked.canonical : undefined
}
const duplicates = computed(() => {
    const seen = new Map<string, string>()
    const duplicates = new Set<string>()
    if (props.primaryPath) seen.set(pathKey(props.primaryPath), '')
    for (const directory of props.modelValue) {
        const path = resolvedPath(directory)
        if (!path) continue
        const key = pathKey(path)
        if (seen.has(key)) {
            const other = seen.get(key)!
            if (other) duplicates.add(other)
            duplicates.add(directory.id)
        } else seen.set(key, directory.id)
    }
    return duplicates
})
const duplicateNames = computed(() => {
    const seen = new Map<string, string>()
    const duplicates = new Set<string>()
    for (const directory of props.modelValue) {
        const key = directory.name.trim().toLowerCase()
        if (!key) continue
        const other = seen.get(key)
        if (other) { duplicates.add(other); duplicates.add(directory.id) }
        else seen.set(key, directory.id)
    }
    return duplicates
})
function directoryIssue(directory: AdditionalDirectory): string | null {
    if (!validPath(directory.path)) return t('additionalDirectories.absolute')
    if (!resolvedPath(directory)) return t('additionalDirectories.checkPath')
    if (duplicates.value.has(directory.id)) return t('additionalDirectories.duplicate')
    if (!validName(directory.name)) return t('additionalDirectories.invalidName')
    if (duplicateNames.value.has(directory.id)) return t('additionalDirectories.duplicateName')
    return null
}

const valid = computed(() => props.modelValue.length <= MAX_ROOTS && props.modelValue.every(directory =>
    validName(directory.name) && validPath(directory.path) && !!resolvedPath(directory)
    && !duplicates.value.has(directory.id) && !duplicateNames.value.has(directory.id),
))
watch(valid, value => emit('valid', value), { immediate: true })

// IDs belong to the canonical directory, not the editable display label. Keep
// the row identity while typing; allocate the replacement ID when submitting.
const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), value => value.toString(16).padStart(2, '0')).join('')
const replacementIds = new Map<string, { path: string; id: string }>()
function directoriesForSave(): AdditionalDirectory[] | undefined {
    if (!valid.value) return undefined
    return props.modelValue.map(directory => {
        const path = resolvedPath(directory) ?? directory.path.trim()
        const old = original(directory)
        let id = directory.id
        if (old && pathKey(old.path) !== pathKey(path)) {
            const replacement = replacementIds.get(directory.id)
            id = replacement?.path === path ? replacement.id : randomId()
            replacementIds.set(directory.id, { path, id })
        }
        return { id, name: directory.name.trim(), path }
    })
}
defineExpose({ directoriesForSave })

async function add() {
    if (props.disabled || props.modelValue.length >= MAX_ROOTS) return
    // getRandomValues also works in ordinary non-HTTPS LAN clients.
    const id = randomId()
    emit('update:modelValue', [...props.modelValue, { id, name: '', path: '' }])
    expandedId.value = id
    await nextTick()
    if (expandedId.value === id && !props.disabled) sectionRef.value?.querySelector<HTMLInputElement>('#additional-directory-' + id)?.focus()
}
function toggleEdit(id: string) {
    if (!props.disabled) expandedId.value = expandedId.value === id ? null : id
}
function update(id: string, patch: Partial<Pick<AdditionalDirectory, 'name' | 'path'>>) {
    if (props.disabled) return
    if (patch.path !== undefined) { validated.delete(id); replacementIds.delete(id) }
    emit('update:modelValue', props.modelValue.map(directory => directory.id === id ? { ...directory, ...patch } : directory))
}
function remove(id: string) {
    if (props.disabled) return
    validated.delete(id)
    replacementIds.delete(id)
    if (expandedId.value === id) expandedId.value = null
    emit('update:modelValue', props.modelValue.filter(directory => directory.id !== id))
}
function onValidated(id: string, { basename, result, path }: { basename: string; result: WorkspaceResolvePayload | null; path: string }) {
    const directory = props.modelValue.find(item => item.id === id)
    if (!directory || directory.path !== path) return
    if (!result) {
        validated.delete(id)
        return
    }
    validated.set(id, { input: path, canonical: result.resolved.path })
    if (!directory.name.trim() && basename) update(id, { name: basename.slice(0, 100) })
}
</script>

<template>
    <section ref="sectionRef" class="min-w-0 flex flex-col gap-2" :aria-label="t('additionalDirectories.title')">
        <div class="flex items-center justify-between gap-2">
            <h4 class="text-sm font-medium">{{ t('additionalDirectories.title') }}</h4>
        </div>
        <p class="text-xs text-base-content/60">{{ t('additionalDirectories.description') }}</p>
        <div class="divide-y divide-base-300/70 border border-base-300 rounded-lg overflow-hidden min-w-0">
            <fieldset v-for="(directory, index) in modelValue" :key="directory.id"
                class="min-w-0 px-3" :disabled="disabled"
                :aria-label="t('additionalDirectories.row', { n: index + 1 })">
                <div class="flex items-center gap-1 min-w-0 py-1">
                    <button type="button" class="min-h-11 min-w-0 flex-1 flex items-center gap-2 text-left select-none rounded-md hover:bg-base-200/60"
                        :aria-label="t('additionalDirectories.edit', { n: index + 1 })"
                        :aria-expanded="expandedId === directory.id" :aria-controls="'additional-editor-' + directory.id"
                        @click="toggleEdit(directory.id)">
                        <span class="min-w-0 flex-1 py-1.5">
                            <span class="block text-sm font-medium truncate">{{ directory.name || t('additionalDirectories.untitled') }}</span>
                            <span class="block text-xs text-base-content/60 truncate font-mono" :title="directory.path">{{ directory.path || t('additionalDirectories.noPath') }}</span>
                            <span v-if="expandedId !== directory.id && directoryIssue(directory)" class="block text-xs text-error break-words" role="alert">{{ directoryIssue(directory) }}</span>
                        </span>
                        <ChevronDownIcon v-if="expandedId === directory.id" class="w-4 h-4 shrink-0 text-base-content/55 rotate-180" />
                        <PencilIcon v-else class="w-4 h-4 shrink-0 text-base-content/55" />
                    </button>
                    <button type="button" class="btn btn-ghost btn-sm btn-square text-base-content/60 hover:text-error select-none shrink-0"
                        :aria-label="t('additionalDirectories.remove', { n: index + 1 })" @click="remove(directory.id)">
                        <TrashIcon class="w-4 h-4" />
                    </button>
                </div>

                <!-- Only mount the chosen directory's validation/picker. Other
                     rows keep their draft and completed validation when folded. -->
                <div v-if="expandedId === directory.id" :id="'additional-editor-' + directory.id" class="min-w-0 flex flex-col gap-2 pt-1 pb-3">
                    <label class="min-w-0 flex flex-col gap-1">
                        <span class="text-xs font-medium text-base-content/70">{{ t('additionalDirectories.name') }}</span>
                        <input :value="directory.name" type="text" class="input input-bordered input-sm w-full"
                            maxlength="100" :placeholder="t('additionalDirectories.namePlaceholder')"
                            @input="update(directory.id, { name: ($event.target as HTMLInputElement).value })" />
                    </label>
                    <p v-if="duplicateNames.has(directory.id)" class="text-xs text-error" role="alert">{{ t('additionalDirectories.duplicateName') }}</p>
                    <WorkspacePathField :model-value="directory.path" :agent-id="agentId" additional
                        :input-id="'additional-directory-' + directory.id" :label="t('additionalDirectories.path')"
                        :disabled="disabled" @update:model-value="update(directory.id, { path: $event })"
                        @validated="onValidated(directory.id, $event)" />
                    <p v-if="directory.path && !validPath(directory.path)" class="text-xs text-error">{{ t('additionalDirectories.absolute') }}</p>
                    <p v-else-if="duplicates.has(directory.id)" class="text-xs text-error" role="alert">{{ t('additionalDirectories.duplicate') }}</p>
                </div>
            </fieldset>
            <button type="button" class="w-full min-h-11 px-3 py-2 flex items-center gap-2 text-sm font-medium text-primary hover:bg-base-200/60 text-left select-none disabled:opacity-50"
                :disabled="disabled || modelValue.length >= MAX_ROOTS" @click="add">
                <PlusIcon class="w-5 h-5 shrink-0" />{{ t('additionalDirectories.add') }}
            </button>
        </div>
    </section>
</template>
