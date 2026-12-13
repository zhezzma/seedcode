<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { CheckIcon, Cog6ToothIcon, SunIcon, MoonIcon, ServerStackIcon, CloudIcon } from '@heroicons/vue/24/outline'
import { useUiSettingsStore, type GatewayProfile } from '../stores/setting'
import { localServer, switchGateway, gatewaySwitchBlockReason } from '../composables/local-server'
import { useToast } from '../composables/useToast'
import { gatewayHostLabel } from '../utils/gateway-url'
import { getExtensionViewsBySlot } from '../extensions/extension-runtime'
import { hasOpenNativeDialog } from '../extensions/host-capabilities'
import ExtensionViewHost from './extensions/ExtensionViewHost.vue'

defineProps<{ collapsed: boolean }>()

// 菜单关闭统一发 navigate：菜单内动作（跳转/外链）的收尾，如移动端收抽屉，交父级处理
const emit = defineEmits<{ (e: 'navigate'): void }>()

const { t } = useI18n()
const router = useRouter()
const toast = useToast()
const configStore = useUiSettingsStore()

const isOpen = ref(false)
const openUpward = ref(false)
const rootRef = ref<HTMLElement | null>(null)
const triggerRef = ref<HTMLElement | null>(null)


// 账号菜单项：local 托管条目（仅 bundled 构建）置顶 + 用户维护的 remote 条目
const menuEntries = computed<GatewayProfile[]>(() => {
    const local = configStore.gateways.filter((g) => g.type === 'local')
    const remote = configStore.gateways.filter((g) => g.type === 'remote')
    return localServer.bundled ? [...local, ...remote] : remote
})

const activeEntry = computed(() => configStore.activeGateway)

const activeName = computed(() => activeEntry.value?.name || t('gateway.noGateway'))
const activeIsLocal = computed(() => activeEntry.value?.type === 'local')

const entryHost = (entry: GatewayProfile): string => {
    if (entry.type === 'local') {
        return localServer.url ? gatewayHostLabel(localServer.url) : t('gateway.localManaged')
    }
    return gatewayHostLabel(entry.apiBaseUrl) || entry.apiBaseUrl
}

// 头像：名称首字母 + 按名称 hash 轮换色板（同 GatewayProfile 稳定同色）
const AVATAR_COLORS = ['bg-primary text-primary-content', 'bg-secondary text-secondary-content', 'bg-accent text-accent-content', 'bg-info text-info-content', 'bg-success text-success-content', 'bg-warning text-warning-content'] as const
const avatarClass = computed(() => {
    const name = activeName.value
    let hash = 0
    for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) >>> 0
    return AVATAR_COLORS[hash % AVATAR_COLORS.length]
})
const avatarLetter = computed(() => Array.from(activeName.value)[0]?.toUpperCase() ?? '?')

// 底部触发区与菜单头共用同一 host 展示逻辑
const activeHost = computed(() => activeEntry.value ? entryHost(activeEntry.value) : '')

// 菜单默认向下弹出；空间不足时翻向上（与 SessionActionMenu 同策略：以下方空间
// 不足且上方更宽裕为准，避免底部 footer 菜单被视口裁剪）
const determinePlacement = () => {
    const root = rootRef.value
    const trigger = triggerRef.value
    if (!root || !trigger) return
    const content = root.querySelector<HTMLElement>('.gateway-menu')
    if (!content) return
    const triggerRect = trigger.getBoundingClientRect()
    const spaceBelow = window.innerHeight - triggerRect.bottom
    const spaceAbove = triggerRect.top
    openUpward.value = spaceBelow < content.offsetHeight && spaceAbove >= spaceBelow
}

const openMenu = async () => {
    isOpen.value = true
    await nextTick()
    determinePlacement()
}

const dismissMenu = () => {
    isOpen.value = false
}

const closeMenu = () => {
    isOpen.value = false
    emit('navigate')
}

const toggleMenu = () => {
    if (isOpen.value) dismissMenu()
    else void openMenu()
}

