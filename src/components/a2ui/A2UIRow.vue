<script setup lang="ts">
/**
 * A2UI Row 组件 - 水平布局
 */
import { computed, inject } from 'vue'
import type { A2UIComponent, ChildList } from './types'
import A2UINode from './A2UINode.vue'

const props = defineProps<{ comp: A2UIComponent }>()

const resolveChildren = inject<(v: ChildList) => string[]>('a2ui-resolve-children')!

const childIds = computed(() => resolveChildren(props.comp.children))

const justifyClass = computed(() => {
  const map: Record<string, string> = {
    start: 'justify-start',
    center: 'justify-center',
    end: 'justify-end',
    spaceAround: 'justify-around',
    spaceBetween: 'justify-between',
    spaceEvenly: 'justify-evenly',
    stretch: 'justify-stretch',
  }
  return map[props.comp.justify || 'start'] || 'justify-start'
})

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
    class="a2ui-row flex flex-row gap-2 flex-wrap"
    :class="[justifyClass, alignClass]"
    :style="comp.weight != null ? { flex: comp.weight } : undefined"
  >
    <template v-for="childId in childIds" :key="childId">
      <A2UINode :component-id="childId" />
    </template>
  </div>
</template>
