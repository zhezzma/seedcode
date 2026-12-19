<script setup lang="ts">
/**
 * 扩展中心（Extension Hub）：
 * - 已安装页签（?tab=installed）：按 system / official / community / local 四段分组（空段隐藏），
 *   展示版本、分类徽标、iconSvg、社区 star 与仓库链接，提供热启停、面板、说明、设置与卸载入口。
 * - 市场页签（?tab=market）：内存即时搜索、直装弹窗（npm / GitHub / 本地 .tgz 统一 preview -> confirm -> install）、
 *   源设置弹窗（GET/PUT /api/extensions/market/config）、8 分类折叠分组与严格 6 态按钮优先级。
 */
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import {
    PuzzlePieceIcon,
    AdjustmentsHorizontalIcon,
    InformationCircleIcon,
    TrashIcon,
    ArrowPathIcon,
    Cog6ToothIcon,
    MagnifyingGlassIcon,
    ArrowTopRightOnSquareIcon,
    StarIcon,
    PlusIcon,
    ExclamationTriangleIcon,
    ChevronDownIcon,
    ChevronUpIcon,
    XMarkIcon,
} from '@heroicons/vue/24/outline'
import ViewHeader from '../components/ViewHeader.vue'
import ExtensionUsageModal from '../components/extensions/ExtensionUsageModal.vue'
import ExtensionPanelModal from '../components/extensions/ExtensionPanelModal.vue'
import { apiGet, apiPost, apiPut, apiUpload } from '../composables/api-client'
import { useToast } from '../composables/useToast'
import { useConfirm } from '../composables/useConfirm'
import { openExternalLink } from '../utils/external-link'
import { evictExtensionModuleCache } from '../extensions/bundle-cache'
import { manifestVersion } from '../extensions/extension-runtime'
import { sanitizeExtensionSvg } from '../extensions/extension-guards'
import { hasOpenNativeDialog } from '../extensions/host-capabilities'
import { resolveLocalizedLabel, type ExtensionPanelSummary } from '../extensions/types'

type ExtensionTab = 'installed' | 'market'
type CanonicalSource = 'system' | 'official' | 'community' | 'local'
type ExtensionCategory =
    | 'coding'
    | 'productivity'
    | 'media'
    | 'channels'
    | 'integrations'
    | 'memory'
    | 'security'
    | 'utilities'

interface ExtensionItem {
    id: string
    name: string
    description: string
    version?: string
    category?: string
    iconSvg?: string
    enabled: boolean
    settingsViewId?: string
    hasUsage: boolean
    panels: ExtensionPanelSummary[]
    source: CanonicalSource
    repo?: string
    uninstallable: boolean
}

interface ExtensionViewItem extends ExtensionItem {
    repoUrl: string | null
}

type MarketButtonState = 'builtin' | 'conflict' | 'incompatible' | 'hasUpdate' | 'installed' | 'install'

interface MarketExtensionCard {
    id: string
    name: string
    description?: string
    category?: string
    iconSvg?: string
    source: 'official' | 'community'
    repo?: string
    stars?: number
    builtin: boolean
    installed: boolean
    installedVersion?: string
    defaultVersion: string
    compatible: boolean
    incompatibleReason?: string
    hasUpdate: boolean
    conflict: boolean
    conflictReason?: string
}

interface MarketViewCard extends MarketExtensionCard {
    buttonState: MarketButtonState
    repoUrl: string | null
    searchText: string
}

interface MarketResponse {
    extensions: MarketExtensionCard[]
}

interface MarketConfigResponse {
    extensionHubIndexUrl: string | null
    npmRegistry: string | null
    effectiveIndexUrl: string
    effectiveNpmRegistry: string
}

interface ExpectedInstallLock {
    id: string
    version: string
    integrity?: string
}

interface InstallPreviewResult {
    id: string
    name: string
    version: string
    description?: string
    source: CanonicalSource
    repo?: string
    compatible: boolean
    incompatibleReason?: string
    conflict: boolean
    conflictReason?: string
    expected: ExpectedInstallLock
    install: Record<string, unknown>
    hasPublicRoutes: boolean
    hasViews: boolean
}

const SOURCE_ORDER: readonly CanonicalSource[] = ['system', 'official', 'community', 'local']
const CATEGORY_ORDER: readonly ExtensionCategory[] = [
    'coding',
    'productivity',
    'media',
    'channels',
    'integrations',
    'memory',
    'security',
    'utilities',
]
const CATEGORY_COLLAPSE_LIMIT = 6
const MAX_ARCHIVE_BYTES = 15 * 1024 * 1024
const ARCHIVE_NAME_RE = /\.(tgz|tar\.gz)$/i

const route = useRoute()
const router = useRouter()
const { t, locale } = useI18n()
const toast = useToast()
const { confirm } = useConfirm()

// ==================== Tab Routing ====================

const activeTab = computed<ExtensionTab>(() => (route.query.tab === 'market' ? 'market' : 'installed'))

function switchTab(tab: ExtensionTab) {
    if (activeTab.value === tab) return
    void router.replace({ query: { ...route.query, tab } })
}

// ==================== Helpers ====================

function sourceSectionLabel(source: CanonicalSource): string {
    switch (source) {
        case 'system': return t('extensions.sourceSystem')
        case 'official': return t('extensions.sourceOfficial')
        case 'community': return t('extensions.sourceCommunity')
        case 'local': return t('extensions.sourceLocal')
    }
}

function sourceBadgeLabel(source: CanonicalSource): string {
    switch (source) {
        case 'system': return t('extensions.sourceBadgeSystem')
        case 'official': return t('extensions.sourceBadgeOfficial')
        case 'community': return t('extensions.sourceBadgeCommunity')
        case 'local': return t('extensions.sourceBadgeLocal')
    }
}

function sourceBadgeClass(source: CanonicalSource): string {
    switch (source) {
        case 'system': return 'badge-neutral'
        case 'official': return 'badge-primary'
        case 'community': return 'badge-accent'
        case 'local': return 'badge-warning'
    }
}

function categoryLabel(category?: string): string {
    switch (category) {
        case 'coding': return t('extensions.categoryCoding')
        case 'productivity': return t('extensions.categoryProductivity')
        case 'media': return t('extensions.categoryMedia')
        case 'channels': return t('extensions.categoryChannels')
        case 'integrations': return t('extensions.categoryIntegrations')
        case 'memory': return t('extensions.categoryMemory')
        case 'security': return t('extensions.categorySecurity')
        case 'utilities': return t('extensions.categoryUtilities')
        default: return category || t('extensions.categoryUtilities')
    }
}

