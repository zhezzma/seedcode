<script setup lang="ts">
/**
 * 通用扩展独立页面路由宿主（/ext/:extId/:viewId）。
 *
 * 静态预注册在 vue-router 中，解决桌面端冷启动 1~5s 窗口、冷刷新、Android 切后台
 * >60s reload() 与切网关时动态路由尚未就绪导致的白屏问题。
 */
import { computed, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
    manifestError,
    manifestRefreshing,
    refreshExtensionUiManifest,
} from '../composables/extensions/extension-runtime'
import { findExtensionViewById, manifestLoaded } from '../extensions/extension-registry'
import { resolveLocalizedLabel } from '../extensions/types'
import { useUiSettingsStore } from '../stores/setting'
import { useChatState } from '../composables/useChatState'
import ViewHeader from '../components/ViewHeader.vue'
import ExtensionViewHost from '../components/extensions/ExtensionViewHost.vue'
import { NEW_SESSION_PATH } from '../utils/route-helpers'

const route = useRoute()
const router = useRouter()
const configStore = useUiSettingsStore()
const chatState = useChatState()

const retrying = ref(false)

const ROUTABLE_SLOTS = new Set(['sidebar-page', 'create-action'])

const extId = computed(() => String(route.params.extId ?? ''))
const viewId = computed(() => String(route.params.viewId ?? ''))
const entry = computed(() => {
    const found = findExtensionViewById(extId.value, viewId.value)
    if (!found || found.mode !== 'bundle' || !ROUTABLE_SLOTS.has(found.slot)) return undefined
    return found
})
const ready = computed(() => Boolean(entry.value) || manifestLoaded.value)
const pageTitle = computed(() =>
    entry.value
        ? resolveLocalizedLabel(entry.value.label, configStore.language || 'zh-CN', entry.value.id)
        : '',
)

async function retryLoad() {
    retrying.value = true
    try {
        await refreshExtensionUiManifest(chatState.agentsSelectedId || undefined, { forceGlobal: true })
    } finally {
        retrying.value = false
    }
}

watch(
    () => [extId.value, viewId.value, entry.value, manifestLoaded.value, manifestRefreshing.value, manifestError.value],
    () => {
        if (manifestRefreshing.value) return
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
                <div id="seed-ext-route-actions" class="flex items-center gap-3"></div>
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
            :view-props="{ routeQuery: route.query }"
            class="flex-1 min-h-0 flex flex-col"
        />
    </div>
</template>
