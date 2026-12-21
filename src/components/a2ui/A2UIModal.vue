<script setup lang="ts">
/**
 * A2UI Modal 组件
 * trigger 组件点击后打开 content 组件
 */
import { ref } from 'vue'
import type { A2UIComponent } from '../../types/a2ui'
import A2UINode from './A2UINode.vue'

defineProps<{ comp: A2UIComponent }>()

const isOpen = ref(false)

function openModal() {
  isOpen.value = true
}

function closeModal() {
  isOpen.value = false
}
</script>

<template>
  <div class="a2ui-modal inline" :style="comp.weight != null ? { flex: comp.weight } : undefined">
    <!-- Trigger -->
    <div @click="openModal" class="cursor-pointer inline">
      <A2UINode v-if="comp.trigger" :component-id="comp.trigger" />
    </div>

    <!-- Modal -->
    <Teleport to="body">
      <Transition name="fade">
        <dialog v-if="isOpen" open class="modal modal-open z-50">
          <button class="modal-backdrop" type="button" aria-label="close"
            @click="closeModal"></button>
          <div class="row-start-1 col-start-1 m-4 bg-base-100 rounded-xl shadow-2xl w-full max-w-lg max-h-[80vh] overflow-auto border border-base-300 p-5 relative">
            <!-- 关闭按钮 -->
            <button
              @click="closeModal"
              class="btn btn-ghost btn-sm btn-circle absolute top-2 right-2"
            >
              <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" class="w-5 h-5">
                <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
            <!-- 内容 -->
            <div class="mt-2">
              <A2UINode v-if="comp.content" :component-id="comp.content" />
            </div>
          </div>
        </dialog>
      </Transition>
    </Teleport>
  </div>
</template>

<style scoped>
.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.2s ease;
}
.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
</style>
