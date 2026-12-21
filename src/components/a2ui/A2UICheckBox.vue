<script setup lang="ts">
/**
 * A2UI CheckBox 组件
 */
import { computed, ref, watch } from 'vue'
import type { A2UIComponent } from '../../types/a2ui'
import { getWritePath, evaluateChecks } from '../../composables/useA2UIState'
import { useA2UIContext } from './context'

const props = defineProps<{ comp: A2UIComponent }>()

const { resolveString, resolveBoolean, dataModelRef, handleDataUpdate } = useA2UIContext()

const label = computed(() => resolveString(props.comp.label))
const resolvedValue = computed(() => resolveBoolean(props.comp.value))

const localChecked = ref(resolvedValue.value)

watch(resolvedValue, (v) => {
  if (v !== localChecked.value) localChecked.value = v
})

function onChange(e: Event) {
  const target = e.target as HTMLInputElement
  localChecked.value = target.checked
  const path = getWritePath(props.comp.value)
  if (path) {
    handleDataUpdate(path, target.checked)
  }
}

const errorMessage = computed(() => evaluateChecks(props.comp.checks, dataModelRef.value) || '')
</script>

<template>
  <div class="a2ui-checkbox form-control" :style="comp.weight != null ? { flex: comp.weight } : undefined">
    <label class="flex items-center gap-2 cursor-pointer w-fit">
      <input
        type="checkbox"
        :checked="localChecked"
        @change="onChange"
        class="checkbox checkbox-sm checkbox-primary"
        :class="{ 'checkbox-error': errorMessage }"
      />
      <span class="label-text text-sm">{{ label }}</span>
    </label>
    <label v-if="errorMessage" class="label pb-0">
      <span class="label-text-alt text-error font-medium">{{ errorMessage }}</span>
    </label>
  </div>
</template>
