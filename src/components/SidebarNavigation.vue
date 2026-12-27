<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { useUiSettingsStore } from '../stores/setting'
import { useFloatingMenuDismiss } from '../composables/useFloatingMenuDismiss'
import type { SidebarNavigationEntry } from '../config/navigation'
import { initialSidebarPins, sidebarMenuPlacement, toggleSidebarPin } from '../utils/sidebar-navigation'
import SidebarNavRow from './SidebarNavRow.vue'

const props = defineProps<{ entries: SidebarNavigationEntry[]; collapsed: boolean }>()
const store = useUiSettingsStore()
const route = useRoute()

const pins = computed(() => store.sidebarNavigationPins ?? initialSidebarPins(props.entries))
const pinned = computed(() => {
    const byId = new Map(props.entries.map(entry => [entry.id, entry]))
    return pins.value.flatMap(id => {
        const entry = byId.get(id)
        return entry ? [entry] : []
    })
})
const unpinned = computed(() => props.entries.filter(entry => !pins.value.includes(entry.id)))
const hiddenActive = computed(() => unpinned.value.some(entry => entry.active))

function togglePin(id: string) {
    // Pinning can move the trigger and panel without the mouse moving.
    // Ignore that synthetic boundary change until the user's next actual move.
    if (hoverManaged.value && menuOpen.value) {
        pinRepositionPoint = lastMousePoint
        clearHoverClose()
    }
    store.save({ sidebarNavigationPins: toggleSidebarPin(pins.value, id) })
}

const menuOpen = ref(false)
const trigger = ref<HTMLElement | null>(null)
const panel = ref<HTMLElement | null>(null)
const position = ref<Record<string, string>>({})

function updatePosition() {
    const rect = trigger.value?.getBoundingClientRect()
    if (!rect) return
    // A mobile keyboard/zoom can shrink the visual viewport independently of the layout viewport.
    const viewport = window.visualViewport
    const placement = sidebarMenuPlacement(rect, {
        left: viewport?.offsetLeft ?? 0,
        top: viewport?.offsetTop ?? 0,
        width: viewport?.width ?? window.innerWidth,
        height: viewport?.height ?? window.innerHeight,
    }, panel.value ? panel.value.scrollHeight + 2 : undefined)
    position.value = {
        left: placement.left + 'px',
        top: placement.top + 'px',
        width: placement.width + 'px',
        maxHeight: placement.maxHeight + 'px',
    }
}
// A mouse-driven menu closes only after leaving both the trigger and the
// teleported panel. Waiting across their small gap keeps the submenu reachable.
const HOVER_CLOSE_DELAY = 220
const hoverManaged = ref(false)
let hoverCloseTimer: ReturnType<typeof setTimeout> | undefined
type MousePoint = { x: number; y: number }
let lastMousePoint: MousePoint | undefined
let pinRepositionPoint: MousePoint | undefined

function isInside(target: EventTarget | null) {
    return target instanceof Node && Boolean(trigger.value?.contains(target) || panel.value?.contains(target))
}
function isDesktopMouse(event: PointerEvent) {
    return event.pointerType === 'mouse' && window.matchMedia('(hover: hover) and (pointer: fine)').matches
}
function clearHoverClose() {
    if (hoverCloseTimer !== undefined) clearTimeout(hoverCloseTimer)
    hoverCloseTimer = undefined
}
function closeMenu() {
    clearHoverClose()
    hoverManaged.value = false
    lastMousePoint = undefined
    pinRepositionPoint = undefined
    menuOpen.value = false
}
function openMenu() {
    if (menuOpen.value) return
    updatePosition()
    menuOpen.value = true
    void nextTick(updatePosition)
}
function rememberMousePoint(event: PointerEvent) {
    lastMousePoint = { x: event.clientX, y: event.clientY }
    if (pinRepositionPoint && (Math.abs(pinRepositionPoint.x - event.clientX) > 0.5 ||
        Math.abs(pinRepositionPoint.y - event.clientY) > 0.5)) {
        pinRepositionPoint = undefined
    }
}
function onHoverPointerEnter(event: PointerEvent) {
    if (!isDesktopMouse(event)) return
    rememberMousePoint(event)
    clearHoverClose()
    hoverManaged.value = true
}
function onTriggerPointerEnter(event: PointerEvent) {
    if (!isDesktopMouse(event)) return
    onHoverPointerEnter(event)
    openMenu()
}
function scheduleHoverClose() {
    if (!hoverManaged.value || !menuOpen.value || hoverCloseTimer !== undefined) return
    hoverCloseTimer = setTimeout(closeMenu, HOVER_CLOSE_DELAY)
}
function onHoverPointerLeave(event: PointerEvent) {
    if (!hoverManaged.value || !isDesktopMouse(event)) return
    rememberMousePoint(event)
    if (isInside(event.relatedTarget)) {
        clearHoverClose()
        return
    }
    // Crossing into an iframe/webview can leave relatedTarget null and send
    // no more pointermove events to this document. Boundary events must close it.
    if (!pinRepositionPoint) scheduleHoverClose()
}
function onHoverPointerMove(event: PointerEvent) {
    if (!hoverManaged.value || !isDesktopMouse(event)) return
    rememberMousePoint(event)
    if (isInside(event.target)) clearHoverClose()
    else if (!pinRepositionPoint) scheduleHoverClose()
}
function onHoverDocumentLeave(event: PointerEvent) {
    if (isDesktopMouse(event)) scheduleHoverClose()
}
function onTriggerClick(event: MouseEvent) {
    const mouseClick = event.detail > 0 &&
        (event instanceof PointerEvent
            ? isDesktopMouse(event)
            : window.matchMedia('(hover: hover) and (pointer: fine)').matches)
    if (mouseClick) {
        // Hover already opened the menu before a mouse click; do not toggle it shut.
        clearHoverClose()
        hoverManaged.value = true
        openMenu()
        return
    }
    // Touch and keyboard retain the explicit toggle, independent of mouse hover.
    if (menuOpen.value) return closeMenu()
    openMenu()
    if (event.detail === 0) void nextTick(() => panel.value?.querySelector<HTMLButtonElement>('button')?.focus())
}
function closeFromKeyboard(event: KeyboardEvent) {
    if (!menuOpen.value) return
    event.preventDefault()
    event.stopPropagation()
    closeMenu()
    trigger.value?.focus()
}
function openEntry(entry: SidebarNavigationEntry) {
    closeMenu()
    entry.open()
}
useFloatingMenuDismiss(menuOpen, closeMenu, {
    isInside,
    onViewportChange: updatePosition,
})
watch(menuOpen, (open, _, onCleanup) => {
    if (!open) return
    const viewport = window.visualViewport
    // Space iframe clicks do not bubble to the host document.
    window.addEventListener('blur', closeMenu)
    document.addEventListener('pointermove', onHoverPointerMove, { passive: true })
    document.documentElement.addEventListener('pointerleave', onHoverDocumentLeave)
    viewport?.addEventListener('resize', updatePosition)
    viewport?.addEventListener('scroll', updatePosition)
    onCleanup(() => {
        clearHoverClose()
        window.removeEventListener('blur', closeMenu)
        document.removeEventListener('pointermove', onHoverPointerMove)
        document.documentElement.removeEventListener('pointerleave', onHoverDocumentLeave)
        viewport?.removeEventListener('resize', updatePosition)
        viewport?.removeEventListener('scroll', updatePosition)
    })
})
// Pin changes, including extension registration and removal, move the anchor.
watch([() => pinned.value.length, () => unpinned.value.length], () => {
    if (menuOpen.value) updatePosition()
}, { flush: 'post' })
watch([() => props.collapsed, () => route.fullPath, () => store.activeGatewayId], closeMenu)
</script>

