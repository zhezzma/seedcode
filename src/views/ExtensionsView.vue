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
    PlusIcon,
    ExclamationTriangleIcon,
    CheckIcon,
    EllipsisVerticalIcon,
    XMarkIcon,
} from '@heroicons/vue/24/outline'
import ViewHeader from '../components/ViewHeader.vue'
import ExtensionUsageModal from '../components/extensions/ExtensionUsageModal.vue'
import ExtensionPanelModal from '../components/extensions/ExtensionPanelModal.vue'
import MarketExtensionRow from '../components/extensions/MarketExtensionRow.vue'
import type {
    MarketButtonState,
    MarketExtensionCard,
    MarketViewCard,
} from '../components/extensions/market-types'
import { apiGet, apiPost, apiPut, apiUpload } from '../composables/api-client'
import { useToast } from '../composables/useToast'
import { useConfirm } from '../composables/useConfirm'
import { openExternalLink } from '../utils/external-link'
import { evictExtensionModuleCache } from '../composables/extensions/bundle-cache'
import { manifestVersion } from '../composables/extensions/extension-runtime'
import { sanitizeExtensionSvg } from '../extensions/extension-guards'
import { hasOpenNativeDialog } from '../utils/dialog-registry'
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
const SERVER_ARCHIVE_PATH_RE = /^(?:[A-Za-z]:[\\/]|\/)/

const route = useRoute()
const router = useRouter()
const { t, locale } = useI18n()
const toast = useToast()
const { confirm } = useConfirm()

// ==================== Tab Routing ====================

const activeTab = computed<ExtensionTab>(() => (route.query.tab === 'market' ? 'market' : 'installed'))
const selectedCategory = computed<ExtensionCategory | null>(() => {
    const raw = route.query.category
    if (typeof raw === 'string' && (CATEGORY_ORDER as readonly string[]).includes(raw)) {
        return raw as ExtensionCategory
    }
    return null
})

function switchTab(tab: ExtensionTab) {
    if (activeTab.value === tab) return
    const { category: _category, ...rest } = route.query
    void router.replace({ query: { ...rest, tab } })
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

function categoryDescription(category: ExtensionCategory): string {
    switch (category) {
        case 'coding': return t('extensions.categoryDescCoding')
        case 'productivity': return t('extensions.categoryDescProductivity')
        case 'media': return t('extensions.categoryDescMedia')
        case 'channels': return t('extensions.categoryDescChannels')
        case 'integrations': return t('extensions.categoryDescIntegrations')
        case 'memory': return t('extensions.categoryDescMemory')
        case 'security': return t('extensions.categoryDescSecurity')
        case 'utilities': return t('extensions.categoryDescUtilities')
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
const installedSearch = ref('')
const loading = ref(false)
const loadError = ref('')
const togglingIds = reactive(new Set<string>())
const uninstallingIds = reactive(new Set<string>())
const installingIds = reactive(new Set<string>())
const refreshingMarket = ref(false)
const updatingAll = ref(false)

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
    const q = installedSearch.value.trim().toLowerCase()
    const buckets: Record<CanonicalSource, ExtensionViewItem[]> = {
        system: [],
        official: [],
        community: [],
        local: [],
    }
    for (const item of extensions.value) {
        if (q) {
            const haystack = [
                item.name,
                item.id,
                item.description,
                item.category ?? '',
                item.category ? categoryLabel(item.category) : '',
                item.repo ?? '',
                sourceBadgeLabel(item.source),
            ].join(' ').toLowerCase()
            if (!haystack.includes(q)) continue
        }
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
        updatingAll.value ||
        directInstalling.value
    )
}

/** 计算已安装列表的 (id, version, source) 签名：仅在安装/卸载/版本或来源变化时改变，纯 enabled 开关切换不变 */
function buildInstalledSignature(list: readonly Pick<ExtensionItem, 'id' | 'version' | 'source'>[]): string {
    return list
        .map((e) => `${e.id}\0${e.version ?? ''}\0${e.source ?? ''}`)
        .sort()
        .join('\n')
}

let loadExtensionsSeq = 0
let foregroundExtensionsLoads = 0
let extensionsLoaded = false
let initialLoadCompleted = false
let pendingMarketBaselineSync = false

function flushPendingReload() {
    if (pendingReload && !isAnyMutationBusy()) {
        const forceSyncMarket = pendingMarketBaselineSync
        pendingReload = false
        void loadExtensions({ silent: true, syncMarketOnChange: true, forceSyncMarket })
    }
}

async function loadExtensions(opts?: { silent?: boolean; syncMarketOnChange?: boolean; forceSyncMarket?: boolean }) {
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
        const prevLoaded = extensionsLoaded
        const prevSig = prevLoaded ? buildInstalledSignature(extensions.value) : ''
        const nextList: ExtensionViewItem[] = (raw ?? []).map((e) => ({
            ...e,
            iconSvg: sanitizeExtensionSvg(e.iconSvg),
            repoUrl: repoHref(e.repo),
            panels: (e.panels ?? []).map((p) => ({
                ...p,
                iconSvg: sanitizeExtensionSvg(p.iconSvg),
            })),
        }))
        extensions.value = nextList
        extensionsLoaded = true
        loadError.value = ''
        const shouldSyncMarket =
            (marketLoaded.value || loadMarketSeq > 0) &&
            (Boolean(opts?.forceSyncMarket) ||
                (Boolean(opts?.syncMarketOnChange) &&
                    (pendingMarketBaselineSync || !prevLoaded || buildInstalledSignature(nextList) !== prevSig)))
        if (shouldSyncMarket) {
            pendingMarketBaselineSync = false
            void loadMarket({ silent: true, quiet: true })
        }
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
            if (!initialLoadCompleted && extensionsLoaded) {
                initialLoadCompleted = true
            }
            flushPendingReload()
        }
    }
}

