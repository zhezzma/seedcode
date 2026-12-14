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
import { getLoadedViewModule, loadExtensionViewModule } from '../../extensions/bundle-cache'
import {
    createHostContext,
    ensureViewActivated,
    ensureViewStyleInjected,
    gatewayEpoch,
    getExtensionScopeEpoch,
    isExtensionViewActive,
} from '../../extensions/extension-runtime'
import { GLOBAL_VIEW_SLOTS } from '../../extensions/extension-registry'
import { registerExtensionShadowRoot } from '../../extensions/host-capabilities'
import { useUiSettingsStore } from '../../stores/setting'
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
const loadError = ref('')
const useShadow = computed(() => Boolean(props.entry?.shadowDom ?? props.shadowDom))

let mountHandle: ExtensionViewMountHandle<any> | null = null
let instanceDisposers = new Set<() => void>()
let mountSeq = 0
let lastViewProps: Record<string, unknown> | undefined

function isPlainObject(v: unknown): v is Record<string, unknown> {
    if (!v || typeof v !== 'object') return false
    const proto = Object.getPrototypeOf(v)
    return proto === Object.prototype || proto === null
}

/** 轻量 2 层对比：Object.is 优先短路，未变更的深层对象同引用 O(1) 命中，避免流式渲染时因嵌套深度退化为每帧全量克隆与重渲染。 */
function shallowPropsEqual(a: unknown, b: unknown, depth: number): boolean {
    if (Object.is(a, b)) return true
    if (depth <= 0 || !a || !b || typeof a !== 'object' || typeof b !== 'object') return false
    if (Array.isArray(a) && Array.isArray(b)) {
        if (a.length !== b.length) return false
        for (let i = 0; i < a.length; i++) {
            if (!shallowPropsEqual(a[i], b[i], depth - 1)) return false
        }
        return true
    }
    if (isPlainObject(a) && isPlainObject(b)) {
        const ka = Object.keys(a)
        const kb = Object.keys(b)
        if (ka.length !== kb.length) return false
        for (const k of ka) {
            if (!Object.prototype.hasOwnProperty.call(b, k)) return false
            if (!shallowPropsEqual(a[k], b[k], depth - 1)) return false
        }
        return true
    }
    return false
}

const VIEW_PROPS_COMPARE_DEPTH = 2

function snapshotViewProps(propsObj: Record<string, unknown>): Record<string, unknown> {
    return { ...propsObj }
}

function areViewPropsEqual(
    a: Record<string, unknown> | undefined,
    b: Record<string, unknown> | undefined,
): boolean {
    if (a === b) return true
    if (!a || !b) return false
    return shallowPropsEqual(a, b, VIEW_PROPS_COMPARE_DEPTH)
}

function cleanupMounted() {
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
            // 登记到宿主能力注册表：hasOpenNativeDialog 按 O(活跃数) 穿探，卸载时注销
            instanceDisposers.add(registerExtensionShadowRoot(shadowRoot))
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
            closeSelf: props.closeSelf,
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
    } catch (e: any) {
        cleanupMounted()
        loadError.value = e?.message || String(e)
    }
}

async function resolveAndMount() {
    const seq = ++mountSeq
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
    <div :data-seed-ext-host="entry ? `${entry.extensionId}:${entry.id}` : (extensionId ?? 'inline')" class="contents">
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