<template>
    <nav class="shrink-0 px-3 flex flex-col gap-1" :aria-label="$t('sidebar.navigationLabel')">
        <!-- Even with many explicit pins the conversation list and More stay accessible. -->
        <div v-if="pinned.length" class="sidebar-scroll flex flex-col gap-1 max-h-[30vh] overflow-y-auto min-h-0">
            <SidebarNavRow v-for="entry in pinned" :key="entry.id" :entry="entry" pinned :collapsed="collapsed" hover-unpin
                @open="openEntry(entry)" @toggle="togglePin(entry.id)" />
        </div>
        <button ref="trigger" type="button" class="flex items-center gap-3 px-1 py-1.5 rounded-xl w-full text-left cursor-pointer hover:bg-base-300/80"
            :class="[collapsed && 'lg:justify-center', hiddenActive && 'bg-base-300']"
            :aria-label="$t('sidebar.navigationMore')" :title="$t('sidebar.navigationMore')"
            :aria-expanded="menuOpen" @pointerenter="onTriggerPointerEnter" @pointerleave="onHoverPointerLeave" @click="onTriggerClick" @keydown.esc="closeFromKeyboard">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"
                class="h-5 w-5 shrink-0" :class="hiddenActive ? 'text-primary' : 'text-base-content/65'">
                <circle cx="7" cy="7" r="3.1" />
                <circle cx="17" cy="7" r="3.1" />
                <circle cx="7" cy="17" r="3.1" />
                <circle cx="17" cy="17" r="3.1" />
            </svg>
            <span class="font-medium text-sm text-base-content/75" :class="collapsed && 'lg:hidden'">{{ $t('sidebar.navigationMore') }}</span>
        </button>
        <Teleport to="body">
            <div v-if="menuOpen" ref="panel" role="region" :aria-label="$t('sidebar.navigationMore')" @click.stop @keydown.esc="closeFromKeyboard" @pointerenter="onHoverPointerEnter" @pointerleave="onHoverPointerLeave"
                :style="position" :class="{ 'seed-sidebar-hover-menu': hoverManaged }" class="fixed z-[160] rounded-xl border border-base-300 bg-base-100 p-1.5 shadow-xl overflow-y-auto">
                <SidebarNavRow v-for="entry in unpinned" :key="entry.id" :entry="entry" :pinned="false"
                    @open="openEntry(entry)" @toggle="togglePin(entry.id)" />
                <p v-if="!unpinned.length" class="px-3 py-2 text-xs text-base-content/55">{{ $t('sidebar.navigationAllPinned') }}</p>
            </div>
        </Teleport>
    </nav>
</template>

<style>
/* Cross-document iframe hit tests can swallow the parent's pointerleave.
   Suspend only iframe pointer targets while a mouse-hover submenu is open.
   The class disappears with the panel, restoring normal iframe interaction. */
body:has(.seed-sidebar-hover-menu) iframe {
    pointer-events: none !important;
}
</style>