async function toggleExtension(item: ExtensionViewItem) {
    if (togglingIds.has(item.id) || uninstallingIds.has(item.id) || installingIds.has(item.id) || updatingAll.value) return
    togglingIds.add(item.id)
    const prev = item.enabled
    const next = !prev
    item.enabled = next
    try {
        await apiPost(`/api/extensions/${encodeURIComponent(item.id)}/${next ? 'enable' : 'disable'}`, undefined, true)
        await loadExtensions({ silent: true, syncMarketOnChange: true })
    } catch (e) {
        item.enabled = prev
        toast.error(errorMessage(e), 5000)
        await loadExtensions({ silent: true, syncMarketOnChange: true })
    } finally {
        togglingIds.delete(item.id)
        flushPendingReload()
    }
}

async function uninstallExtension(item: ExtensionViewItem) {
    if (!item.uninstallable || uninstallingIds.has(item.id) || togglingIds.has(item.id) || installingIds.has(item.id) || updatingAll.value) return
    const ok = await confirm(
        t('extensions.uninstallConfirm', { name: item.name }),
        t('extensions.uninstallTitle'),
        { danger: true, confirmText: t('extensions.uninstall'), cancelText: t('extensions.cancel') },
    )
    if (!ok) return
    if (!extensions.value.some((e) => e.id === item.id)) return
    if (uninstallingIds.has(item.id) || togglingIds.has(item.id) || installingIds.has(item.id) || updatingAll.value) return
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

watch(
    manifestVersion,
    () => {
        if (isAnyMutationBusy()) {
            pendingReload = true
            if (!initialLoadCompleted) {
                pendingMarketBaselineSync = true
            }
            return
        }
        void loadExtensions({ silent: true, syncMarketOnChange: true })
    },
    { flush: 'sync' },
)

// ==================== Market State ====================

const marketCards = ref<MarketViewCard[]>([])
const marketLoaded = ref(false)
const marketLoading = ref(false)
const marketError = ref('')
const marketSearch = ref('')
const scrollContainerRef = ref<HTMLElement | null>(null)
const showCategoryMenu = ref(false)
const categoryMenuRef = ref<HTMLElement | null>(null)
const showMarketActionsMenu = ref(false)
const marketActionsMenuRef = ref<HTMLElement | null>(null)
const showInstalledActionsMenu = ref(false)
const installedActionsMenuRef = ref<HTMLElement | null>(null)

let loadMarketSeq = 0
let foregroundMarketLoads = 0
let activeMarketRefreshes = 0

async function loadMarket(opts?: { refresh?: boolean; silent?: boolean; quiet?: boolean }): Promise<boolean> {
    const seq = ++loadMarketSeq
    pendingMarketBaselineSync = false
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
        if (seq !== loadMarketSeq) return false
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
        return true
    } catch (e) {
        if (seq !== loadMarketSeq) return false
        if (!opts?.silent) {
            marketError.value = errorMessage(e)
        } else if (!opts?.quiet) {
            toast.error(errorMessage(e), 5000)
        }
        return false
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

const marketCardById = computed(() => {
    const map = new Map<string, MarketViewCard>()
    for (const card of marketCards.value) {
        map.set(card.id, card)
    }
    return map
})

const updatableCards = computed<MarketViewCard[]>(() => {
    const result: MarketViewCard[] = []
    for (const ext of extensions.value) {
        const card = marketCardById.value.get(ext.id)
        if (card && card.buttonState === 'hasUpdate') {
            result.push(card)
        }
    }
    return result
})

async function checkInstalledUpdates() {
    if (marketLoading.value || refreshingMarket.value || updatingAll.value) return
    const ok = await loadMarket({ refresh: true, silent: true })
    if (ok && updatableCards.value.length === 0) {
        toast.info(t('extensions.allUpToDate'))
    }
}

async function updateAllExtensions() {
    if (updatingAll.value || refreshingMarket.value || updatableCards.value.length === 0) return
    const targets = [...updatableCards.value]
    updatingAll.value = true
    let succeeded = 0
    const failed: string[] = []
    try {
        for (const card of targets) {
            if (installingIds.has(card.id) || uninstallingIds.has(card.id) || togglingIds.has(card.id)) continue
            installingIds.add(card.id)
            try {
                await apiPost(
                    `/api/extensions/market/${encodeURIComponent(card.id)}/install`,
                    { version: card.defaultVersion },
                    true,
                )
                succeeded += 1
            } catch (e) {
                failed.push(`${card.name}: ${errorMessage(e)}`)
            } finally {
                installingIds.delete(card.id)
            }
        }
        await Promise.all([
            loadExtensions({ silent: true }),
            loadMarket({ silent: true }),
        ])
        if (failed.length === 0) {
            toast.success(t('extensions.updateAllSuccess', { count: succeeded }))
        } else if (succeeded > 0) {
            toast.warning(`${t('extensions.updateAllPartial', { succeeded, failed: failed.length })} — ${failed[0]}`, 6000)
        } else {
            toast.error(failed[0], 5000)
        }
    } finally {
        updatingAll.value = false
        flushPendingReload()
    }
}

const hasMarketSearch = computed(() => marketSearch.value.trim().length > 0)
const isMarketFiltered = computed(() => selectedCategory.value !== null || hasMarketSearch.value)

const marketBuckets = computed(() => {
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
    for (const card of marketCards.value) {
        buckets[normalizeCategory(card.category)].push(card)
    }
    return buckets
})

const availableCategories = computed<ExtensionCategory[]>(() =>
    CATEGORY_ORDER.filter((category) => marketBuckets.value[category].length > 0),
)

const filteredMarketCards = computed(() => {
    const cat = selectedCategory.value
    const q = marketSearch.value.trim().toLowerCase()
    const base = cat ? marketBuckets.value[cat] : marketCards.value
    if (!q) return base
    return base.filter((card) =>
        card.searchText.includes(q) || categoryLabel(card.category).toLowerCase().includes(q),
    )
})

const groupedMarket = computed(() =>
    CATEGORY_ORDER
        .filter((category) => marketBuckets.value[category].length > 0)
        .map((category) => {
            const all = marketBuckets.value[category]
            return {
                category,
                total: all.length,
                remaining: Math.max(0, all.length - CATEGORY_COLLAPSE_LIMIT),
                items: all.slice(0, CATEGORY_COLLAPSE_LIMIT),
            }
        }),
)

function selectCategory(category: ExtensionCategory) {
    showCategoryMenu.value = false
    if (selectedCategory.value === category) return
    void router.push({ query: { ...route.query, tab: 'market', category } })
    scrollContainerRef.value?.scrollTo({ top: 0 })
}

function clearCategory() {
    if (!selectedCategory.value) return
    const { category: _category, ...rest } = route.query
    void router.push({ query: { ...rest, tab: 'market' } })
}

function toggleCategoryFilter(category: ExtensionCategory) {
    showCategoryMenu.value = false
    if (selectedCategory.value === category) {
        clearCategory()
    } else {
        selectCategory(category)
    }
}

function clearSearchAndCategory() {
    marketSearch.value = ''
    clearCategory()
}

function onSearchBackspace() {
    if (marketSearch.value === '' && selectedCategory.value) {
        clearCategory()
    }
}

function handleOutsidePointerDown(e: PointerEvent) {
    if (!(e.target instanceof Node)) return
    if (showCategoryMenu.value && categoryMenuRef.value && !categoryMenuRef.value.contains(e.target)) {
        showCategoryMenu.value = false
    }
    if (showMarketActionsMenu.value && marketActionsMenuRef.value && !marketActionsMenuRef.value.contains(e.target)) {
        showMarketActionsMenu.value = false
    }
    if (showInstalledActionsMenu.value && installedActionsMenuRef.value && !installedActionsMenuRef.value.contains(e.target)) {
        showInstalledActionsMenu.value = false
    }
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
            preview = await apiPost<InstallPreviewResult>('/api/extensions/install/preview', SERVER_ARCHIVE_PATH_RE.test(spec) ? { localPath: spec } : { spec }, true)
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
                preview.source === 'local'
                    ? { localPath: directSpec.value.trim(), expected: preview.expected }
                    : { install: preview.install, ...(preview.repo ? { repo: preview.repo } : {}), expected: preview.expected },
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
    } else if (showCategoryMenu.value || showMarketActionsMenu.value || showInstalledActionsMenu.value) {
        e.preventDefault()
        e.stopImmediatePropagation()
        showCategoryMenu.value = false
        showMarketActionsMenu.value = false
        showInstalledActionsMenu.value = false
    }
}

// ==================== Lifecycle ====================

watch(activeTab, (tab) => {
    showCategoryMenu.value = false
    showMarketActionsMenu.value = false
    showInstalledActionsMenu.value = false
    if (tab === 'market' && !marketLoaded.value && !marketLoading.value) {
        void loadMarket()
    }
})

onMounted(() => {
    window.addEventListener('keydown', handleModalEscape)
    document.addEventListener('pointerdown', handleOutsidePointerDown)
    void loadExtensions()
    if (activeTab.value === 'market') {
        void loadMarket()
    } else {
        void loadMarket({ silent: true, quiet: true })
    }
})

onUnmounted(() => {
    window.removeEventListener('keydown', handleModalEscape)
    document.removeEventListener('pointerdown', handleOutsidePointerDown)
})
</script>

<template>
    <div class="flex flex-col h-full">
        <ViewHeader :title="t('extensions.title')" wc-pad :is-main-page="true">
            <template #actions>
                <div
                    role="tablist"
                    class="inline-flex items-center rounded-full bg-base-200 border border-base-300 p-0.5 shrink-0"
                >
                    <button
                        role="tab"
                        type="button"
                        class="px-3 py-1 text-xs md:text-sm font-medium rounded-full transition-colors cursor-pointer"
                        :class="activeTab === 'market' ? 'bg-base-100 text-base-content shadow-xs' : 'text-base-content/60 hover:text-base-content'"
                        @click="switchTab('market')"
                    >
                        {{ t('extensions.tabMarket') }}
                    </button>
                    <button
                        role="tab"
                        type="button"
                        class="inline-flex items-center gap-1 px-3 py-1 text-xs md:text-sm font-medium rounded-full transition-colors cursor-pointer"
                        :class="activeTab === 'installed' ? 'bg-base-100 text-base-content shadow-xs' : 'text-base-content/60 hover:text-base-content'"
                        @click="switchTab('installed')"
                    >
                        <span>{{ t('extensions.tabInstalled') }}</span>
                        <span v-if="extensions.length > 0" class="text-[11px] opacity-60 tabular-nums">{{ extensions.length }}</span>
                        <span v-if="updatableCards.length > 0" class="w-1.5 h-1.5 rounded-full bg-primary shrink-0"></span>
                    </button>
                </div>
            </template>
        </ViewHeader>

        <div ref="scrollContainerRef" class="flex-1 overflow-y-auto p-4 md:p-6">
            <!-- ==================== Installed Tab ==================== -->
            <template v-if="activeTab === 'installed'">
                <div v-if="loading" class="flex justify-center p-8">
                    <span class="loading loading-spinner loading-lg text-primary"></span>
                </div>

                <div v-else-if="loadError" class="alert alert-error">{{ loadError }}</div>

                <div v-else-if="extensions.length === 0" class="text-center py-12 text-base-content/50">
                    <PuzzlePieceIcon class="w-10 h-10 mx-auto mb-2 opacity-40" />
                    <p class="text-sm">{{ t('extensions.noExtensions') }}</p>
                    <button type="button" class="btn btn-primary btn-sm mt-4" @click="switchTab('market')">
                        {{ t('extensions.goToMarket') }}
                    </button>
                </div>

                <div v-else class="space-y-6">
                    <div class="flex items-center gap-2">
                        <div
                            class="flex-1 min-w-0 flex items-center gap-2 rounded-full bg-base-200/70 border border-base-300 focus-within:border-primary focus-within:bg-base-100 focus-within:ring-2 focus-within:ring-primary/15 px-3.5 h-10 transition-all"
                        >
                            <MagnifyingGlassIcon class="h-4 w-4 text-base-content/50 shrink-0" />
                            <input
                                v-model="installedSearch"
                                type="text"
                                class="grow min-w-0 bg-transparent text-sm outline-none placeholder:text-base-content/45"
                                :placeholder="t('extensions.searchInstalledPlaceholder')"
                            />
                            <button
                                v-if="installedSearch"
                                type="button"
                                class="rounded-full p-1 text-base-content/45 hover:text-base-content hover:bg-base-300/60 transition-colors shrink-0 cursor-pointer"
                                :aria-label="t('extensions.clearSearch')"
                                :title="t('extensions.clearSearch')"
                                @click="installedSearch = ''"
                            >
                                <XMarkIcon class="h-3.5 w-3.5" />
                            </button>
                        </div>

                        <div class="hidden sm:flex items-center gap-1.5 shrink-0">
                            <button
                                v-if="updatableCards.length > 0"
                                type="button"
                                class="btn btn-primary h-10 min-h-10 rounded-xl px-3 gap-1.5 text-xs font-medium"
                                :disabled="updatingAll || refreshingMarket"
                                @click="updateAllExtensions"
                            >
                                <span v-if="updatingAll" class="loading loading-spinner loading-xs"></span>
                                <span>{{ updatingAll ? t('extensions.updatingAll') : t('extensions.updateAll', { count: updatableCards.length }) }}</span>
                            </button>
                            <button
                                type="button"
                                class="h-10 px-3 rounded-xl border border-base-300 bg-base-100 hover:bg-base-200 inline-flex items-center gap-1.5 text-xs font-medium text-base-content/75 hover:text-base-content transition-colors cursor-pointer disabled:opacity-40"
                                :title="t('extensions.checkUpdates')"
                                :aria-label="t('extensions.checkUpdates')"
                                :disabled="marketLoading || refreshingMarket || updatingAll"
                                @click="checkInstalledUpdates"
                            >
                                <ArrowPathIcon class="h-4 w-4" :class="{ 'animate-spin': refreshingMarket }" />
                                <span>{{ t('extensions.checkUpdates') }}</span>
                            </button>
                        </div>

                        <div ref="installedActionsMenuRef" class="relative shrink-0 sm:hidden">
                            <button
                                type="button"
                                class="w-10 h-10 rounded-xl border inline-flex items-center justify-center relative transition-colors cursor-pointer"
                                :class="showInstalledActionsMenu
                                    ? 'bg-base-200 border-base-content/20 text-base-content'
                                    : 'bg-base-100 border-base-300 text-base-content/70 hover:bg-base-200 hover:text-base-content'"
                                :title="t('extensions.moreActions')"
                                :aria-label="t('extensions.moreActions')"
                                :aria-expanded="showInstalledActionsMenu"
                                @click="showInstalledActionsMenu = !showInstalledActionsMenu"
                            >
                                <EllipsisVerticalIcon class="w-4 h-4" />
                                <span
                                    v-if="updatableCards.length > 0"
                                    class="w-2 h-2 rounded-full bg-primary absolute top-1.5 right-1.5"
                                ></span>
                            </button>
                            <div
                                v-if="showInstalledActionsMenu"
                                class="absolute right-0 top-full mt-1.5 z-30 w-48 rounded-2xl bg-base-100 border border-base-300 shadow-lg py-1.5"
                                role="menu"
                            >
                                <button
                                    v-if="updatableCards.length > 0"
                                    type="button"
                                    role="menuitem"
                                    class="w-full px-3.5 py-2.5 text-left text-sm flex items-center gap-2.5 text-primary font-medium hover:bg-base-200/80 transition-colors cursor-pointer disabled:opacity-40"
                                    :disabled="updatingAll || refreshingMarket"
                                    @click="showInstalledActionsMenu = false; updateAllExtensions()"
                                >
                                    <span v-if="updatingAll" class="loading loading-spinner loading-xs shrink-0"></span>
                                    <ArrowPathIcon v-else class="w-4 h-4 shrink-0" />
                                    <span class="truncate">{{ updatingAll ? t('extensions.updatingAll') : t('extensions.updateAll', { count: updatableCards.length }) }}</span>
                                </button>
                                <button
                                    type="button"
                                    role="menuitem"
                                    class="w-full px-3.5 py-2.5 text-left text-sm flex items-center gap-2.5 text-base-content/85 hover:bg-base-200/80 transition-colors cursor-pointer disabled:opacity-40"
                                    :disabled="marketLoading || refreshingMarket || updatingAll"
                                    @click="showInstalledActionsMenu = false; checkInstalledUpdates()"
                                >
                                    <ArrowPathIcon class="w-4 h-4 shrink-0" :class="{ 'animate-spin': refreshingMarket }" />
                                    <span class="truncate">{{ t('extensions.checkUpdates') }}</span>
                                </button>
                            </div>
                        </div>
                    </div>

                    <div v-if="groupedInstalled.length === 0" class="text-center py-12 text-base-content/50">
                        <PuzzlePieceIcon class="w-10 h-10 mx-auto mb-2 opacity-40" />
                        <p class="text-sm">{{ t('extensions.noMarketResults') }}</p>
                        <button
                            type="button"
                            class="btn btn-ghost btn-sm mt-3"
                            @click="installedSearch = ''"
                        >
                            {{ t('extensions.clearSearch') }}
                        </button>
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
                                        <button
                                            v-if="marketCardById.get(item.id)?.buttonState === 'hasUpdate'"
                                            type="button"
                                            class="btn btn-primary btn-xs rounded-full px-2.5 mr-auto"
                                            :disabled="installingIds.has(item.id) || updatingAll || togglingIds.has(item.id) || uninstallingIds.has(item.id)"
                                            @click="handleMarketAction(marketCardById.get(item.id)!)"
                                        >
                                            <span v-if="installingIds.has(item.id)" class="loading loading-spinner loading-xs"></span>
                                            <span v-else>{{ t('extensions.btnUpdate') }}</span>
                                        </button>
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
                                            :disabled="uninstallingIds.has(item.id) || togglingIds.has(item.id) || installingIds.has(item.id) || updatingAll"
                                            @click="uninstallExtension(item)"
                                        >
                                            <span v-if="uninstallingIds.has(item.id)" class="loading loading-spinner loading-xs"></span>
                                            <TrashIcon v-else class="h-4 w-4" />
                                        </button>
                                        <input
                                            type="checkbox"
                                            class="toggle toggle-primary toggle-sm"
                                            :checked="item.enabled"
                                            :disabled="togglingIds.has(item.id) || uninstallingIds.has(item.id) || installingIds.has(item.id) || updatingAll"
                                            @change="toggleExtension(item)"
                                        />
                                    </div>
                                </div>
                            </div>
                        </div>
                    </section>
                    </div>
                </div>
            </template>

            <!-- ==================== Market Tab ==================== -->
            <template v-else>
                <div class="flex items-center gap-2 mb-6">
                    <div
                        class="flex-1 min-w-0 flex items-center gap-2 rounded-full bg-base-200/70 border border-base-300 focus-within:border-primary focus-within:bg-base-100 focus-within:ring-2 focus-within:ring-primary/15 px-3.5 h-10 transition-all"
                    >
                        <MagnifyingGlassIcon class="h-4 w-4 text-base-content/50 shrink-0" />
                        <span
                            v-if="selectedCategory"
                            class="inline-flex items-center gap-1 rounded-full bg-base-100 border border-base-300 pl-2.5 pr-1 py-0.5 text-xs font-medium text-base-content shrink-0 shadow-xs"
                        >
                            <span>{{ categoryLabel(selectedCategory) }}</span>
                            <button
                                type="button"
                                class="rounded-full p-0.5 text-base-content/50 hover:text-base-content hover:bg-base-200 transition-colors cursor-pointer"
                                :aria-label="t('extensions.clearCategoryFilter')"
                                :title="t('extensions.clearCategoryFilter')"
                                @click="clearCategory"
                            >
                                <XMarkIcon class="h-3 w-3" />
                            </button>
                        </span>
                        <input
                            v-model="marketSearch"
                            type="text"
                            class="grow min-w-0 bg-transparent text-sm outline-none placeholder:text-base-content/45"
                            :placeholder="t('extensions.searchPlaceholder')"
                            @keydown.backspace="onSearchBackspace"
                        />
                        <button
                            v-if="marketSearch || selectedCategory"
                            type="button"
                            class="rounded-full p-1 text-base-content/45 hover:text-base-content hover:bg-base-300/60 transition-colors shrink-0 cursor-pointer"
                            :aria-label="t('extensions.clearSearch')"
                            :title="t('extensions.clearSearch')"
                            @click="clearSearchAndCategory"
                        >
                            <XMarkIcon class="h-3.5 w-3.5" />
                        </button>
                    </div>

                    <div ref="categoryMenuRef" class="relative shrink-0">
                        <button
                            type="button"
                            class="w-10 h-10 rounded-xl border inline-flex items-center justify-center transition-colors cursor-pointer disabled:opacity-40"
                            :class="selectedCategory || showCategoryMenu
                                ? 'bg-primary/10 border-primary/30 text-primary'
                                : 'bg-base-100 border-base-300 text-base-content/70 hover:bg-base-200 hover:text-base-content'"
                            :disabled="availableCategories.length === 0"
                            :aria-label="t('extensions.filterCategoryTitle')"
                            :title="t('extensions.filterCategoryTitle')"
                            :aria-expanded="showCategoryMenu"
                            @click="showMarketActionsMenu = false; showCategoryMenu = !showCategoryMenu"
                        >
                            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                                <path
                                    d="M4 6h16M7 12h10M10 18h4"
                                    stroke="currentColor"
                                    stroke-width="1.75"
                                    stroke-linecap="round"
                                />
                            </svg>
                        </button>

                        <div
                            v-if="showCategoryMenu"
                            class="absolute right-0 top-full mt-1.5 z-30 w-56 rounded-2xl bg-base-100 border border-base-300 shadow-lg py-1.5"
                            role="menu"
                        >
                            <div class="px-3.5 py-1.5 text-xs font-medium text-base-content/50">
                                {{ t('extensions.filterCategoryTitle') }}
                            </div>
                            <button
                                v-for="cat in availableCategories"
                                :key="cat"
                                type="button"
                                role="menuitemradio"
                                :aria-checked="selectedCategory === cat"
                                class="w-full px-3.5 py-2 text-left text-sm flex items-center justify-between gap-2 hover:bg-base-200/80 transition-colors cursor-pointer"
                                :class="selectedCategory === cat ? 'text-base-content font-medium' : 'text-base-content/80'"
                                @click="toggleCategoryFilter(cat)"
                            >
                                <span class="truncate">{{ categoryLabel(cat) }}</span>
                                <CheckIcon v-if="selectedCategory === cat" class="w-4 h-4 text-primary shrink-0" />
                            </button>
                        </div>
                    </div>

                    <div class="hidden sm:flex items-center gap-1.5 shrink-0">
                        <button
                            type="button"
                            class="h-10 px-3 rounded-xl border border-base-300 bg-base-100 hover:bg-base-200 inline-flex items-center gap-1.5 text-xs font-medium transition-colors cursor-pointer"
                            :title="t('extensions.directInstall')"
                            :aria-label="t('extensions.directInstall')"
                            @click="openDirectInstall"
                        >
                            <PlusIcon class="w-4 h-4" />
                            <span class="hidden md:inline">{{ t('extensions.directInstallShort') }}</span>
                        </button>
                        <button
                            type="button"
                            class="w-10 h-10 rounded-xl border border-base-300 bg-base-100 hover:bg-base-200 inline-flex items-center justify-center text-base-content/70 hover:text-base-content transition-colors cursor-pointer"
                            :title="t('extensions.sourceSettings')"
                            :aria-label="t('extensions.sourceSettings')"
                            @click="openSourceSettings"
                        >
                            <Cog6ToothIcon class="h-4 w-4" />
                        </button>
                        <button
                            type="button"
                            class="w-10 h-10 rounded-xl border border-base-300 bg-base-100 hover:bg-base-200 inline-flex items-center justify-center text-base-content/70 hover:text-base-content transition-colors cursor-pointer disabled:opacity-40"
                            :title="t('extensions.refresh')"
                            :aria-label="t('extensions.refresh')"
                            :disabled="marketLoading || refreshingMarket"
                            @click="loadMarket({ refresh: true })"
                        >
                            <ArrowPathIcon class="h-4 w-4" :class="{ 'animate-spin': refreshingMarket }" />
                        </button>
                    </div>

                    <div ref="marketActionsMenuRef" class="relative shrink-0 sm:hidden">
                        <button
                            type="button"
                            class="w-10 h-10 rounded-xl border inline-flex items-center justify-center transition-colors cursor-pointer"
                            :class="showMarketActionsMenu
                                ? 'bg-base-200 border-base-content/20 text-base-content'
                                : 'bg-base-100 border-base-300 text-base-content/70 hover:bg-base-200 hover:text-base-content'"
                            :title="t('extensions.moreActions')"
                            :aria-label="t('extensions.moreActions')"
                            :aria-expanded="showMarketActionsMenu"
                            @click="showCategoryMenu = false; showMarketActionsMenu = !showMarketActionsMenu"
                        >
                            <EllipsisVerticalIcon class="w-4 h-4" />
                        </button>
                        <div
                            v-if="showMarketActionsMenu"
                            class="absolute right-0 top-full mt-1.5 z-30 w-48 rounded-2xl bg-base-100 border border-base-300 shadow-lg py-1.5"
                            role="menu"
                        >
                            <button
                                type="button"
                                role="menuitem"
                                class="w-full px-3.5 py-2.5 text-left text-sm flex items-center gap-2.5 text-base-content/85 hover:bg-base-200/80 transition-colors cursor-pointer"
                                @click="showMarketActionsMenu = false; openDirectInstall()"
                            >
                                <PlusIcon class="w-4 h-4 shrink-0" />
                                <span class="truncate">{{ t('extensions.directInstallShort') }}</span>
                            </button>
                            <button
                                type="button"
                                role="menuitem"
                                class="w-full px-3.5 py-2.5 text-left text-sm flex items-center gap-2.5 text-base-content/85 hover:bg-base-200/80 transition-colors cursor-pointer"
                                @click="showMarketActionsMenu = false; openSourceSettings()"
                            >
                                <Cog6ToothIcon class="w-4 h-4 shrink-0" />
                                <span class="truncate">{{ t('extensions.sourceSettings') }}</span>
                            </button>
                            <button
                                type="button"
                                role="menuitem"
                                class="w-full px-3.5 py-2.5 text-left text-sm flex items-center gap-2.5 text-base-content/85 hover:bg-base-200/80 transition-colors cursor-pointer disabled:opacity-40"
                                :disabled="marketLoading || refreshingMarket"
                                @click="showMarketActionsMenu = false; loadMarket({ refresh: true })"
                            >
                                <ArrowPathIcon class="w-4 h-4 shrink-0" :class="{ 'animate-spin': refreshingMarket }" />
                                <span class="truncate">{{ t('extensions.refresh') }}</span>
                            </button>
                        </div>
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

                <!-- Overview Mode: Multi-category shelves capped at CATEGORY_COLLAPSE_LIMIT -->
                <template v-else-if="!isMarketFiltered">
                    <div v-if="groupedMarket.length === 0" class="text-center py-12 text-base-content/50">
                        <PuzzlePieceIcon class="w-10 h-10 mx-auto mb-2 opacity-40" />
                        <p class="text-sm">{{ t('extensions.noMarketResults') }}</p>
                    </div>

                    <div v-else class="space-y-9">
                        <section v-for="group in groupedMarket" :key="group.category">
                            <div>
                                <h3 class="text-base font-semibold text-base-content">
                                    {{ categoryLabel(group.category) }}
                                </h3>
                                <p class="text-xs text-base-content/55 mt-0.5">
                                    {{ categoryDescription(group.category) }}
                                </p>
                            </div>

                            <div class="grid grid-cols-1 md:grid-cols-2 gap-x-8 gap-y-1.5 mt-3.5">
                                <MarketExtensionRow
                                    v-for="card in group.items"
                                    :key="card.id"
                                    :card="card"
                                    :installing="installingIds.has(card.id)"
                                    @action="handleMarketAction"
                                    @open-repo="openExternalLink"
                                />
                            </div>

                            <button
                                v-if="group.remaining > 0"
                                type="button"
                                class="inline-flex items-center gap-1.5 mt-3 text-xs font-medium text-base-content/60 hover:text-primary transition-colors cursor-pointer"
                                @click="selectCategory(group.category)"
                            >
                                <PlusIcon class="w-3.5 h-3.5" />
                                <span>{{ t('extensions.viewRemaining', { count: group.remaining }) }}</span>
                            </button>
                        </section>
                    </div>
                </template>

                <!-- Filtered / Single-Category Mode: full list with no cap -->
                <template v-else>
                    <div class="flex items-start justify-between gap-3 mb-4">
                        <div class="min-w-0">
                            <p v-if="selectedCategory && !hasMarketSearch" class="text-sm font-medium text-base-content">
                                {{ categoryLabel(selectedCategory) }} · {{ t('extensions.categoryItemCount', { count: filteredMarketCards.length }) }}
                            </p>
                            <p v-else class="text-sm font-medium text-base-content/75">
                                {{ t('extensions.searchResultCount', { count: filteredMarketCards.length }) }}
                            </p>
                            <p
                                v-if="selectedCategory && !hasMarketSearch"
                                class="text-xs text-base-content/55 mt-0.5"
                            >
                                {{ categoryDescription(selectedCategory) }}
                            </p>
                        </div>
                        <button
                            v-if="selectedCategory"
                            type="button"
                            class="text-xs text-base-content/60 hover:text-primary transition-colors shrink-0 cursor-pointer"
                            @click="clearCategory"
                        >
                            ← {{ t('extensions.allCategories') }}
                        </button>
                    </div>

                    <div v-if="filteredMarketCards.length === 0" class="text-center py-12 text-base-content/50">
                        <PuzzlePieceIcon class="w-10 h-10 mx-auto mb-2 opacity-40" />
                        <p class="text-sm">{{ t('extensions.noMarketResults') }}</p>
                        <button
                            type="button"
                            class="btn btn-ghost btn-sm mt-3"
                            @click="clearSearchAndCategory"
                        >
                            {{ t('extensions.clearSearch') }}
                        </button>
                    </div>

                    <div v-else class="grid grid-cols-1 md:grid-cols-2 gap-x-8 gap-y-1.5">
                        <MarketExtensionRow
                            v-for="card in filteredMarketCards"
                            :key="card.id"
                            :card="card"
                            :installing="installingIds.has(card.id)"
                            @action="handleMarketAction"
                            @open-repo="openExternalLink"
                        />
                    </div>
                </template>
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
                            <label for="direct-install-spec" class="text-xs font-medium">{{ t('extensions.directInstallSpecLabel') }}</label>
                            <input
                                id="direct-install-spec"
                                v-model="directSpec"
                                type="text"
                                class="input input-bordered input-sm font-mono w-full"
                                :placeholder="t('extensions.directInstallSpecPlaceholder')"
                                :disabled="Boolean(localFileBlob) || localFileReading || directPreviewing || directInstalling"
                                @keydown.enter="runDirectPreview"
                            />
                            <p class="text-xs text-base-content/60">{{ t('extensions.directInstallServerPathHint') }}</p>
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