function normalizeCategory(category?: string): ExtensionCategory {
    if (category && (CATEGORY_ORDER as readonly string[]).includes(category)) {
        return category as ExtensionCategory
    }
    return 'utilities'
}

function repoHref(repo?: string): string | null {
    if (!repo) return null
    const trimmed = repo.trim()
    if (!trimmed) return null
    if (/^https?:\/\//i.test(trimmed)) return trimmed
    if (/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(trimmed)) {
        return `https://github.com/${trimmed}`
    }
    return null
}

function errorMessage(e: unknown): string {
    if (e instanceof Error && e.message) return e.message
    return String(e)
}

function panelTitle(panel: ExtensionPanelSummary): string {
    return resolveLocalizedLabel(panel.label, locale.value, t('extensions.panel'))
}

// ==================== Installed State ====================

const extensions = ref<ExtensionViewItem[]>([])
const loading = ref(false)
const loadError = ref('')
const togglingIds = reactive(new Set<string>())
const uninstallingIds = reactive(new Set<string>())
const installingIds = reactive(new Set<string>())
const refreshingMarket = ref(false)

/** 覆盖全部变更/刷新态：期间到达的 manifestVersion 递增先记脏，结束后补刷一次静默列表 */
let pendingReload = false

// 弹层仅存 extensionId，通过 computed 派生最新对象，避免热更新/禁用后持陈旧快照
const usageTargetId = ref<string | null>(null)
const panelTargetState = ref<{ extensionId: string; viewId: string } | null>(null)

const usageTarget = computed(() =>
    usageTargetId.value ? (extensions.value.find((e) => e.id === usageTargetId.value) ?? null) : null,
)
const panelTarget = computed(() => {
    if (!panelTargetState.value) return null
    const item = extensions.value.find((e) => e.id === panelTargetState.value!.extensionId)
    return item ? { item, viewId: panelTargetState.value.viewId } : null
})

watch(extensions, () => {
    if (panelTargetState.value) {
        const item = extensions.value.find((e) => e.id === panelTargetState.value!.extensionId)
        if (!item || !item.enabled) panelTargetState.value = null
    }
    if (usageTargetId.value) {
        const item = extensions.value.find((e) => e.id === usageTargetId.value)
        // usageTarget 仅在扩展被移除（!item）时关闭；禁用态仍允许查看使用说明
        if (!item) usageTargetId.value = null
    }
})

const groupedInstalled = computed(() => {
    const buckets: Record<CanonicalSource, ExtensionViewItem[]> = {
        system: [],
        official: [],
        community: [],
        local: [],
    }
    for (const item of extensions.value) {
        buckets[item.source].push(item)
    }
    return SOURCE_ORDER
        .filter((source) => buckets[source].length > 0)
        .map((source) => ({ source, items: buckets[source] }))
})

function isAnyMutationBusy(): boolean {
    return (
        loading.value ||
        togglingIds.size > 0 ||
        uninstallingIds.size > 0 ||
        installingIds.size > 0 ||
        refreshingMarket.value ||
        directInstalling.value
    )
}

function flushPendingReload() {
    if (pendingReload && !isAnyMutationBusy()) {
        pendingReload = false
        void loadExtensions({ silent: true })
        if (marketLoaded.value) {
            void loadMarket({ silent: true })
        }
    }
}

let loadExtensionsSeq = 0
let foregroundExtensionsLoads = 0

async function loadExtensions(opts?: { silent?: boolean }) {
    pendingReload = false
    const seq = ++loadExtensionsSeq
    if (!opts?.silent) {
        foregroundExtensionsLoads += 1
        loading.value = true
        loadError.value = ''
    }
    try {
        const raw = await apiGet<ExtensionItem[]>('/api/extensions', Boolean(opts?.silent))
        if (seq !== loadExtensionsSeq) return
        extensions.value = (raw ?? []).map((e) => ({
            ...e,
            iconSvg: sanitizeExtensionSvg(e.iconSvg),
            repoUrl: repoHref(e.repo),
            panels: (e.panels ?? []).map((p) => ({
                ...p,
                iconSvg: sanitizeExtensionSvg(p.iconSvg),
            })),
        }))
        loadError.value = ''
    } catch (e) {
        if (seq !== loadExtensionsSeq) return
        if (!opts?.silent) {
            loadError.value = errorMessage(e)
        }
    } finally {
        if (!opts?.silent) {
            foregroundExtensionsLoads = Math.max(0, foregroundExtensionsLoads - 1)
            if (foregroundExtensionsLoads === 0) loading.value = false
        }
        if (seq === loadExtensionsSeq) {
            flushPendingReload()
        }
    }
}

async function toggleExtension(item: ExtensionViewItem) {
    if (togglingIds.has(item.id) || uninstallingIds.has(item.id)) return
    togglingIds.add(item.id)
    const prev = item.enabled
    const next = !prev
    item.enabled = next
    try {
        await apiPost(`/api/extensions/${encodeURIComponent(item.id)}/${next ? 'enable' : 'disable'}`, undefined, true)
        await loadExtensions({ silent: true })
    } catch (e) {
        item.enabled = prev
        toast.error(errorMessage(e), 5000)
        await loadExtensions({ silent: true })
    } finally {
        togglingIds.delete(item.id)
        flushPendingReload()
    }
}

async function uninstallExtension(item: ExtensionViewItem) {
    if (!item.uninstallable || uninstallingIds.has(item.id) || togglingIds.has(item.id)) return
    const ok = await confirm(
        t('extensions.uninstallConfirm', { name: item.name }),
        t('extensions.uninstallTitle'),
        { danger: true, confirmText: t('extensions.uninstall'), cancelText: t('extensions.cancel') },
    )
    if (!ok) return
    if (!extensions.value.some((e) => e.id === item.id)) return
    if (uninstallingIds.has(item.id) || togglingIds.has(item.id)) return
    uninstallingIds.add(item.id)
    try {
        await apiPost(`/api/extensions/${encodeURIComponent(item.id)}/uninstall`, undefined, true)
        evictExtensionModuleCache(item.id, { includeMemory: true })
        toast.success(t('extensions.uninstallSuccess', { name: item.name }))
        await Promise.all([
            loadExtensions({ silent: true }),
            marketLoaded.value ? loadMarket({ silent: true }) : Promise.resolve(),
        ])
    } catch (e) {
        toast.error(errorMessage(e), 5000)
        await loadExtensions({ silent: true })
    } finally {
        uninstallingIds.delete(item.id)
        flushPendingReload()
    }
}

watch(manifestVersion, () => {
    if (isAnyMutationBusy()) {
        pendingReload = true
        return
    }
    void loadExtensions({ silent: true })
    if (marketLoaded.value) {
        void loadMarket({ silent: true })
    }
})

// ==================== Market State ====================

const marketCards = ref<MarketViewCard[]>([])
const marketLoaded = ref(false)
const marketLoading = ref(false)
const marketError = ref('')
const marketSearch = ref('')
const expandedCategories = reactive(new Set<string>())

let loadMarketSeq = 0
let foregroundMarketLoads = 0
let activeMarketRefreshes = 0

async function loadMarket(opts?: { refresh?: boolean; silent?: boolean }) {
    const seq = ++loadMarketSeq
    if (opts?.refresh) {
        activeMarketRefreshes += 1
        refreshingMarket.value = true
    }
    if (!opts?.silent) {
        foregroundMarketLoads += 1
        marketLoading.value = true
        marketError.value = ''
    }
    try {
        const query = opts?.refresh ? '?refresh=1' : ''
        const res = await apiGet<MarketResponse>(`/api/extensions/market${query}`, true)
        if (seq !== loadMarketSeq) return
        marketCards.value = (res?.extensions ?? []).map((card) => ({
            ...card,
            iconSvg: sanitizeExtensionSvg(card.iconSvg),
            repoUrl: repoHref(card.repo),
            buttonState: resolveMarketButtonState(card),
            searchText: [
                card.name,
                card.id,
                card.description ?? '',
                card.category ?? '',
                card.repo ?? '',
            ].join(' ').toLowerCase(),
        }))
        marketLoaded.value = true
        marketError.value = ''
    } catch (e) {
        if (seq !== loadMarketSeq) return
        if (!opts?.silent) {
            marketError.value = errorMessage(e)
        } else {
            toast.error(errorMessage(e), 5000)
        }
    } finally {
        if (!opts?.silent) {
            foregroundMarketLoads = Math.max(0, foregroundMarketLoads - 1)
            if (foregroundMarketLoads === 0) marketLoading.value = false
        }
        if (opts?.refresh) {
            activeMarketRefreshes = Math.max(0, activeMarketRefreshes - 1)
            if (activeMarketRefreshes === 0) refreshingMarket.value = false
            flushPendingReload()
        }
    }
}

const hasMarketSearch = computed(() => marketSearch.value.trim().length > 0)

const filteredMarketCards = computed(() => {
    const q = marketSearch.value.trim().toLowerCase()
    if (!q) return marketCards.value
    return marketCards.value.filter((card) => card.searchText.includes(q))
})

const groupedMarket = computed(() => {
    const buckets: Record<ExtensionCategory, MarketViewCard[]> = {
        coding: [],
        productivity: [],
        media: [],
        channels: [],
        integrations: [],
        memory: [],
        security: [],
        utilities: [],
    }
    for (const card of filteredMarketCards.value) {
        buckets[normalizeCategory(card.category)].push(card)
    }
    return CATEGORY_ORDER
        .filter((category) => buckets[category].length > 0)
        .map((category) => {
            const all = buckets[category]
            const isExpanded = expandedCategories.has(category) || hasMarketSearch.value
            return {
                category,
                total: all.length,
                collapsed: !isExpanded && all.length > CATEGORY_COLLAPSE_LIMIT,
                items: isExpanded ? all : all.slice(0, CATEGORY_COLLAPSE_LIMIT),
            }
        })
})

function toggleCategoryExpand(category: string) {
    if (expandedCategories.has(category)) expandedCategories.delete(category)
    else expandedCategories.add(category)
}

/** 严格六态按钮优先级：builtin → conflict → !compatible → hasUpdate → installed → install */
function resolveMarketButtonState(card: MarketExtensionCard): MarketButtonState {
    if (card.builtin) return 'builtin'
    if (card.conflict) return 'conflict'
    if (!card.compatible) return 'incompatible'
    if (card.hasUpdate) return 'hasUpdate'
    if (card.installed) return 'installed'
    return 'install'
}

async function handleMarketAction(card: MarketViewCard) {
    const state = card.buttonState
    if (state !== 'install' && state !== 'hasUpdate') return
    if (installingIds.has(card.id)) return

    if (state === 'install' && card.source === 'community') {
        const ok = await confirm(
            t('extensions.confirmCommunityInstall', {
                name: card.name,
                source: sourceBadgeLabel(card.source),
            }),
            t('extensions.privilegeWarningTitle'),
            { danger: true, confirmText: t('extensions.confirmInstall'), cancelText: t('extensions.cancel') },
        )
        if (!ok || installingIds.has(card.id)) return
    }

    installingIds.add(card.id)
    try {
        await apiPost(
            `/api/extensions/market/${encodeURIComponent(card.id)}/install`,
            { version: card.defaultVersion },
            true,
        )
        toast.success(
            state === 'hasUpdate'
                ? t('extensions.updateSuccess', { name: card.name, version: card.defaultVersion })
                : t('extensions.installSuccess', { name: card.name, version: card.defaultVersion }),
        )
        await Promise.all([
            loadExtensions({ silent: true }),
            loadMarket({ silent: true }),
        ])
    } catch (e) {
        toast.error(errorMessage(e), 5000)
    } finally {
        installingIds.delete(card.id)
        flushPendingReload()
    }
}

// ==================== Source Settings Modal ====================

const showSourceSettings = ref(false)
const sourceSettingsLoading = ref(false)
const sourceSettingsLoadFailed = ref(false)
const sourceSettingsLoadError = ref('')
const sourceSettingsSaving = ref(false)
const indexUrlInput = ref('')
const npmRegistryInput = ref('')
const effectiveIndexPlaceholder = ref('')
const effectiveNpmPlaceholder = ref('')
let sourceSettingsLoadSeq = 0

function closeSourceSettings() {
    if (sourceSettingsSaving.value) return
    sourceSettingsLoadSeq += 1
    showSourceSettings.value = false
    sourceSettingsLoading.value = false
    sourceSettingsLoadFailed.value = false
    sourceSettingsLoadError.value = ''
}

async function openSourceSettings() {
    const seq = ++sourceSettingsLoadSeq
    showSourceSettings.value = true
    sourceSettingsLoading.value = true
    sourceSettingsLoadFailed.value = false
    sourceSettingsLoadError.value = ''
    indexUrlInput.value = ''
    npmRegistryInput.value = ''
    effectiveIndexPlaceholder.value = t('extensions.indexUrlPlaceholder')
    effectiveNpmPlaceholder.value = t('extensions.npmRegistryPlaceholder')
    try {
        const cfg = await apiGet<MarketConfigResponse>('/api/extensions/market/config', true)
        if (seq !== sourceSettingsLoadSeq) return
        indexUrlInput.value = cfg.extensionHubIndexUrl ?? ''
        npmRegistryInput.value = cfg.npmRegistry ?? ''
        effectiveIndexPlaceholder.value = cfg.effectiveIndexUrl || t('extensions.indexUrlPlaceholder')
        effectiveNpmPlaceholder.value = cfg.effectiveNpmRegistry || t('extensions.npmRegistryPlaceholder')
    } catch (e) {
        if (seq !== sourceSettingsLoadSeq) return
        sourceSettingsLoadFailed.value = true
        sourceSettingsLoadError.value = errorMessage(e)
        toast.error(sourceSettingsLoadError.value, 5000)
    } finally {
        if (seq === sourceSettingsLoadSeq) {
            sourceSettingsLoading.value = false
        }
    }
}

async function saveSourceSettings() {
    if (sourceSettingsSaving.value || sourceSettingsLoading.value || sourceSettingsLoadFailed.value) return
    sourceSettingsSaving.value = true
    try {
        await apiPut(
            '/api/extensions/market/config',
            {
                extensionHubIndexUrl: indexUrlInput.value.trim() || null,
                npmRegistry: npmRegistryInput.value.trim() || null,
            },
            true,
        )
        toast.success(t('extensions.sourceSettingsSaved'))
        showSourceSettings.value = false
        void loadMarket({ refresh: true })
    } catch (e) {
        toast.error(errorMessage(e), 5000)
    } finally {
        sourceSettingsSaving.value = false
    }
}

// ==================== Direct Install Modal (npm / GitHub / .tgz) ====================

const showDirectInstall = ref(false)
const directSpec = ref('')
const localFileName = ref('')
const localFileBlob = ref<Blob | null>(null)
const localFileInputRef = ref<HTMLInputElement | null>(null)
const localFileReading = ref(false)
const directError = ref('')
const directPreviewing = ref(false)
const directInstalling = ref(false)
const directPreview = ref<InstallPreviewResult | null>(null)
let localFileReadSeq = 0
let directPreviewSeq = 0

function openDirectInstall() {
    directPreviewSeq += 1
    showDirectInstall.value = true
    directSpec.value = ''
    clearLocalFile()
    directError.value = ''
    directPreview.value = null
}

function closeDirectInstall() {
    if (directInstalling.value || directPreviewing.value || localFileReading.value) return
    directPreviewSeq += 1
    showDirectInstall.value = false
    directPreview.value = null
    clearLocalFile()
    directError.value = ''
}

function clearLocalFile() {
    localFileReadSeq += 1
    localFileReading.value = false
    localFileName.value = ''
    localFileBlob.value = null
    if (localFileInputRef.value) {
        localFileInputRef.value.value = ''
    }
}

async function onLocalFileChange(event: Event) {
    if (directPreviewing.value || directInstalling.value || localFileReading.value) return
    directError.value = ''
    directPreview.value = null
    const input = event.target as HTMLInputElement
    const file = input.files?.[0]
    if (!file) {
        clearLocalFile()
        return
    }
    if (!ARCHIVE_NAME_RE.test(file.name)) {
        clearLocalFile()
        directError.value = t('extensions.directInstallFileInvalidType')
        toast.error(directError.value)
        return
    }
    if (file.size > MAX_ARCHIVE_BYTES) {
        clearLocalFile()
        directError.value = t('extensions.directInstallFileTooLarge')
        toast.error(directError.value)
        return
    }
    const seq = ++localFileReadSeq
    localFileReading.value = true
    try {
        // 一次性快照为内存 Blob，供 preview 与 install 复用（规避 Chromium 懒 File NotReadableError）
        const buf = await file.arrayBuffer()
        if (seq !== localFileReadSeq || !showDirectInstall.value) return
        localFileBlob.value = new Blob([buf], { type: 'application/gzip' })
        localFileName.value = file.name
        directSpec.value = ''
    } catch {
        if (seq !== localFileReadSeq) return
        clearLocalFile()
        directError.value = t('extensions.directInstallFileReadError')
        toast.error(directError.value)
    } finally {
        if (seq === localFileReadSeq) {
            localFileReading.value = false
        }
    }
}

async function runDirectPreview() {
    if (directPreviewing.value || directInstalling.value || localFileReading.value) return
    directError.value = ''
    const hasFile = Boolean(localFileBlob.value)
    const spec = directSpec.value.trim()
    if (!hasFile && !spec) return

    const seq = ++directPreviewSeq
    directPreviewing.value = true
    try {
        let preview: InstallPreviewResult
        if (hasFile && localFileBlob.value) {
            const fd = new FormData()
            fd.append('file', localFileBlob.value, localFileName.value || 'extension.tgz')
            preview = await apiUpload<InstallPreviewResult>('/api/extensions/install/preview', fd, true)
        } else {
            preview = await apiPost<InstallPreviewResult>('/api/extensions/install/preview', { spec }, true)
        }
        if (seq !== directPreviewSeq) return
        directPreview.value = preview
    } catch (e) {
        if (seq !== directPreviewSeq) return
        directError.value = errorMessage(e)
        toast.error(directError.value, 5000)
    } finally {
        if (seq === directPreviewSeq) {
            directPreviewing.value = false
        }
    }
}

async function confirmDirectInstall() {
    const preview = directPreview.value
    if (!preview || !preview.compatible || preview.conflict || directInstalling.value) return
    directInstalling.value = true
    directError.value = ''
    try {
        let result: { id: string; version: string; updated: boolean }
        if (localFileBlob.value) {
            const fd = new FormData()
            fd.append('file', localFileBlob.value, localFileName.value || 'extension.tgz')
            fd.append('expected', JSON.stringify(preview.expected))
            result = await apiUpload('/api/extensions/install', fd, true)
        } else {
            result = await apiPost(
                '/api/extensions/install',
                {
                    install: preview.install,
                    ...(preview.repo ? { repo: preview.repo } : {}),
                    expected: preview.expected,
                },
                true,
            )
        }
        toast.success(
            result?.updated
                ? t('extensions.updateSuccess', { name: preview.name, version: preview.version })
                : t('extensions.installSuccess', { name: preview.name, version: preview.version }),
        )
        showDirectInstall.value = false
        directPreview.value = null
        clearLocalFile()
        await Promise.all([
            loadExtensions({ silent: true }),
            marketLoaded.value ? loadMarket({ silent: true }) : Promise.resolve(),
        ])
    } catch (e) {
        directError.value = errorMessage(e)
        toast.error(directError.value, 5000)
    } finally {
        directInstalling.value = false
        flushPendingReload()
    }
}

function handleModalEscape(e: KeyboardEvent) {
    if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || hasOpenNativeDialog()) return
    if (showDirectInstall.value) {
        e.preventDefault()
        e.stopImmediatePropagation()
        closeDirectInstall()
    } else if (showSourceSettings.value) {
        e.preventDefault()
        e.stopImmediatePropagation()
        closeSourceSettings()
    }
}

