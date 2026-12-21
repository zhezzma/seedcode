<script setup lang="ts">
/**
 * A2UI ChoicePicker 组件
 * 支持 mutuallyExclusive/multipleSelection，displayStyle: checkbox/chips
 */
import { computed, ref, watch } from 'vue'
import type { A2UIComponent } from '../../types/a2ui'
import { getWritePath, evaluateChecks } from '../../composables/useA2UIState'
import { useA2UIContext } from './context'

const props = defineProps<{ comp: A2UIComponent }>()

const { resolveString, resolveStringList, handleDataUpdate, dataModelRef } = useA2UIContext()

const label = computed(() => resolveString(props.comp.label))
const variant = computed(() => props.comp.variant || 'mutuallyExclusive')
const displayStyle = computed(() => props.comp.displayStyle || 'checkbox')
/** 选项数组 → 严格 { label, value }[]：仅对象项合法，null / 原始值项（异常数据）过滤掉，
 *  不在 computed 内直接解引用抛 TypeError 炸渲染；合法项的解析行为不变 */
function toOptions(items: unknown[]): { label: string; value: string }[] {
  return items
    .map((item: any) => {
      if (!item || typeof item !== 'object') return null
      return { label: resolveString(item.label), value: item.value }
    })
    .filter((item: { label: string; value: string } | null): item is { label: string; value: string } => item !== null)
}

const options = computed(() => {
  const raw = props.comp.options
  // 静态选项数组（官方 catalog 形态）
  if (Array.isArray(raw)) {
    return toOptions(raw)
  }
  // 非法形态（缺省/非数组）：告警并按空选项处理，不炸渲染
  if (raw !== undefined && raw !== null) {
    console.warn('[A2UI] ChoicePicker invalid options shape, fallback to empty:', raw)
  }
  return []
})

const resolvedValue = computed(() => resolveStringList(props.comp.value))
const localSelected = ref<string[]>([...resolvedValue.value])

watch(resolvedValue, (v) => {
  localSelected.value = [...v]
}, { deep: true })

function toggleOption(value: string) {
  if (variant.value === 'mutuallyExclusive') {
    localSelected.value = [value]
  } else {
    const idx = localSelected.value.indexOf(value)
    if (idx >= 0) {
      localSelected.value.splice(idx, 1)
    } else {
      localSelected.value.push(value)
    }
  }
  syncValue()
}

function isSelected(value: string) {
  return localSelected.value.includes(value)
}

function syncValue() {
  const path = getWritePath(props.comp.value)
  if (path) {
    handleDataUpdate(path, [...localSelected.value])
  }
}

const errorMessage = computed(() => evaluateChecks(props.comp.checks, dataModelRef.value) || '')
</script>

<template>
  <div class="a2ui-choice-picker form-control w-full" :style="comp.weight != null ? { flex: comp.weight } : undefined">
    <label v-if="label" class="label">
      <span class="label-text text-sm font-medium">{{ label }}</span>
    </label>

    <!-- Chips 显示样式 -->
    <div v-if="displayStyle === 'chips'" class="flex flex-wrap gap-1.5">
      <button
        v-for="opt in options"
        :key="opt.value"
        @click="toggleOption(opt.value)"
        class="btn btn-xs transition-all duration-150"
        :class="isSelected(opt.value) ? 'btn-primary' : 'btn-outline'"
      >
        {{ opt.label }}
      </button>
    </div>

    <!-- Checkbox / Radio 显示样式 -->
    <div v-else class="flex flex-col gap-1.5">
      <label
        v-for="opt in options"
        :key="opt.value"
        class="flex items-center gap-2 cursor-pointer hover:bg-base-200 rounded-lg px-2 py-1 transition-colors"
      >
        <input
          v-if="variant === 'mutuallyExclusive'"
          type="radio"
          :name="comp.id || 'choice'"
          :value="opt.value"
          :checked="isSelected(opt.value)"
          @change="toggleOption(opt.value)"
          class="radio radio-sm radio-primary"
        />
        <input
          v-else
          type="checkbox"
          :checked="isSelected(opt.value)"
          @change="toggleOption(opt.value)"
          class="checkbox checkbox-sm checkbox-primary"
        />
        <span class="label-text text-sm">{{ opt.label }}</span>
      </label>
    </div>

    <!-- 错误信息 -->
    <label v-if="errorMessage" class="label pb-0">
      <span class="label-text-alt text-error font-medium">{{ errorMessage }}</span>
    </label>
  </div>
</template>
