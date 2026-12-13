/**
 * 宿主共享 Vue 运行时与核心原语组件挂载点（window.__SEED_SHARED__）。
 *
 * 1. 通过 `import * as VueRuntime from 'vue'` 整包挂载，阻止 Rollup/Vite 对 SFC
 *    编译器辅助函数（openBlock / vModelText / Teleport 等）做死代码裁剪；
 * 2. 不全量挂载 Heroicons（避免宿主首屏膨胀 ~380KB），由扩展按需 tree-shake 内联；
 * 3. `mountVueWithHostContext` 使用 `h() + render()` 并绑定 `hostApp._context`，
 *    确保扩展内复用 MarkdownRenderer / A2UIRenderer / ModelSelectMenuContent 时
 *    完整继承宿主的 vue-i18n / Pinia / vue-router 上下文。
 */
import * as VueRuntime from 'vue'
import { defineComponent, h, onErrorCaptured, provide, ref, render, shallowReactive, type App, type Component, type InjectionKey } from 'vue'
import MarkdownRenderer from '../components/chat/MarkdownRenderer.vue'
import { A2UIRenderer } from '../components/a2ui'
import ToolDiffView from '../components/chat/ToolDiffView.vue'
import AgentAvatar from '../components/agents/AgentAvatar.vue'
import ModelSelectMenuContent from '../components/models/ModelSelectMenuContent.vue'
import type {
    ExtensionHostContext,
    ExtensionViewMountHandle,
    SeedSharedRuntime,
} from './types'

export const EXTENSION_HOST_CONTEXT_KEY: InjectionKey<ExtensionHostContext> = Symbol.for(
    'seedcode.ExtensionHostContext',
) as InjectionKey<ExtensionHostContext>

let installedHostApp: App | null = null

export function installSeedSharedRuntime(app: App): void {
    installedHostApp = app
    const shared: SeedSharedRuntime = {
        version: { sdk: 1, vue: VueRuntime.version },
        vue: VueRuntime as unknown as Record<string, unknown>,
        hostContextKey: EXTENSION_HOST_CONTEXT_KEY,
        components: {
            MarkdownRenderer,
            A2UIRenderer,
            ToolDiffView,
            AgentAvatar,
            ModelSelectMenuContent,
        },
    }
    ;(globalThis as unknown as { __SEED_SHARED__: SeedSharedRuntime }).__SEED_SHARED__ = shared
}

function componentDeclaresCtxProp(comp: unknown, visited = new Set<unknown>()): boolean {
    if (!comp || (typeof comp !== 'object' && typeof comp !== 'function')) return false
    if (visited.has(comp)) return false
    visited.add(comp)
    const c = comp as { props?: unknown; extends?: unknown; mixins?: unknown[] }
    const declared = c.props
    if (Array.isArray(declared) && declared.includes('ctx')) return true
    if (declared && typeof declared === 'object' && Object.prototype.hasOwnProperty.call(declared, 'ctx')) {
        return true
    }
    if (c.extends && componentDeclaresCtxProp(c.extends, visited)) return true
    if (Array.isArray(c.mixins)) {
        for (const mixin of c.mixins) {
            if (componentDeclaresCtxProp(mixin, visited)) return true
        }
    }
    return false
}

/** 轻量上下文注入壳：让扩展子组件树内任意层级均可直接调用 useHostContext()，并隔离捕获子树异常避免击穿宿主。 */
const ExtensionContextProvider = defineComponent({
    name: 'ExtensionContextProvider',
    props: {
        ctx: { type: Object as () => ExtensionHostContext, required: true },
        comp: { type: [Object, Function] as unknown as () => Component, required: true },
        compProps: { type: Object as () => Record<string, unknown>, required: true },
    },
    setup(props) {
        provide(EXTENSION_HOST_CONTEXT_KEY, props.ctx)
        const declaresCtxProp = componentDeclaresCtxProp(props.comp)
        const capturedError = ref<string | null>(null)
        onErrorCaptured((err) => {
            const msg = err instanceof Error ? err.message : String(err)
            console.error(`[extension-runtime] Unhandled error in extension "${props.ctx.extensionId}" view:`, err)
            capturedError.value = msg
            return false
        })
        return () => {
            if (capturedError.value) {
                return h('div', { class: 'alert alert-error text-xs py-2 px-3 my-1' }, [
                    h('span', capturedError.value),
                ])
            }
            const passProps = declaresCtxProp
                ? { ...props.compProps, ctx: props.ctx }
                : { ...props.compProps }
            return h(props.comp, passProps)
        }
    },
})

/** 绑定宿主 appContext 挂载扩展 Vue 组件（原生支持 props 响应式更新，零 createApp 膨胀）。 */
export function mountVueWithHostContext<P extends Record<string, unknown>>(
    comp: Component,
    container: HTMLElement,
    initialProps: P,
    ctx: ExtensionHostContext,
): ExtensionViewMountHandle<P> {
    if (!installedHostApp) {
        throw new Error('[extension-runtime] installSeedSharedRuntime(app) must be called before mounting views')
    }
    const reactiveProps = shallowReactive<Record<string, unknown>>({ ...initialProps })
    const vnode = h(ExtensionContextProvider, {
        ctx,
        comp,
        compProps: reactiveProps,
    })
    vnode.appContext = installedHostApp._context
    render(vnode, container)

    return {
        update(nextProps: P) {
            const nextKeys = new Set(Object.keys(nextProps))
            for (const key of Object.keys(reactiveProps)) {
                if (!nextKeys.has(key)) delete reactiveProps[key]
            }
            Object.assign(reactiveProps, nextProps)
        },
        unmount() {
            render(null, container)
        },
    }
}
