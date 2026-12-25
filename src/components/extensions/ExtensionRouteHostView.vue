<script setup lang="ts">
/**
 * 通用扩展独立页面路由宿主（/ext/:extId/:viewId）。
 *
 * 静态预注册在 vue-router 中，解决桌面端冷启动 1~5s 窗口、冷刷新、Android 切后台
 * >60s reload() 与切网关时动态路由尚未就绪导致的白屏问题。
 */
import { computed, ref, shallowRef, watch } from 'vue'
import { useRouter, type LocationQuery } from 'vue-router'
import {
    manifestError,
    manifestRefreshing,
    refreshExtensionUiManifest,
} from '../../composables/extensions/extension-runtime'
import { findExtensionViewById, manifestLoaded } from '../../extensions/extension-registry'
import { resolveLocalizedLabel } from '../../extensions/types'
import { useUiSettingsStore } from '../../stores/setting'
import { useChatState } from '../../composables/useChatState'
import ViewHeader from '../ViewHeader.vue'
import ExtensionViewHost from './ExtensionViewHost.vue'
import { NEW_SESSION_PATH } from '../../utils/route-helpers'

const props = defineProps<{
    extId: string
    viewId: string
    path: string
    query: LocationQuery
    routeActive: boolean
    headerTarget: string
}>()
const router = useRouter()
const configStore = useUiSettingsStore()
const chatState = useChatState()

const retrying = ref(false)

const ROUTABLE_SLOTS = new Set(['sidebar-page', 'create-action', 'page'])

const extId = computed(() => props.extId)
const viewId = computed(() => props.viewId)
const entry = computed(() => {
    const found = findExtensionViewById(extId.value, viewId.value)
    if (!found || found.mode !== 'bundle' || !ROUTABLE_SLOTS.has(found.slot)) return undefined
    return found
})
const ready = computed(() => Boolean(entry.value) || manifestLoaded.value)
const normalizedQuery = computed<Record<string, string>>(() => {
    const q: Record<string, string> = {}
    for (const [k, v] of Object.entries(props.query)) {
        if (typeof v === 'string') q[k] = v
        else if (Array.isArray(v) && typeof v[0] === 'string') q[k] = v[0]
    }
    return q
})
const canonicalQueryKey = computed(() =>
    Object.keys(normalizedQuery.value)
        .sort()
        .map((k) => `${k}=${normalizedQuery.value[k]}`)
        .join('&'),
)
// Bind dynamic titles to current route path, canonical query, and bundle hash (ignore #fragment changes).
const titleContextKey = computed(() => `${props.path}\0${canonicalQueryKey.value}\0${entry.value?.hash ?? ''}`)
const dynamicTitle = shallowRef<{ key: string; text: string } | null>(null)
const pageTitle = computed(() => {
    if (dynamicTitle.value?.key === titleContextKey.value && dynamicTitle.value.text) return dynamicTitle.value.text
    return entry.value
        ? resolveLocalizedLabel(entry.value.label, configStore.language || 'zh-CN', entry.value.id)
        : ''
})
const routeViewProps = computed(() => {
    const key = titleContextKey.value
    return {
        routeQuery: entry.value?.slot === 'page' ? normalizedQuery.value : props.query,
        routeActive: props.routeActive,
        headerTarget: '#' + props.headerTarget,
        setTitle: (title: string) => {
            if (key !== titleContextKey.value) return
            dynamicTitle.value = { key, text: typeof title === 'string' ? title.trim() : '' }
        },
    }
})

const isForeground = () => props.routeActive

async function retryLoad() {
    retrying.value = true
    try {
        await refreshExtensionUiManifest(chatState.agentsSelectedId || undefined, { forceGlobal: true })
    } finally {
        retrying.value = false
    }
}

watch(
    () => [props.routeActive, extId.value, viewId.value, entry.value, manifestLoaded.value, manifestRefreshing.value, manifestError.value],
    () => {
        if (!props.routeActive || manifestRefreshing.value) return
        if (manifestLoaded.value && !entry.value && !manifestError.value) {
            void router.replace(NEW_SESSION_PATH)
        }
    },
    { immediate: true },
)
</script>

<template>
    <div class="h-full w-full flex flex-col min-h-0" :data-seed-ext-scope="extId">
        <ViewHeader v-if="ready && entry" :title="pageTitle" is-main-page wc-pad>
            <template #actions>
                <div :id="routeActive ? 'seed-ext-route-actions' : undefined" class="flex items-center gap-3">
                    <div :id="headerTarget" class="flex items-center gap-3"></div>
                </div>
            </template>
        </ViewHeader>
        <div v-if="!ready || (!entry && manifestRefreshing)" class="flex-1 flex items-center justify-center">
            <span class="loading loading-spinner loading-lg text-primary"></span>
        </div>
        <div v-else-if="!entry && manifestError" class="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-center">
            <p class="text-sm text-base-content/70">{{ manifestError }}</p>
            <button class="btn btn-sm btn-primary" :disabled="retrying" @click="retryLoad">
                <span v-if="retrying" class="loading loading-spinner loading-xs"></span>
                <span>{{ $t('common.retry') }}</span>
            </button>
        </div>
        <ExtensionViewHost
            v-else-if="entry"
            :key="`${entry.extensionId}:${entry.id}:${entry.hash ?? ''}`"
            :entry="entry"
            :view-props="routeViewProps"
            :is-foreground="isForeground"
            class="flex-1 min-h-0 flex flex-col"
        />
    </div>
</template>