// ==================== Lifecycle ====================

watch(activeTab, (tab) => {
    if (tab === 'market' && !marketLoaded.value && !marketLoading.value) {
        void loadMarket()
    }
})

onMounted(() => {
    window.addEventListener('keydown', handleModalEscape)
    void loadExtensions()
    if (activeTab.value === 'market') {
        void loadMarket()
    }
})

onUnmounted(() => {
    window.removeEventListener('keydown', handleModalEscape)
})
</script>

<template>
    <div class="flex flex-col h-full">
        <ViewHeader :title="t('extensions.title')" wc-pad :is-main-page="true" />

        <div class="px-4 md:px-6 pt-3 border-b border-base-300 flex items-center justify-between gap-3 shrink-0">
            <div role="tablist" class="tabs tabs-bordered">
                <button
                    role="tab"
                    type="button"
                    class="tab tab-sm md:tab-md font-medium"
                    :class="{ 'tab-active text-primary': activeTab === 'installed' }"
                    @click="switchTab('installed')"
                >
                    {{ t('extensions.tabInstalled') }}
                    <span v-if="extensions.length > 0" class="badge badge-xs badge-ghost ml-1.5">{{ extensions.length }}</span>
                </button>
                <button
                    role="tab"
                    type="button"
                    class="tab tab-sm md:tab-md font-medium"
                    :class="{ 'tab-active text-primary': activeTab === 'market' }"
                    @click="switchTab('market')"
                >
                    {{ t('extensions.tabMarket') }}
                </button>
            </div>
        </div>

        <div class="flex-1 overflow-y-auto p-4 md:p-6">
            <!-- ==================== Installed Tab ==================== -->
            <template v-if="activeTab === 'installed'">
                <div v-if="loading" class="flex justify-center p-8">
                    <span class="loading loading-spinner loading-lg text-primary"></span>
                </div>

                <div v-else-if="loadError" class="alert alert-error">{{ loadError }}</div>

                <div v-else-if="extensions.length === 0" class="text-center py-12 text-base-content/50">
                    <PuzzlePieceIcon class="w-10 h-10 mx-auto mb-2 opacity-40" />
                    <p class="text-sm">{{ t('extensions.noExtensions') }}</p>
                </div>

                <div v-else class="space-y-8">
                    <section v-for="group in groupedInstalled" :key="group.source">
                        <div class="flex items-center gap-2 mb-3">
                            <h3 class="text-sm font-bold text-base-content/70 uppercase tracking-wider">
                                {{ sourceSectionLabel(group.source) }}
                            </h3>
                            <span class="badge badge-ghost badge-sm">{{ group.items.length }}</span>
                        </div>

                        <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                            <div
                                v-for="item in group.items"
                                :key="item.id"
                                class="card bg-base-200 shadow-sm border border-base-300 hover:border-primary transition-colors hover:shadow-md h-full"
                            >
                                <div class="card-body p-4 gap-2">
                                    <div class="flex items-start justify-between gap-2">
                                        <div class="flex items-center gap-2 min-w-0">
                                            <div
                                                class="w-2 h-2 rounded-full shrink-0"
                                                :class="item.enabled ? 'bg-success' : 'bg-base-content/30'"
                                            ></div>
                                            <span
                                                v-if="item.iconSvg"
                                                class="h-4 w-4 shrink-0 inline-flex items-center justify-center text-base-content/70 [&>svg]:h-4 [&>svg]:w-4"
                                                v-html="item.iconSvg"
                                            />
                                            <h4 class="font-bold text-base truncate">{{ item.name }}</h4>
                                            <span v-if="item.version" class="text-[11px] font-mono text-base-content/50 shrink-0">
                                                v{{ item.version }}
                                            </span>
                                        </div>
                                        <span class="badge badge-sm badge-outline shrink-0" :class="sourceBadgeClass(item.source)">
                                            {{ sourceBadgeLabel(item.source) }}
                                        </span>
                                    </div>

                                    <div class="flex items-center flex-wrap gap-1.5">
                                        <span v-if="item.category" class="badge badge-xs badge-ghost">
                                            {{ categoryLabel(item.category) }}
                                        </span>
                                        <button
                                            v-if="item.repoUrl"
                                            type="button"
                                            class="badge badge-xs badge-ghost gap-1 hover:text-primary cursor-pointer"
                                            @click="openExternalLink(item.repoUrl)"
                                        >
                                            {{ t('extensions.repoLink') }}
                                            <ArrowTopRightOnSquareIcon class="h-3 w-3" />
                                        </button>
                                    </div>

                                    <p class="text-xs text-base-content/60 line-clamp-2 min-h-8">{{ item.description || '—' }}</p>

                                    <div class="card-actions justify-end items-center pt-1 mt-auto">
                                        <template v-if="item.enabled">
                                            <button
                                                v-for="panel in item.panels"
                                                :key="panel.id"
                                                class="btn btn-ghost btn-sm btn-square"
                                                :title="panelTitle(panel)"
                                                @click="panelTargetState = { extensionId: item.id, viewId: panel.id }"
                                            >
                                                <span
                                                    v-if="panel.iconSvg"
                                                    class="h-5 w-5 inline-flex items-center justify-center [&>svg]:h-5 [&>svg]:w-5"
                                                    v-html="panel.iconSvg"
                                                />
                                                <PuzzlePieceIcon v-else class="h-5 w-5" />
                                            </button>
                                        </template>
                                        <button
                                            v-if="item.hasUsage"
                                            class="btn btn-ghost btn-sm btn-square"
                                            :title="t('extensions.usage')"
                                            @click="usageTargetId = item.id"
                                        >
                                            <InformationCircleIcon class="h-5 w-5" />
                                        </button>
                                        <button
                                            v-if="item.enabled && item.settingsViewId"
                                            class="btn btn-ghost btn-sm btn-square"
                                            :title="t('extensions.settings')"
                                            @click="panelTargetState = { extensionId: item.id, viewId: item.settingsViewId! }"
                                        >
                                            <AdjustmentsHorizontalIcon class="h-5 w-5" />
                                        </button>
                                        <button
                                            v-if="item.uninstallable"
                                            class="btn btn-ghost btn-sm btn-square text-base-content/50 hover:text-error"
                                            :title="t('extensions.uninstall')"
                                            :disabled="uninstallingIds.has(item.id) || togglingIds.has(item.id)"
                                            @click="uninstallExtension(item)"
                                        >
                                            <span v-if="uninstallingIds.has(item.id)" class="loading loading-spinner loading-xs"></span>
                                            <TrashIcon v-else class="h-4 w-4" />
                                        </button>
                                        <input
                                            type="checkbox"
                                            class="toggle toggle-primary toggle-sm"
                                            :checked="item.enabled"
                                            :disabled="togglingIds.has(item.id) || uninstallingIds.has(item.id)"
                                            @change="toggleExtension(item)"
                                        />
                                    </div>
                                </div>
                            </div>
                        </div>
                    </section>
                </div>
            </template>

            <!-- ==================== Market Tab ==================== -->
            <template v-else>
                <div class="flex flex-col sm:flex-row sm:items-center gap-2 mb-5">
                    <label class="input input-bordered input-sm flex items-center gap-2 flex-1 min-w-0">
                        <MagnifyingGlassIcon class="h-4 w-4 opacity-50 shrink-0" />
                        <input
                            v-model="marketSearch"
                            type="text"
                            class="grow bg-transparent outline-none"
                            :placeholder="t('extensions.searchPlaceholder')"
                        />
                        <button
                            v-if="marketSearch"
                            type="button"
                            class="btn btn-ghost btn-xs btn-circle"
                            @click="marketSearch = ''"
                        >
                            <XMarkIcon class="h-3.5 w-3.5" />
                        </button>
                    </label>
                    <div class="flex items-center gap-2 shrink-0 flex-wrap">
                        <button type="button" class="btn btn-primary btn-sm gap-1.5" @click="openDirectInstall">
                            <PlusIcon class="h-4 w-4" />
                            <span>{{ t('extensions.directInstall') }}</span>
                        </button>
                        <button type="button" class="btn btn-ghost btn-sm gap-1" @click="openSourceSettings">
                            <Cog6ToothIcon class="h-4 w-4" />
                            <span>{{ t('extensions.sourceSettings') }}</span>
                        </button>
                        <button
                            type="button"
                            class="btn btn-ghost btn-sm gap-1"
                            :disabled="marketLoading || refreshingMarket"
                            @click="loadMarket({ refresh: true })"
                        >
                            <ArrowPathIcon class="h-4 w-4" :class="{ 'animate-spin': refreshingMarket }" />
                            <span>{{ t('extensions.refresh') }}</span>
                        </button>
                    </div>
                </div>

                <div v-if="marketLoading && !marketLoaded" class="flex justify-center p-12">
                    <span class="loading loading-spinner loading-lg text-primary"></span>
                </div>

                <div v-else-if="marketError" class="flex flex-col items-center justify-center text-center py-16 px-4 gap-3">
                    <ExclamationTriangleIcon class="w-12 h-12 text-warning opacity-80" />
                    <h3 class="font-bold text-lg">{{ t('extensions.marketUnavailableTitle') }}</h3>
                    <p class="text-sm text-base-content/60 max-w-md">{{ t('extensions.marketUnavailableHint') }}</p>
                    <p class="text-xs font-mono text-error/80 max-w-lg break-words">{{ marketError }}</p>
                    <div class="flex items-center gap-2 mt-2">
                        <button
                            type="button"
                            class="btn btn-primary btn-sm gap-1.5"
                            :disabled="refreshingMarket"
                            @click="loadMarket({ refresh: true })"
                        >
                            <ArrowPathIcon class="h-4 w-4" :class="{ 'animate-spin': refreshingMarket }" />
                            {{ t('extensions.refresh') }}
                        </button>
                        <button type="button" class="btn btn-ghost btn-sm gap-1.5" @click="openSourceSettings">
                            <Cog6ToothIcon class="h-4 w-4" />
                            {{ t('extensions.sourceSettings') }}
                        </button>
                    </div>
                </div>

                <div v-else-if="groupedMarket.length === 0" class="text-center py-12 text-base-content/50">
                    <PuzzlePieceIcon class="w-10 h-10 mx-auto mb-2 opacity-40" />
                    <p class="text-sm">{{ t('extensions.noMarketResults') }}</p>
                </div>

                <div v-else class="space-y-8">
                    <section v-for="group in groupedMarket" :key="group.category">
                        <div class="flex items-center justify-between mb-3">
                            <div class="flex items-center gap-2">
                                <h3 class="text-sm font-bold text-base-content/70 uppercase tracking-wider">
                                    {{ categoryLabel(group.category) }}
                                </h3>
                                <span class="badge badge-ghost badge-sm">{{ group.total }}</span>
                            </div>
                            <button
                                v-if="group.total > CATEGORY_COLLAPSE_LIMIT && !hasMarketSearch"
                                type="button"
                                class="btn btn-ghost btn-xs gap-1"
                                @click="toggleCategoryExpand(group.category)"
                            >
                                <span>
                                    {{ group.collapsed ? t('extensions.showMore', { count: group.total }) : t('extensions.collapse') }}
                                </span>
                                <ChevronDownIcon v-if="group.collapsed" class="h-3.5 w-3.5" />
                                <ChevronUpIcon v-else class="h-3.5 w-3.5" />
                            </button>
                        </div>

                        <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                            <div
                                v-for="card in group.items"
                                :key="card.id"
                                class="card bg-base-200 shadow-sm border border-base-300 hover:border-primary/60 transition-colors h-full"
                            >
                                <div class="card-body p-4 gap-2">
                                    <div class="flex items-start justify-between gap-2">
                                        <div class="flex items-start gap-2 min-w-0">
                                            <span
                                                v-if="card.iconSvg"
                                                class="h-4 w-4 mt-1 shrink-0 inline-flex items-center justify-center text-base-content/70 [&>svg]:h-4 [&>svg]:w-4"
                                                v-html="card.iconSvg"
                                            />
                                            <div class="min-w-0">
                                                <h4 class="font-bold text-base truncate">{{ card.name }}</h4>
                                                <div class="flex items-center gap-1.5 text-[11px] font-mono text-base-content/50">
                                                    <span class="truncate">{{ card.id }}</span>
                                                    <span>·</span>
                                                    <span v-if="card.hasUpdate && card.installedVersion">
                                                        v{{ card.installedVersion }} → v{{ card.defaultVersion }}
                                                    </span>
                                                    <span v-else>v{{ card.defaultVersion }}</span>
                                                </div>
                                            </div>
                                        </div>
                                        <span class="badge badge-sm badge-outline shrink-0" :class="sourceBadgeClass(card.source)">
                                            {{ sourceBadgeLabel(card.source) }}
                                        </span>
                                    </div>

                                    <div class="flex items-center flex-wrap gap-1.5">
                                        <span v-if="card.stars !== undefined" class="badge badge-xs badge-ghost gap-1">
                                            <StarIcon class="h-3 w-3" />
                                            {{ card.stars }}
                                        </span>
                                        <button
                                            v-if="card.repoUrl"
                                            type="button"
                                            class="badge badge-xs badge-ghost gap-1 hover:text-primary cursor-pointer"
                                            @click="openExternalLink(card.repoUrl)"
                                        >
                                            {{ t('extensions.repoLink') }}
                                            <ArrowTopRightOnSquareIcon class="h-3 w-3" />
                                        </button>
                                    </div>

                                    <p class="text-xs text-base-content/60 line-clamp-2 min-h-8">{{ card.description || '—' }}</p>

                                    <p
                                        v-if="card.buttonState === 'conflict' && card.conflictReason"
                                        class="text-[11px] text-warning line-clamp-1"
                                        :title="card.conflictReason"
                                    >
                                        {{ card.conflictReason }}
                                    </p>
                                    <p
                                        v-else-if="card.buttonState === 'incompatible' && card.incompatibleReason"
                                        class="text-[11px] text-error line-clamp-1"
                                        :title="card.incompatibleReason"
                                    >
                                        {{ card.incompatibleReason }}
                                    </p>

                                    <div class="card-actions justify-end items-center pt-1 mt-auto">
                                        <button
                                            v-if="card.buttonState === 'builtin'"
                                            type="button"
                                            class="btn btn-sm btn-ghost"
                                            disabled
                                        >
                                            {{ t('extensions.btnBuiltin') }}
                                        </button>
                                        <button
                                            v-else-if="card.buttonState === 'conflict'"
                                            type="button"
                                            class="btn btn-sm btn-warning btn-outline"
                                            :title="card.conflictReason"
                                            disabled
                                        >
                                            {{ t('extensions.btnConflict') }}
                                        </button>
                                        <button
                                            v-else-if="card.buttonState === 'incompatible'"
                                            type="button"
                                            class="btn btn-sm btn-error btn-outline"
                                            :title="card.incompatibleReason"
                                            disabled
                                        >
                                            {{ t('extensions.btnIncompatible') }}
                                        </button>
                                        <button
                                            v-else-if="card.buttonState === 'hasUpdate'"
                                            type="button"
                                            class="btn btn-sm btn-primary"
                                            :disabled="installingIds.has(card.id)"
                                            @click="handleMarketAction(card)"
                                        >
                                            <span v-if="installingIds.has(card.id)" class="loading loading-spinner loading-xs"></span>
                                            {{ t('extensions.btnUpdate') }}
                                        </button>
                                        <button
                                            v-else-if="card.buttonState === 'installed'"
                                            type="button"
                                            class="btn btn-sm btn-ghost"
                                            disabled
                                        >
                                            {{ t('extensions.btnInstalled') }}
                                        </button>
                                        <button
                                            v-else
                                            type="button"
                                            class="btn btn-sm btn-primary btn-outline"
                                            :disabled="installingIds.has(card.id)"
                                            @click="handleMarketAction(card)"
                                        >
                                            <span v-if="installingIds.has(card.id)" class="loading loading-spinner loading-xs"></span>
                                            {{ t('extensions.btnInstall') }}
                                        </button>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </section>
                </div>
            </template>
        </div>

        <!-- ==================== Installed Extension Modals ==================== -->
        <ExtensionUsageModal
            v-if="usageTarget"
            :extension-id="usageTarget.id"
            :extension-name="usageTarget.name"
            @close="usageTargetId = null"
        />
        <ExtensionPanelModal
            v-if="panelTarget"
            :key="panelTarget.item.id + ':' + panelTarget.viewId"
            :extension-id="panelTarget.item.id"
            :extension-name="panelTarget.item.name"
            :view-id="panelTarget.viewId"
            @close="panelTargetState = null"
        />

        <!-- ==================== Source Settings Modal ==================== -->
        <div v-if="showSourceSettings" class="modal modal-open">
            <div class="modal-box max-w-lg">
                <h3 class="font-bold text-lg mb-4">{{ t('extensions.sourceSettingsTitle') }}</h3>

                <div v-if="sourceSettingsLoading" class="flex justify-center p-8">
                    <span class="loading loading-spinner"></span>
                </div>
                <div v-else-if="sourceSettingsLoadFailed" class="alert alert-error text-xs py-2">
                    <span>{{ sourceSettingsLoadError }}</span>
                </div>
                <div v-else class="space-y-4">
                    <p class="text-xs text-base-content/60">{{ t('extensions.sourceSettingsHint') }}</p>

                    <div class="form-control gap-1.5">
                        <div class="flex items-center justify-between">
                            <label class="text-xs font-medium">{{ t('extensions.indexUrlLabel') }}</label>
                            <button
                                v-if="indexUrlInput"
                                type="button"
                                class="btn btn-ghost btn-xs"
                                @click="indexUrlInput = ''"
                            >
                                {{ t('extensions.resetDefault') }}
                            </button>
                        </div>
                        <input
                            v-model="indexUrlInput"
                            type="text"
                            class="input input-bordered input-sm font-mono w-full"
                            :placeholder="effectiveIndexPlaceholder"
                        />
                    </div>

                    <div class="form-control gap-1.5">
                        <div class="flex items-center justify-between">
                            <label class="text-xs font-medium">{{ t('extensions.npmRegistryLabel') }}</label>
                            <button
                                v-if="npmRegistryInput"
                                type="button"
                                class="btn btn-ghost btn-xs"
                                @click="npmRegistryInput = ''"
                            >
                                {{ t('extensions.resetDefault') }}
                            </button>
                        </div>
                        <input
                            v-model="npmRegistryInput"
                            type="text"
                            class="input input-bordered input-sm font-mono w-full"
                            :placeholder="effectiveNpmPlaceholder"
                        />
                    </div>
                </div>

                <div class="modal-action">
                    <button
                        type="button"
                        class="btn btn-ghost"
                        :disabled="sourceSettingsSaving"
                        @click="closeSourceSettings"
                    >
                        {{ t('extensions.cancel') }}
                    </button>
                    <button
                        type="button"
                        class="btn btn-primary"
                        :disabled="sourceSettingsLoading || sourceSettingsSaving || sourceSettingsLoadFailed"
                        @click="saveSourceSettings"
                    >
                        <span v-if="sourceSettingsSaving" class="loading loading-spinner loading-xs"></span>
                        {{ t('extensions.save') }}
                    </button>
                </div>
            </div>
            <div class="modal-backdrop" @click="closeSourceSettings"></div>
        </div>

        <!-- ==================== Direct Install Modal ==================== -->
        <div v-if="showDirectInstall" class="modal modal-open">
            <div class="modal-box max-w-lg">
                <h3 class="font-bold text-lg mb-4">{{ t('extensions.directInstallTitle') }}</h3>

                <div v-show="!directPreview">
                    <div class="space-y-4">
                        <div class="form-control gap-1.5">
                            <label class="text-xs font-medium">{{ t('extensions.directInstallSpecLabel') }}</label>
                            <input
                                v-model="directSpec"
                                type="text"
                                class="input input-bordered input-sm font-mono w-full"
                                :placeholder="t('extensions.directInstallSpecPlaceholder')"
                                :disabled="Boolean(localFileBlob) || localFileReading || directPreviewing || directInstalling"
                                @keydown.enter="runDirectPreview"
                            />
                        </div>

                        <div class="divider text-xs text-base-content/50">{{ t('extensions.directInstallOrDivider') }}</div>

                        <div class="form-control gap-1.5">
                            <label class="text-xs font-medium">{{ t('extensions.directInstallFileLabel') }}</label>
                            <!-- 刻意省略裸后缀 accept 属性：避免 Tauri Android RustWebChromeClient.kt 越界闪退与 SAF 置灰 -->
                            <input
                                ref="localFileInputRef"
                                type="file"
                                class="file-input file-input-bordered file-input-sm w-full"
                                :disabled="localFileReading || directPreviewing || directInstalling"
                                @change="onLocalFileChange"
                            />
                            <div v-if="localFileName" class="flex items-center justify-between text-xs text-base-content/70">
                                <span class="font-mono truncate">{{ localFileName }}</span>
                                <button
                                    type="button"
                                    class="btn btn-ghost btn-xs"
                                    :disabled="localFileReading || directPreviewing || directInstalling"
                                    @click="clearLocalFile"
                                >
                                    {{ t('extensions.directInstallClearFile') }}
                                </button>
                            </div>
                        </div>

                        <div v-if="directError" class="alert alert-error text-xs py-2">{{ directError }}</div>
                    </div>

                    <div class="modal-action">
                        <button type="button" class="btn btn-ghost" :disabled="directPreviewing || localFileReading" @click="closeDirectInstall">
                            {{ t('extensions.cancel') }}
                        </button>
                        <button
                            type="button"
                            class="btn btn-primary"
                            :disabled="directPreviewing || localFileReading || (!directSpec.trim() && !localFileBlob)"
                            @click="runDirectPreview"
                        >
                            <span v-if="directPreviewing || localFileReading" class="loading loading-spinner loading-xs"></span>
                            {{ t('extensions.preview') }}
                        </button>
                    </div>
                </div>

                <div v-if="directPreview">
                    <div class="space-y-3">
                        <div class="rounded-box bg-base-200 border border-base-300 p-4 space-y-2">
                            <div class="flex items-start justify-between gap-2">
                                <div class="min-w-0">
                                    <h4 class="font-bold text-base truncate">{{ directPreview.name }}</h4>
                                    <p class="text-xs font-mono text-base-content/60">
                                        {{ directPreview.id }} · v{{ directPreview.version }}
                                    </p>
                                </div>
                                <span class="badge badge-sm badge-outline shrink-0" :class="sourceBadgeClass(directPreview.source)">
                                    {{ sourceBadgeLabel(directPreview.source) }}
                                </span>
                            </div>
                            <p v-if="directPreview.description" class="text-xs text-base-content/70">
                                {{ directPreview.description }}
                            </p>
                            <div class="flex flex-wrap gap-1.5">
                                <span v-if="directPreview.hasViews" class="badge badge-xs badge-ghost">
                                    {{ t('extensions.hasViewsBadge') }}
                                </span>
                                <span v-if="directPreview.hasPublicRoutes" class="badge badge-xs badge-warning">
                                    {{ t('extensions.hasPublicRoutesBadge') }}
                                </span>
                            </div>
                        </div>

                        <div v-if="directPreview.conflict" class="alert alert-warning text-xs py-2">
                            <span>{{ directPreview.conflictReason || t('extensions.btnConflict') }}</span>
                        </div>
                        <div v-else-if="!directPreview.compatible" class="alert alert-error text-xs py-2">
                            <span>{{ directPreview.incompatibleReason || t('extensions.btnIncompatible') }}</span>
                        </div>

                        <div
                            v-if="directPreview.source === 'community' || directPreview.source === 'local'"
                            class="alert alert-warning text-xs py-2 items-start"
                        >
                            <ExclamationTriangleIcon class="h-4 w-4 shrink-0 mt-0.5" />
                            <div>
                                <div class="font-bold">{{ t('extensions.privilegeWarningTitle') }}</div>
                                <div>{{ t('extensions.privilegeWarningBody') }}</div>
                            </div>
                        </div>

                        <div v-if="directError" class="alert alert-error text-xs py-2">{{ directError }}</div>
                    </div>

                    <div class="modal-action">
                        <button
                            type="button"
                            class="btn btn-ghost"
                            :disabled="directInstalling"
                            @click="directPreview = null; directError = ''"
                        >
                            {{ t('extensions.previewBack') }}
                        </button>
                        <button
                            type="button"
                            class="btn btn-primary"
                            :disabled="directInstalling || !directPreview.compatible || directPreview.conflict"
                            @click="confirmDirectInstall"
                        >
                            <span v-if="directInstalling" class="loading loading-spinner loading-xs"></span>
                            {{ t('extensions.confirmInstall') }}
                        </button>
                    </div>
                </div>
            </div>
            <div class="modal-backdrop" @click="closeDirectInstall"></div>
        </div>
    </div>
</template>
