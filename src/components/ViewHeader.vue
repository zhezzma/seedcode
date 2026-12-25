<script setup lang="ts">
import { useRouter } from 'vue-router'
import { ArrowLeftIcon, Bars3Icon } from '@heroicons/vue/24/outline'
import { isDesktopTauri } from '../utils/environment'

const props = withDefaults(defineProps<{
    title?: string
    /** Top-level destinations share the mobile navigation drawer; details use back. */
    isMainPage?: boolean
    showBorder?: boolean
    centered?: boolean
    // 内容区顶栏置 true：为右上角悬浮窗口键预留宽度（侧栏内的顶栏不需要）
    wcPad?: boolean
}>(), {
    isMainPage: false,
    title: '',
    showBorder: true,
    wcPad: false
})

const router = useRouter()

function openSidebar() {
    const drawer = document.getElementById('sidebar-drawer')
    if (drawer instanceof HTMLInputElement && !drawer.checked) drawer.click()
}

const goBack = () => {
    // 深链直达/重启落地时无上一条历史，back() 会空转甚至退出 webview；
    // 兜底回首页（home 会 redirect 到 chat/new），语义同 AgentsView.clearSelection
    const backPath = (window.history.state as any)?.back
    if (typeof backPath === 'string' && backPath !== '') {
        router.back()
    } else {
        router.replace({ name: 'home' })
    }
}
</script>

<template>
    <!-- 桌面端 Tauri：顶栏即标题栏（deep 拖拽，双击最大化由 Tauri 内置脚本处理）；
         显式声明 relative，作为顶栏浮层（如 ChatHeader 状态 tooltip）的全宽包含块 -->
    <div class="relative shrink-0 navbar min-h-[3rem]"
        :class="[{ 'border-b border-base-300': showBorder }, wcPad && isDesktopTauri && 'pr-[144px]', centered && 'navbar-centered']"
        :data-tauri-drag-region="isDesktopTauri ? 'deep' : undefined">
        <!-- min-w-0：允许左区被压缩，标题 truncate 生效，不把 actions 挤出视口 -->
        <div class="flex-1 min-w-0 flex items-center gap-2">
            <template v-if="!$slots.left">
                <button v-if="isMainPage" type="button" @click="openSidebar"
                    class="btn btn-ghost btn-xs btn-circle drawer-button flex-none lg:hidden"
                    :aria-label="$t('common.openSidebar')">
                    <Bars3Icon class="h-5 w-5" />
                </button>
                <button v-else type="button" @click="goBack" class="btn btn-ghost btn-sm btn-circle"
                    :aria-label="$t('common.back')">
                    <ArrowLeftIcon class="w-5 h-5" />
                </button>
            </template>
            <slot name="left"></slot> 
            <span v-if="title" class="text-lg font-semibold truncate">{{ title }}</span>
            <slot v-else name="title"></slot>
            <slot v-if="!centered" name="center"></slot>
        </div>
        <template v-if="centered">
            <div class="min-w-0 flex items-center justify-center">
                <slot name="center"></slot>
            </div>
            <div class="min-w-max flex items-center justify-end">
                <slot name="actions"></slot>
            </div>
        </template>
        <slot v-else name="actions"></slot>
    </div>
</template>

<style scoped>
/* Equal flexible wings center the content until the viewport is too narrow.
   Then the side controls retain their intrinsic width and the center shrinks. */
.navbar-centered {
    display: grid;
    grid-template-columns: minmax(min-content, 1fr) minmax(0, max-content) minmax(min-content, 1fr);
    align-items: center;
}
</style>
