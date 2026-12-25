<script setup lang="ts">
import { ref, onMounted, onUnmounted } from 'vue'
import { useRoute } from 'vue-router'
import ExtensionRoutePages from '../components/extensions/ExtensionRoutePages.vue'
import AppSidebar from '../components/AppSidebar.vue'
import { useUiSettingsStore } from '../stores/setting'
import ExtensionOverlayHost from '../components/extensions/ExtensionOverlayHost.vue'
import MediaPreviewOverlay from '../components/chat/MediaPreviewOverlay.vue'

const configStore = useUiSettingsStore()
const route = useRoute()
const isDesktop = ref(window.matchMedia('(min-width: 1024px)').matches)

const updateLayout = (e: MediaQueryListEvent | MediaQueryList) => {
    isDesktop.value = e.matches
}

let mediaQuery: MediaQueryList | null = null

// Shared connection logic
onMounted(() => {
    mediaQuery = window.matchMedia('(min-width: 1024px)')
    isDesktop.value = mediaQuery.matches
    mediaQuery.addEventListener('change', updateLayout)
})

onUnmounted(() => {
    if (mediaQuery) {
        mediaQuery.removeEventListener('change', updateLayout)
    }
})
</script>

<template>
    <div class="flex h-full bg-base-100 overflow-hidden">
        <!-- Desktop Sidebar -->
        <div v-if="isDesktop"
            class="h-full shrink-0 transition-[width] duration-200"
            :class="configStore.isSidebarCollapsed ? 'w-16' : 'w-72'">
            <AppSidebar />
        </div>

        <!-- Mobile Sidebar Drawer：全局唯一抽屉节点，所有移动端视图共享。
             ChatHeader（主页）用 label for="sidebar-drawer" 开，
             AppSidebar 的 closeSidebarDrawer 用 getElementById 关 —— label/元素均按 id
             文档级寻址，不要求同组件树。 -->
        <div v-else class="drawer lg:hidden absolute inset-0 pointer-events-none z-100">
            <input id="sidebar-drawer" type="checkbox" class="drawer-toggle pointer-events-auto" />
            <div class="drawer-side pointer-events-auto h-full">
                <label for="sidebar-drawer" :aria-label="$t('common.closeSidebar')" class="drawer-overlay app-backdrop"></label>
                <div class="w-80 h-full bg-base-200">
                    <AppSidebar />
                </div>
            </div>
        </div>

        <!-- Main Content：跨 1024px 断点保活唯一路由视图，不卸载子视图 -->
        <div data-seed-content-area="main" class="flex-1 h-full min-w-0 min-h-0 overflow-hidden relative">
            <router-view v-if="route.name !== 'extension-view'" />
            <ExtensionRoutePages />
        </div>
    </div>
    <ExtensionOverlayHost />
    <MediaPreviewOverlay />
</template>