// 点击菜单外/按 Esc 关闭（浏览器在触屏设备上合成 mousedown，监听它即可同时覆盖鼠标/触摸）；
// 若存在已打开的原生 <dialog>（如 gateway-menu 扩展弹出的模态框），忽略外部 mousedown 防止误关
const onDocumentMouseDown = (e: MouseEvent) => {
    if (!isOpen.value || hasOpenNativeDialog()) return
    const target = e.target as Node | null
    if (target && rootRef.value?.contains(target)) return
    dismissMenu()
}
const onDocumentKeydown = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && !e.defaultPrevented && isOpen.value) {
        e.preventDefault()
        e.stopImmediatePropagation()
        dismissMenu()
    }
}

watch(isOpen, (open) => {
    if (open) {
        document.addEventListener('mousedown', onDocumentMouseDown, true)
        document.addEventListener('keydown', onDocumentKeydown)
    } else {
        document.removeEventListener('mousedown', onDocumentMouseDown, true)
        document.removeEventListener('keydown', onDocumentKeydown)
    }
})

onBeforeUnmount(() => {
    document.removeEventListener('mousedown', onDocumentMouseDown, true)
    document.removeEventListener('keydown', onDocumentKeydown)
})

/** 切换账号：共享守卫（local 未就绪/remote 未填地址）拦截，通过则激活并 reload。 */
const switchTo = (entry: GatewayProfile) => {
    if (entry.id === configStore.activeGatewayId) {
        dismissMenu()
        return
    }
    const blocked = gatewaySwitchBlockReason(entry)
    if (blocked) {
        toast.warning(t(blocked))
        return
    }
    closeMenu()
    switchGateway(entry.id)
}

const openSettings = () => {
    closeMenu()
    void router.push('/settings')
}

const gatewayMenuViews = computed(() => getExtensionViewsBySlot('gateway-menu'))
</script>

