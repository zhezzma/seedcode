<script setup lang="ts">
/**
 * ExtensionViewHost — 通用扩展视图挂载容器（零具体扩展知识）。
 *
 * 支持两种输入：
 * - `entry`（来自 ui-manifest）：优先同步读预加载缓存（VirtualMessageList 零异步跳变），未命中则懒加载；
 * - `module`（直接传入的 ExtensionViewModule，如 openDrawer / openModal 场景）。
 *
 * 性能优化：对 `viewProps` 做轻量指纹对比，防止 AI 流式输出每个 text_delta 引发视口内所有工具卡无意义 update()。
 */
import { computed, effectScope, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { getLoadedViewModule, loadExtensionViewModule } from '../../composables/extensions/bundle-cache'
import {
    createHostContext,
    ensureViewActivated,
    ensureViewStyleInjected,
    gatewayEpoch,
    getExtensionScopeEpoch,
} from '../../composables/extensions/extension-runtime'
import { GLOBAL_VIEW_SLOTS, isExtensionViewActive } from '../../extensions/extension-registry'
import { registerDialogShadowRoot } from '../../utils/dialog-registry'
import { useUiSettingsStore } from '../../stores/setting'
import { areViewPropsEqual, snapshotViewProps } from './view-props-compare'
import type {
    ExtensionUiManifestEntry,
    ExtensionViewModule,
    ExtensionViewMountHandle,
} from '../../extensions/types'

defineOptions({ inheritAttrs: false })

const props = defineProps<{
    entry?: ExtensionUiManifestEntry
    module?: ExtensionViewModule<any>
    extensionId?: string
    viewId?: string
    viewProps?: Record<string, unknown>
    shadowDom?: boolean
    closeSelf?: () => void
    isCurrent?: () => boolean
    isForeground?: () => boolean
    /** 可选活跃守卫（如 AgentDetail 按目标 agentId 独立拉取的 agent-tab，不依赖全局聊天 agent 清单）。 */
    isActive?: () => boolean
    /** 显式隔离作用域（跨 Agent 独立面板场景）；未传时默认共享全局扩展作用域。 */
    isolated?: boolean
    /** 复用调用方已有的扩展作用域（如隔离作用域打开的 modal/drawer）。 */
    existingScopeRef?: object
    /** 是否源自全局视图（用于切 Agent 时保住全局弹层不被误杀）。 */
    fromGlobalView?: boolean
}>()

const settingsStore = useUiSettingsStore()

const hostEl = ref<HTMLElement | null>(null)
const loading = ref(false)
const ready = ref(false)
const loadError = ref('')
const useShadow = computed(() => Boolean(props.entry?.shadowDom ?? props.shadowDom))

let mountHandle: ExtensionViewMountHandle<any> | null = null
let instanceDisposers = new Set<() => void>()
let mountSeq = 0
let lastViewProps: Record<string, unknown> | undefined

function cleanupMounted() {
    ready.value = false
    if (mountHandle) {
        try {
            mountHandle.unmount()
        } catch (e) {
            console.warn('[ExtensionViewHost] unmount error:', e)
        }
        mountHandle = null
    }
    for (const fn of [...instanceDisposers]) {
        try {
            fn()
        } catch {
            // ignore
        }
    }
    instanceDisposers.clear()
    const el = hostEl.value
    if (el) {
        const sr = el.shadowRoot
        if (sr) {
            if ('adoptedStyleSheets' in sr) {
                sr.adoptedStyleSheets = []
            }
            sr.innerHTML = ''
        } else {
            el.innerHTML = ''
        }
    }
}

function doMount(
    mod: ExtensionViewModule<any>,
    extId: string,
    vId: string,
    shadowMode: boolean,
    isolated: boolean,
    seq: number,
) {
    const el = hostEl.value
    if (!el) return
    cleanupMounted()

    try {
        let targetEl: HTMLElement = el
        let shadowRoot: ShadowRoot | null = null
        if (shadowMode) {
            shadowRoot = el.shadowRoot ?? el.attachShadow({ mode: 'open' })
            if ('adoptedStyleSheets' in shadowRoot) {
                shadowRoot.adoptedStyleSheets = []
            }
            shadowRoot.innerHTML = ''
            // Mirror the host hover-menu iframe guard inside the extension shadow root.
            // Host document selectors cannot otherwise reach a shadow-contained iframe.
            const hoverMenuGuard = document.createElement('style')
            hoverMenuGuard.textContent = ':host-context(body:has(.seed-sidebar-hover-menu)) iframe { pointer-events: none !important; }'
            shadowRoot.appendChild(hoverMenuGuard)
            // 登记到宿主能力注册表：hasOpenNativeDialog 按 O(活跃数) 穿探，卸载时注销
            instanceDisposers.add(registerDialogShadowRoot(shadowRoot))
            const inner = document.createElement('div')
            inner.setAttribute('data-seed-ext-scope', extId)
            inner.setAttribute('data-theme', settingsStore.isDark ? 'dark' : 'light')
            const stopThemeSync = watch(
                () => settingsStore.isDark,
                (dark) => inner.setAttribute('data-theme', dark ? 'dark' : 'light'),
            )
            instanceDisposers.add(stopThemeSync)
            shadowRoot.appendChild(inner)
            targetEl = inner
        } else {
            el.innerHTML = ''
        }

        const disposeStylesHere = isolated || Boolean(props.module)
        ensureViewStyleInjected(extId, vId, mod.__css, shadowRoot, disposeStylesHere ? instanceDisposers : undefined)
        const isGlobalView = Boolean(props.fromGlobalView || (props.entry && GLOBAL_VIEW_SLOTS.has(props.entry.slot)))
        const ctx = createHostContext(extId, {
            instanceDisposers,
            allowSensitiveForm: () => ready.value && seq === mountSeq,
            allowClipboardRead: event => ready.value && seq === mountSeq
                && event.currentTarget instanceof HTMLButtonElement && targetEl.contains(event.currentTarget),
            closeSelf: props.closeSelf,
            isCurrent: props.isCurrent,
            isForeground: props.isForeground,
            isolatedScope: isolated,
            existingScopeRef: props.existingScopeRef,
            fromGlobalView: isGlobalView,
        })

        // 隔离挂载在实例自有作用域内执行 activate(ctx)，保证 activate 与 mount 共享同一 ctx.shared 且随卸载回收
        if (isolated && props.entry && mod.activate && !props.existingScopeRef) {
            const actScope = effectScope(true)
            instanceDisposers.add(() => actScope.stop())
            const cleanup = actScope.run(() => mod.activate!(ctx))
            if (typeof cleanup === 'function') {
                instanceDisposers.add(cleanup)
            }
        }

        if (!mod.mount) {
            if (mod.open) {
                void Promise.resolve(mod.open(ctx)).catch((e: any) => {
                    if (seq !== mountSeq) return
                    loadError.value = e?.message || String(e)
                })
            }
            return
        }
        const initialProps = props.viewProps ?? {}
        lastViewProps = snapshotViewProps(initialProps)
        const res = mod.mount(targetEl, ctx, initialProps)
        if (typeof res === 'function') {
            mountHandle = { unmount: res }
        } else if (res && typeof res.unmount === 'function') {
            mountHandle = res
        }
        ready.value = true
    } catch (e: any) {
        cleanupMounted()
        loadError.value = e?.message || String(e)
    }
}

async function resolveAndMount() {
    const seq = ++mountSeq
    ready.value = false
    loadError.value = ''

    const extId = props.entry?.extensionId ?? props.extensionId ?? 'unknown'
    const vId = props.entry?.id ?? props.viewId ?? 'inline'
    const shadowMode = useShadow.value
    const isolated = Boolean(props.isolated)

    // shadowDom 切换（true -> false / false -> true）由 hostEl :key 替换 DOM 节点，需等待 patch 完成再挂载
    const needsHostRefresh = !hostEl.value || (!shadowMode && Boolean(hostEl.value.shadowRoot))

    if (props.module) {
        if (needsHostRefresh) {
            await nextTick()
            if (seq !== mountSeq) return
        }
        doMount(props.module, extId, vId, shadowMode, isolated, seq)
        return
    }
    if (!props.entry) {
        cleanupMounted()
        return
    }

    const entryActive = () => (props.isActive ? props.isActive() : isExtensionViewActive(props.entry!))
    if (!entryActive()) {
        cleanupMounted()
        return
    }

    // 1. 优先同步命中预加载表（零异步抖动）
    const preloaded = getLoadedViewModule(props.entry)
    if (preloaded) {
        if (!isolated && (!props.isActive || isExtensionViewActive(props.entry))) {
            ensureViewActivated(props.entry, preloaded)
        }
        if (needsHostRefresh) {
            await nextTick()
            if (seq !== mountSeq || !entryActive()) return
        }
        doMount(preloaded, extId, vId, shadowMode, isolated, seq)
        return
    }

    // 2. 按需异步加载（面板/侧栏页/抽屉等懒加载插槽）
    // 切换条目进入异步加载前先卸载旧视图，避免加载窗口内旧组件残留存活或异步取消后旧视图重新露出
    cleanupMounted()
    loading.value = true
    try {
        const mod = await loadExtensionViewModule(props.entry)
        if (seq !== mountSeq || !entryActive()) return
        if (!isolated && (!props.isActive || isExtensionViewActive(props.entry))) {
            ensureViewActivated(props.entry, mod)
        }
        // 在调用 mod.mount() 之前先取消 loading 隐藏态并等待 DOM patch，保证 hostEl 已可见后再执行 mount()/onMounted()
        loading.value = false
        await nextTick()
        if (seq !== mountSeq || !entryActive()) return
        doMount(mod, extId, vId, shadowMode, isolated, seq)
    } catch (e: any) {
        if (seq !== mountSeq) return
        cleanupMounted()
        loadError.value = e?.message || String(e)
    } finally {
        if (seq === mountSeq) loading.value = false
    }
}

onMounted(() => {
    void resolveAndMount()
})

watch(
    [
        () => props.entry?.extensionId,
        () => props.entry?.id,
        () => props.entry?.hash,
        () => props.entry?.slot,
        () => props.extensionId,
        () => props.viewId,
        () => props.module,
        () => props.isolated,
        () => props.existingScopeRef,
        () => props.isCurrent,
        () => props.entry ? settingsStore.activeGatewayId : undefined,
        () => props.entry ? settingsStore.apiBaseUrl : undefined,
        () => props.entry ? settingsStore.token : undefined,
        () => props.fromGlobalView,
        () => props.shadowDom,
        () => props.entry?.shadowDom,
        () => {
            const extId = props.entry?.extensionId ?? props.extensionId ?? ''
            return props.isolated ? gatewayEpoch.value : getExtensionScopeEpoch(extId)
        },
    ],
    () => {
        void resolveAndMount()
    },
)

watch(
    () => props.viewProps,
    (next) => {
        if (!mountHandle?.update) return
        const nextObj = next ?? {}
        if (areViewPropsEqual(lastViewProps, nextObj)) return
        lastViewProps = snapshotViewProps(nextObj)
        try {
            mountHandle.update(nextObj)
        } catch (e: any) {
            console.error('[ExtensionViewHost] extension view update() failed:', e)
            cleanupMounted()
            loadError.value = e?.message || String(e)
        }
    },
    { deep: false },
)

onBeforeUnmount(() => {
    mountSeq++
    cleanupMounted()
})
</script>

<template>
    <div :data-seed-ext-host="entry ? `${entry.extensionId}:${entry.id}` : (extensionId ?? 'inline')" :data-seed-ext-ready="ready && !loading && !loadError ? 'true' : undefined" class="contents">
        <div v-if="loading" class="flex items-center justify-center py-4 text-xs text-base-content/50 gap-2">
            <span class="loading loading-spinner loading-xs"></span>
        </div>
        <div v-else-if="loadError" class="alert alert-error text-xs py-2 px-3 my-1">
            <span>{{ loadError }}</span>
        </div>
        <div
            :key="useShadow ? 'shadow' : 'light'"
            ref="hostEl"
            v-bind="$attrs"
            :data-seed-ext-scope="entry?.extensionId ?? extensionId ?? 'inline'"
            v-show="!loading && !loadError"
        ></div>
    </div>
</template>
