/** Extension route action slot discovery, safe when no document exists. */
export function hasHostRouteActionsSlot(doc: Document | undefined = typeof document !== 'undefined' ? document : undefined): boolean {
    if (typeof doc?.getElementById !== 'function') return false
    return Boolean(doc.getElementById('seed-ext-route-actions'))
}
