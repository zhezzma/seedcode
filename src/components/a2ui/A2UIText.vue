<script setup lang="ts">
/**
 * A2UI Text 组件
 * 渲染文本内容，支持 h1-h5/caption/body 变体
 */
import { computed } from 'vue'
import type { A2UIComponent } from '../../types/a2ui'
import { useA2UIContext } from './context'
import MarkdownRenderer from '../chat/MarkdownRenderer.vue'

const props = defineProps<{ comp: A2UIComponent }>()

const { resolveString } = useA2UIContext()

const text = computed(() => resolveString(props.comp.text))
const variant = computed(() => props.comp.variant || 'body')

const tagMap: Record<string, string> = {
  h1: 'h1', h2: 'h2', h3: 'h3', h4: 'h4', h5: 'h5',
  caption: 'span', body: 'div',
}

const tag = computed(() => tagMap[variant.value] || 'div')

const variantClass = computed(() => {
  const map: Record<string, string> = {
    h1: 'text-3xl font-bold',
    h2: 'text-2xl font-bold',
    h3: 'text-xl font-semibold',
    h4: 'text-lg font-semibold',
    h5: 'text-base font-medium',
    caption: 'text-xs text-base-content/60',
    body: 'text-sm',
  }
  return map[variant.value] || 'text-sm'
})

/** 检测是否包含 markdown 语法（排除普通感叹句、日期/UUID/模型名/版本号里的裸连字符、裸下划线及 snake_case 标识符，同时兼容 _斜体_/__粗体__/___粗斜体___、内部含下划线词组与中文/全角标点语境） */
const hasMarkdown = computed(() =>
  /[*`#\[\]|~>]|(?:^|[^A-Za-z0-9_])(_{1,3})(?=[^\s_])(?:[^\n]*?[^\s_])?\1(?=$|[^A-Za-z0-9_])|(?:^|\n)\s*[-*+]\s|(?:^|\n)---+(?:\r?\n|$)/.test(text.value)
)
</script>

<template>
  <component :is="tag" class="a2ui-text" :class="variantClass" :style="comp.weight != null ? { flex: comp.weight } : undefined">
    <MarkdownRenderer v-if="hasMarkdown" :content="text" />
    <template v-else>{{ text }}</template>
  </component>
</template>
