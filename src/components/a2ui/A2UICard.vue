<script setup lang="ts">
/**
 * A2UI Card 组件 - 卡片容器
 */
import type { A2UIComponent } from '../../types/a2ui'
import A2UINode from './A2UINode.vue'

defineProps<{ comp: A2UIComponent }>()
</script>

<template>
  <div
    class="a2ui-card card bg-base-200 shadow-sm border border-base-300 rounded-xl"
    :style="comp.weight != null ? { flex: comp.weight } : undefined"
  >
    <div class="card-body p-4">
      <A2UINode v-if="comp.child" :component-id="comp.child" />
    </div>
  </div>
</template>
