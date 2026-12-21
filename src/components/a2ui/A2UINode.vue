<script setup lang="ts">
/**
 * A2UI 公共节点渲染器：
 * 1. 维护祖先链路 ancestors (ReadonlySet<string>) 与递归深度 depth (<= 32)，遇环或超深立即 warn 短路；
 * 2. 统一执行 resolveVisibility，使根组件及全部容器（多子/单子）路径上的 visible 条件均生效。
 */
import { computed, inject, provide, watch, type ComputedRef } from 'vue'
import { A2UI_MAX_RENDER_DEPTH, checkA2uiRenderGuard, resolveVisibility } from '../../composables/useA2UIState'
import { useA2UIContext } from './context'
import { isComponentCatalogAllowed } from '../../types/a2ui'

interface A2uiRenderContext {
  ancestors: ReadonlySet<string>
  depth: number
}

const EMPTY_ANCESTORS: ReadonlySet<string> = new Set()

const props = defineProps<{
  componentId: string
  showUnknown?: boolean
}>()

const { getComponentById, getVueComponent, dataModelRef } = useA2UIContext()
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
  () => (guard.value.ok ? null : guard.value.reason),
  (reason) => {
    if (!reason) return
    if (reason === 'cycle') {
      console.warn(`[A2UI] Detected cyclic component reference for id="${props.componentId}"; rendering aborted.`)
    } else {
      console.warn(`[A2UI] Max render depth (${A2UI_MAX_RENDER_DEPTH}) exceeded at id="${props.componentId}"; rendering aborted.`)
    }
  },
  { immediate: true },
)

const isCatalogAllowed = computed(() => Boolean(comp.value) && isComponentCatalogAllowed(comp.value))
const isVisible = computed(() => isCatalogAllowed.value && resolveVisibility(comp.value, dataModelRef.value))
const vueComp = computed(() => (isCatalogAllowed.value && comp.value ? getVueComponent(comp.value.component) : null))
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
