<script setup lang="ts">
import { computed, shallowRef, watchEffect } from 'vue'
import { useRoute, type LocationQuery } from 'vue-router'
import ExtensionRouteHostView from './ExtensionRouteHostView.vue'
import { getLoadedViewModule } from '../../composables/extensions/bundle-cache'
import { getExtensionScopeEpoch, gatewayEpoch } from '../../composables/extensions/extension-runtime'
import { findExtensionViewById, isExtensionViewActive } from '../../extensions/extension-registry'
import { useUiSettingsStore } from '../../stores/setting'
import { isConnected } from '../../composables/notify-server-connection'

const route = useRoute()
const settings = useUiSettingsStore()
const MAX_PAGES = 5
type Page = {
    key: string
    serial: number
    extId: string
    viewId: string
    path: string
    query: LocationQuery
    hash: string | undefined
    epoch: number
    connectionEpoch: number
    used: number
}
const pages = shallowRef<Page[]>([])
const activeKey = shallowRef('')
let serial = 0
let useCounter = 0
let transport = ''
let wasConnected = false
let connectionEpoch = 0
const current = computed(() => {
    if (route.name !== 'extension-view') return null
    const extId = String(route.params.extId ?? '')
    const viewId = String(route.params.viewId ?? '')
    const entry = findExtensionViewById(extId, viewId)
    const query = Object.fromEntries(Object.entries(route.query).sort(([a], [b]) => a.localeCompare(b)))
    const hash = entry?.hash
    const epoch = getExtensionScopeEpoch(extId)
    return { extId, viewId, path: route.path, query, hash, epoch,
        key: JSON.stringify([route.path, query, hash, epoch]) }
})

function canRetain(page: Page) {
    const entry = findExtensionViewById(page.extId, page.viewId)
    return Boolean(entry && (entry.slot === 'page' || entry.slot === 'sidebar-page')
        && entry.hash === page.hash && isExtensionViewActive(entry)
        && page.connectionEpoch === connectionEpoch
        && getExtensionScopeEpoch(page.extId) === page.epoch
        && getLoadedViewModule(entry)?.retainRoute === true)
}

watchEffect(() => {
    const identity = JSON.stringify([gatewayEpoch.value, settings.activeGatewayId, settings.apiBaseUrl, settings.token])
    const target = current.value
    const oldKey = activeKey.value
    const disconnected = wasConnected && !isConnected.value
    wasConnected = isConnected.value
    if (disconnected) connectionEpoch++
    let next = transport === identity ? pages.value.filter(page => page.key === target?.key || (!disconnected && isConnected.value && canRetain(page))) : []
    transport = identity
    if (target) {
        const existing = next.find(page => page.key === target.key)
        if (!existing) next.push({ ...target, serial: ++serial, connectionEpoch, used: ++useCounter })
        else if (oldKey !== target.key) existing.used = ++useCounter
    }
    // Keep insertion order: reparenting an iframe destroys its browsing context.
    while (next.length > MAX_PAGES) {
        const oldest = next.filter(page => page.key !== target?.key).reduce((a, b) => a.used < b.used ? a : b)
        next = next.filter(page => page !== oldest)
    }
    activeKey.value = target?.key ?? ''
    pages.value = next
})
</script>

<template>
    <ExtensionRouteHostView
        v-for="page in pages"
        :key="page.serial"
        v-show="page.key === activeKey"
        :inert="page.key !== activeKey"
        :ext-id="page.extId"
        :view-id="page.viewId"
        :path="page.path"
        :query="page.query"
        :route-active="page.key === activeKey"
        :header-target="`seed-ext-route-actions-${page.serial}`"
    />
</template>
