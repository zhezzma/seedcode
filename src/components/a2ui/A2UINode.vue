<script setup lang="ts">
/**
 * A2UI 公共节点渲染器：
 * 1. 维护祖先链路 ancestors (ReadonlySet<string>) 与递归深度 depth (<= 32)，遇环或超深立即 warn 短路；
 * 2. 统一执行 resolveVisibility，使根组件及全部容器（多子/单子）路径上的 visible 条件均生效。
 */
import { computed, inject, provide, watch, type Component as VueComponent, type ComputedRef, type Ref } from 'vue'
import type { A2UIComponent } from './types'
import { A2UI_MAX_RENDER_DEPTH, checkA2uiRenderGuard, resolveVisibility } from '../../composables/useA2UIState'

interface A2uiRenderContext {
  ancestors: ReadonlySet<string>
  depth: number
}

const EMPTY_ANCESTORS: ReadonlySet<string> = new Set()

const props = defineProps<{
  componentId: string
  showUnknown?: boolean
}>()

const getComponentById = inject<(id: string) => A2UIComponent | undefined>('a2ui-get-component')!
const getVueComponent = inject<(name: string) => VueComponent | null>('a2ui-get-vue-component')!
const dataModelRef = inject<Ref<Record<string, any>>>('a2ui-data-model')!
const parentContext = inject<ComputedRef<A2uiRenderContext> | null>('a2ui-render-context', null)

const comp = computed(() => (props.componentId ? getComponentById(props.componentId) : undefined))

const guard = computed(() => {
  const ctx = parentContext?.value
  return checkA2uiRenderGuard(
    props.componentId,
    ctx?.ancestors ?? EMPTY_ANCESTORS,
    ctx?.depth ?? 0,
  )
})

const nextContext = computed<A2uiRenderContext>(() => {
  if (guard.value.ok) {
    return {
      ancestors: guard.value.nextAncestors,
      depth: guard.value.nextDepth,
    }
  }
  const ctx = parentContext?.value
  return {
    ancestors: ctx?.ancestors ?? EMPTY_ANCESTORS,
    depth: (ctx?.depth ?? 0) + 1,
  }
})

provide('a2ui-render-context', nextContext)

watch(
  guard,
  (g) => {
    if (g.ok) return
    if (g.reason === 'cycle') {
      console.warn(`[A2UI] Detected cyclic component reference for id="${props.componentId}"; rendering aborted.`)
    } else {
      console.warn(`[A2UI] Max render depth (${A2UI_MAX_RENDER_DEPTH}) exceeded at id="${props.componentId}"; rendering aborted.`)
    }
  },
  { immediate: true },
)

const isVisible = computed(() => Boolean(comp.value) && resolveVisibility(comp.value, dataModelRef.value))
const vueComp = computed(() => (comp.value ? getVueComponent(comp.value.component) : null))
</script>

<template>
  <component
    v-if="guard.ok && comp && isVisible && vueComp"
    :is="vueComp"
    :comp="comp"
  />
  <div
    v-else-if="guard.ok && comp && isVisible && showUnknown"
    class="text-warning text-xs p-1"
  >
    ⚠ 未知组件类型: {{ comp.component }}
  </div>
</template>