<template>
    <div ref="rootRef" class="relative shrink-0 border-t border-base-300 px-3 py-1.5">
        <!-- 触发区：当前网关头像 + 名称 + 地址（collapsed 时只留头像）；
             名称/地址与菜单头保持一致，不随视口宽度隐藏（移动端抽屉同样展示）。
             高度预算：以头像 h-8(32px) 为基准。两行文字必须压进 32px——默认行高
             text-sm(20px)+text-xs(16px)=36px 会反超头像成为高度元凶，故两行都挂
             leading-4(16px)；配触发容器 p-1 与容器 py-1.5，整块含上边框约 53px
             （原约 65px）。改头像尺寸时同步改这里的两行行高，否则文字会重新撑高 -->
        <!-- 外层 div 只做布局、不触发事件；头像+名称+图标包进内层 button，由它触发下拉 -->
        <div ref="triggerRef" class="flex w-full items-center gap-2 p-1"
            :class="collapsed && 'lg:justify-center lg:px-0'">
            <button type="button"
                class="flex flex-1 min-w-0 items-center gap-2 rounded-xl text-left transition-colors hover:bg-base-300/90  px-2  cursor-pointer"
                :class="collapsed && 'lg:justify-center lg:px-0'"
                :title="activeEntry ? `${activeName} · ${activeHost}` : activeName" :aria-label="t('gateway.switchAccount')"
                :aria-expanded="isOpen" aria-haspopup="menu" @click.stop="toggleMenu">
                <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-sm font-semibold"
                    :class="avatarClass">
                    {{ avatarLetter }}
                </span>
                <span v-if="!collapsed" class="min-w-0 flex-1">
                    <span class="block truncate text-sm font-semibold leading-4 text-base-content">{{ activeName }}</span>
                    <span class="block truncate text-xs leading-4 text-base-content/50">{{ activeHost }}</span>
                </span>
                <ServerStackIcon v-if="!collapsed && activeIsLocal" class="h-4 w-4 shrink-0 text-primary" />
                <CloudIcon v-else-if="!collapsed" class="h-4 w-4 shrink-0 text-base-content/40" />
            </button>


            <!-- 折叠态只留头像（w-16 塞不下这两个按钮），与组件内其它 collapsed 类一致挂 lg: 前缀 -->
            <button @click="configStore.toggleTheme()" type="button"
                class="btn btn-ghost btn-circle btn-xs" :class="collapsed && 'lg:hidden'">
                <SunIcon v-if="configStore.isDark" class="h-4 w-4" />
                <MoonIcon v-else class="h-4 w-4" />
            </button>
            <button type="button" class="btn btn-ghost btn-circle btn-xs" :class="collapsed && 'lg:hidden'" @click="openSettings">
                <Cog6ToothIcon class="h-4 w-4" />
            </button>
        </div>

        <!-- 账号菜单（弹出层） -->
        <!-- 自定义 hook 类名 gateway-menu：不用 daisyUI 的 dropdown-content，
             避免无 .dropdown 祖先时依赖其对 closed 态样式的实现细节 -->
        <div v-if="isOpen"
            class="gateway-menu absolute z-50 w-64 rounded-2xl border border-base-300 bg-base-100 p-1 shadow-lg"
            :class="openUpward ? 'bottom-full mb-1 left-3' : 'top-full mt-1 left-3'" @click.stop>
            <!-- 当前网关详情头 -->
            <div class="flex items-center gap-2 px-3 py-2">
                <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-sm font-semibold"
                    :class="avatarClass">
                    {{ avatarLetter }}
                </span>
                <span class="min-w-0 flex-1">
                    <span class="block truncate text-sm font-semibold leading-4">{{ activeName }}</span>
                    <span class="block truncate text-xs leading-4 text-base-content/50">{{ activeHost }}</span>
                </span>
            </div>
            <div class="mx-2 my-1 border-t border-base-300"></div>

            <!-- 账号列表：当前条目 ✓，点击切换；max-h 封顶内部滚动，条目多时不溢出视口 -->
            <ul class="menu menu-compact w-full p-0 max-h-64 overflow-y-auto overflow-x-hidden" role="menu">
                <li v-for="entry in menuEntries" :key="entry.id" role="none" class="w-full min-w-0">
                    <button type="button" role="menuitem" class="flex w-full min-w-0 items-center gap-2 rounded-xl px-3 py-2 text-sm"
                        :class="entry.id === configStore.activeGatewayId ? 'bg-base-300/60 font-semibold' : ''"
                        @click="switchTo(entry)">
                        <span
                            class="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-xs font-semibold"
                            :class="entry.type === 'local' ? 'bg-primary/15 text-primary' : 'bg-base-300 text-base-content/70'">
                            {{ Array.from(entry.name)[0]?.toUpperCase() ?? '?' }}
                        </span>
                        <span class="min-w-0 flex-1 truncate text-left">{{ entry.name }}</span>
                        <span class="shrink-0 text-xs text-base-content/40 truncate max-w-[6rem]">{{ entryHost(entry)
                            }}</span>
                        <CheckIcon v-if="entry.id === configStore.activeGatewayId"
                            class="h-4 w-4 shrink-0 text-primary" />
                    </button>
                </li>
            </ul>

            <!-- 动态扩展网关菜单插槽（gateway-menu） -->
            <template v-for="v in gatewayMenuViews" :key="`${v.extensionId}:${v.id}:${v.hash ?? ''}`">
                <ExtensionViewHost :entry="v" :view-props="{ closeMenu }" />
            </template>
        </div>
    </div>
</template>

<style scoped>
/* daisyUI .menu 的按下(:active)高亮默认取 --color-neutral（暗色下比弹出层背景还暗，
   视觉上是"点一下闪黑块"且随 0.2s transition 短暂停留）。这两个变量是 daisyUI
   直接声明在 .menu(ul) 自身上的，不能设在祖先靠继承覆盖（会被遮蔽），
   必须选中 ul 本身。改成与 hover 一致的 base-content 10% 混合色 */
.gateway-menu :deep(ul.menu) {
    --menu-active-bg: color-mix(in oklab, var(--color-base-content) 10%, transparent);
    --menu-active-fg: var(--color-base-content);
}
</style>
