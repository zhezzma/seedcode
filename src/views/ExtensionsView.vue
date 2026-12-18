<script setup lang="ts">
/**
 * 扩展管理页：列出服务端发现的全部扩展（全局 + 项目级），
 * 提供启用/禁用开关（乐观更新，失败回滚）、设置表单、说明文档与动态扩展面板入口。
 */
import { onMounted, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { PuzzlePieceIcon, AdjustmentsHorizontalIcon, InformationCircleIcon } from '@heroicons/vue/24/outline'
import ViewHeader from '../components/ViewHeader.vue'
import A2UIFormDialog from '../components/extensions/A2UIFormDialog.vue'
import ExtensionUsageModal from '../components/extensions/ExtensionUsageModal.vue'
import ExtensionPanelModal from '../components/extensions/ExtensionPanelModal.vue'
import { apiGet, apiPost } from '../composables/api-client'
import { useCommandState } from '../composables/useCommandState'
import { useChatState } from '../composables/useChatState'
import { manifestVersion, refreshExtensionUiManifest } from '../extensions/extension-runtime'
import { sanitizeExtensionSvg } from '../extensions/extension-guards'
import { resolveLocalizedLabel, type ExtensionPanelSummary } from '../extensions/types'

interface ExtensionItem {
    id: string
    name: string
    description: string
    enabled: boolean
    hasSettings: boolean
    hasUsage: boolean
    /** pi.views 中 slot === "extension-panel" 的面板摘要列表 */
    panels: ExtensionPanelSummary[]
    source: 'project' | 'global'
}

const { t, locale } = useI18n()

const extensions = ref<ExtensionItem[]>([])
const loading = ref(false)
const loadError = ref('')
const togglingIds = reactive(new Set<string>())
/** 已由自身 toggleExtension 消化过的 manifestVersion：防止 Vue 异步 flush watch 在 finally 清空 togglingIds 后重复拉取 /api/extensions */
let handledManifestVersion = manifestVersion.value

const settingsTarget = ref<ExtensionItem | null>(null)
const usageTarget = ref<ExtensionItem | null>(null)
const panelTarget = ref<{ item: ExtensionItem; viewId: string } | null>(null)

async function loadExtensions(opts?: { silent?: boolean }) {
    if (!opts?.silent) {
        loading.value = true
        loadError.value = ''
    }
    try {
        const raw = await apiGet<ExtensionItem[]>('/api/extensions', Boolean(opts?.silent))
        extensions.value = raw.map((e) => ({
            ...e,
            panels: (e.panels ?? []).map((p) => ({
                ...p,
                iconSvg: sanitizeExtensionSvg(p.iconSvg),
            })),
        }))
        loadError.value = ''
    } catch (e: any) {
        if (!opts?.silent) {
            loadError.value = e?.message || String(e)
        }
    } finally {
        if (!opts?.silent) {
            loading.value = false
        }
    }
}

async function toggleExtension(item: ExtensionItem) {
    if (togglingIds.has(item.id)) return
    togglingIds.add(item.id)
    const next = !item.enabled
    item.enabled = next
    const chatAgentId = useChatState().agentsSelectedId || useCommandState().currentAgentId.value || undefined
    try {
        await apiPost(`/api/extensions/${encodeURIComponent(item.id)}/${next ? 'enable' : 'disable'}`)
        void useCommandState().forceReload(chatAgentId)
        // 统一带 notifyOtherAgents: true，与服务端 WS extensions_ui_changed 触发的刷新走同一 in-flight 键合并去重
        await refreshExtensionUiManifest(chatAgentId, { forceGlobal: true, notifyOtherAgents: true })
        handledManifestVersion = manifestVersion.value
    } catch {
        // 服务端若仅后台 lifecycleSync 失败（500）可能已落盘配置，重新拉取列表以服务端真相为准
        await Promise.all([
            loadExtensions(),
            refreshExtensionUiManifest(chatAgentId, { forceGlobal: true }),
        ])
        handledManifestVersion = manifestVersion.value
    } finally {
        togglingIds.delete(item.id)
    }
}

watch(manifestVersion, (ver) => {
    if (ver <= handledManifestVersion) return
    handledManifestVersion = ver
    if (togglingIds.size === 0 && !loading.value) {
        void loadExtensions({ silent: true })
    }
})

function panelTitle(panel: ExtensionPanelSummary): string {
    return resolveLocalizedLabel(panel.label, locale.value, t('extensions.panel'))
}

onMounted(() => {
    void loadExtensions()
})
</script>

<template>
    <div class="flex flex-col h-full">
        <ViewHeader :title="t('extensions.title')" wc-pad :is-main-page="true" />

        <div class="flex-1 overflow-y-auto p-4 md:p-6">
            <p class="text-xs text-base-content/50 mb-4">{{ t('extensions.newSessionHint') }}</p>

            <div v-if="loading" class="flex justify-center p-8">
                <span class="loading loading-spinner loading-lg text-primary"></span>
            </div>

            <div v-else-if="loadError" class="alert alert-error">{{ loadError }}</div>

            <div v-else-if="extensions.length === 0" class="text-center py-8 text-base-content/50">
                <PuzzlePieceIcon class="w-10 h-10 mx-auto mb-2 opacity-40" />
                <p class="text-sm">{{ t('extensions.noExtensions') }}</p>
            </div>

            <div v-else class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                <div v-for="item in extensions" :key="item.id"
                    class="card bg-base-200 shadow-sm border border-base-300 hover:border-primary transition-colors hover:shadow-md h-full">
                    <div class="card-body p-4 gap-2">
                        <div class="flex items-center justify-between gap-2">
                            <div class="flex items-center gap-2 min-w-0">
                                <div class="w-2 h-2 rounded-full shrink-0"
                                    :class="item.enabled ? 'bg-success' : 'bg-base-content/30'"></div>
                                <h4 class="font-bold text-base truncate">{{ item.name }}</h4>
                            </div>
                            <span class="badge badge-sm badge-ghost shrink-0">
                                {{ item.source === 'project' ? t('extensions.sourceProject') : t('extensions.sourceGlobal') }}
                            </span>
                        </div>

                        <p class="text-xs text-base-content/50 line-clamp-2 min-h-8">{{ item.description || '—' }}</p>

                        <div class="card-actions justify-end items-center pt-1">
                            <template v-if="item.enabled">
                                <button v-for="panel in item.panels" :key="panel.id"
                                    class="btn btn-ghost btn-sm btn-square" :title="panelTitle(panel)"
                                    @click="panelTarget = { item, viewId: panel.id }">
                                    <span v-if="panel.iconSvg" class="h-5 w-5 inline-flex items-center justify-center [&>svg]:h-5 [&>svg]:w-5"
                                        v-html="panel.iconSvg" />
                                    <PuzzlePieceIcon v-else class="h-5 w-5" />
                                </button>
                            </template>
                            <button v-if="item.hasUsage" class="btn btn-ghost btn-sm btn-square"
                                :title="t('extensions.usage')" @click="usageTarget = item">
                                <InformationCircleIcon class="h-5 w-5" />
                            </button>
                            <button v-if="item.enabled && item.hasSettings" class="btn btn-ghost btn-sm btn-square"
                                :title="t('extensions.settings')" @click="settingsTarget = item">
                                <AdjustmentsHorizontalIcon class="h-5 w-5" />
                            </button>
                            <input type="checkbox" class="toggle toggle-primary toggle-sm" :checked="item.enabled"
                                :disabled="togglingIds.has(item.id)"
                                @change="toggleExtension(item)" />
                        </div>
                    </div>
                </div>
            </div>
        </div>

        <A2UIFormDialog v-if="settingsTarget"
            :title="t('extensions.settingsTitle', { name: settingsTarget.name })"
            :load-url="`/api/extensions/${encodeURIComponent(settingsTarget.id)}/settings`"
            :save-url="`/api/extensions/${encodeURIComponent(settingsTarget.id)}/settings`"
            @close="settingsTarget = null" />
        <ExtensionUsageModal v-if="usageTarget" :extension-id="usageTarget.id"
            :extension-name="usageTarget.name" @close="usageTarget = null" />
        <ExtensionPanelModal v-if="panelTarget" :key="panelTarget.item.id + ':' + panelTarget.viewId"
            :extension-id="panelTarget.item.id" :extension-name="panelTarget.item.name"
            :view-id="panelTarget.viewId" @close="panelTarget = null" />
    </div>
</template>
