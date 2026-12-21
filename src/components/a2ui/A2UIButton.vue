<script setup lang="ts">
/**
 * A2UI Button 组件
 * 支持 default/primary/borderless 变体和 Action 触发
 */
import { computed } from 'vue'
import type { A2UIComponent } from '../../types/a2ui'
import { evaluateChecks } from '../../composables/useA2UIState'
import { useA2UIContext } from './context'
import A2UINode from './A2UINode.vue'

const props = defineProps<{ comp: A2UIComponent }>()

const { handleAction, dataModelRef } = useA2UIContext()

const variant = computed(() => props.comp.variant || 'default')

const btnClass = computed(() => {
  const map: Record<string, string> = {
    default: 'btn',
    primary: 'btn btn-primary',
    borderless: 'btn btn-ghost',
  }
  return map[variant.value] || 'btn'
})

const hasError = computed(() => evaluateChecks(props.comp.checks, dataModelRef.value) !== null)

function onClick() {
  if (hasError.value) return
  if (props.comp.action) {
    handleAction(props.comp.action, props.comp.id || '')
  }
}
</script>

<template>
  <button
    :class="btnClass"
    class="a2ui-button btn-sm gap-1"
    :style="comp.weight != null ? { flex: comp.weight } : undefined"
    :disabled="hasError"
    @click="onClick"
  >
    <A2UINode v-if="comp.child" :component-id="comp.child" />
  </button>
</template>
