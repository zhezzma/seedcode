import { START_LOCATION, type RouteLocationNormalized, type Router } from 'vue-router'
import { NEW_SESSION_PATH } from '../utils/route-helpers.ts'

export function installStartPageGuards(
    router: Router,
    getPage: () => string | undefined,
    canRestoreSession: (id: string) => Promise<boolean>,
) {
    const targets = new WeakMap<RouteLocationNormalized, string>()
    router.beforeEach(async (to, from) => {
        // Only a cold launch at bare /, never an explicit URL or in-app Home action.
        if (from !== START_LOCATION || to.redirectedFrom?.fullPath !== '/' || to.name !== 'chat' || to.params.sessionkey) return
        const page = getPage()
        if (!page || page === 'home') return
        // ExtensionRouteHostView waits for the manifest and handles removed views.
        const unavailable = page.startsWith('/chat/') && !await canRestoreSession(page.slice('/chat/'.length))
        targets.set(to, unavailable ? NEW_SESSION_PATH : page)
    })

    // Vue Router checks cancellation between these phases. Redirecting directly
    // after the await could override a notification navigation already in flight.
    router.beforeResolve(to => targets.get(to))
}
