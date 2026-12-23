<script setup lang="ts">
import { computed } from 'vue'
import { findToolCardView } from '../../extensions/extension-registry'
import ExtensionViewHost from '../extensions/ExtensionViewHost.vue'
import ToolInvocation from './ToolInvocation.vue'
import type { ToolCardProps } from '../../extensions/types'

const props = defineProps<ToolCardProps & { details?: unknown }>()

/** 动态扩展 tool-card 匹配：命中即交由扩展自渲染，未命中走默认通用工具卡 */
const extToolCardEntry = computed(() => findToolCardView(props.toolName, props.details))
const extToolCardProps = computed(() => ({
    toolName: props.toolName,
    args: props.args,
    result: props.result,
    state: props.state,
    errorMessage: props.errorMessage,
    details: props.details,
}))

</script>

<template>
    <ExtensionViewHost
        v-if="extToolCardEntry"
        :entry="extToolCardEntry"
        :view-props="extToolCardProps"
    />
    <ToolInvocation v-else v-bind="props" />
</template>
