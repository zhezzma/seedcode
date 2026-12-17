<script setup lang="ts">
/**
 * A2UI Tabs 组件
 * 使用 DaisyUI tabs
 */
import { computed, inject, ref } from 'vue'
import type { A2UIComponent, DynamicString } from './types'
import A2UINode from './A2UINode.vue'

const props = defineProps<{ comp: A2UIComponent }>()

const resolveString = inject<(v: DynamicString) => string>('a2ui-resolve-string')!

const tabs = computed(() => {
  return (props.comp.tabs || []).map((tab: any, index: number) => ({
    title: resolveString(tab.title),
    child: tab.child,
    index,
  }))
})

const activeIndex = ref(0)

const activeChildId = computed(() => {
  const tab = tabs.value[activeIndex.value]
  return typeof tab?.child === 'string' && tab.child ? tab.child : null
})
</script>

<template>
  <div class="a2ui-tabs w-full" :style="comp.weight != null ? { flex: comp.weight } : undefined">
    <!-- Tab 头部 -->
    <div role="tablist" class="tabs tabs-bordered tabs-sm">
      <a
        v-for="tab in tabs"
        :key="tab.index"
        role="tab"
        class="tab transition-colors"
        :class="{ 'tab-active': activeIndex === tab.index }"
        @click="activeIndex = tab.index"
      >
        {{ tab.title }}
      </a>
    </div>
    <!-- Tab 内容 -->
    <div class="pt-3">
      <A2UINode v-if="activeChildId" :key="activeChildId" :component-id="activeChildId" />
    </div>
  </div>
</template>
