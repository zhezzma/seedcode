import { shallowRef } from 'vue'
import { useUiSettingsStore } from '../../stores/setting'

export interface SensitiveFormRequest {
    extensionId: string
    id: string
    nonce: number
    scopeRef: object
}
export const activeSensitiveForm = shallowRef<SensitiveFormRequest | null>(null)
let serial = 0

export function openSensitiveForm(extensionId: string, id: unknown, scopeRef: object) {
    if (!/^[a-z0-9][a-z0-9_-]{0,127}$/.test(extensionId) ||
        typeof id !== 'string' || !/^[A-Za-z0-9_-]+(?::[A-Za-z0-9_-]+)*$/.test(id) || id.length > 160) return
    // Never replace an already visible trusted prompt with a different requester.
    if (activeSensitiveForm.value) return
    const entry = { extensionId, id, nonce: ++serial, scopeRef }
    activeSensitiveForm.value = entry
    return () => closeSensitiveForm(entry)
}

export function closeSensitiveForm(entry?: SensitiveFormRequest) {
    if (!entry || activeSensitiveForm.value === entry) activeSensitiveForm.value = null
}
export function sensitiveFormGatewayIdentity() {
    const s = useUiSettingsStore()
    return { id:s.activeGatewayId, base:s.apiBaseUrl?.trim() ?? '', token:s.token ?? '' }
}
