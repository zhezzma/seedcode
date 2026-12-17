<script setup lang="ts">
/**
 * A2UI List 组件 - 列表布局
 */
import { computed, inject } from 'vue'
import type { A2UIComponent, ChildList } from './types'
import A2UINode from './A2UINode.vue'

const props = defineProps<{ comp: A2UIComponent }>()

const resolveChildren = inject<(v: ChildList) => string[]>('a2ui-resolve-children')!

const childIds = computed(() => resolveChildren(props.comp.children))
const direction = computed(() => props.comp.direction || 'vertical')

const alignClass = computed(() => {
  const map: Record<string, string> = {
    start: 'items-start',
    center: 'items-center',
    end: 'items-end',
    stretch: 'items-stretch',
  }
  return map[props.comp.align || 'stretch'] || 'items-stretch'
})
</script>

<template>
  <div
    class="a2ui-list flex gap-2"
    :class="[
      direction === 'horizontal' ? 'flex-row flex-wrap' : 'flex-col',
      alignClass
    ]"
    :style="comp.weight != null ? { flex: comp.weight } : undefined"
  >
    <template v-for="childId in childIds" :key="childId">
      <A2UINode :component-id="childId" />
    </template>
  </div>
</template>
