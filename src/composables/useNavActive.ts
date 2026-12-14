import { computed } from 'vue'
import { useRouter } from 'vue-router'

import { NEW_SESSION_ROUTE_NAME } from '../utils/route-helpers'

export interface NavItem {
    route: string
    query?: Record<string, string>
    label?: string
    icon?: any
    activeIcon?: any
}

export function useNavActive() {
    const router = useRouter()

    const isHomeActive = computed(() => router.currentRoute.value.name === NEW_SESSION_ROUTE_NAME)

    const isItemActive = (item: NavItem) => {
        const currentRoute = router.currentRoute.value

        if (item.route === 'home') {
            return isHomeActive.value
        }

        if (item.route === currentRoute.name) {
            if (item.query && Object.keys(item.query).length > 0) {
                return Object.keys(item.query).every(k => currentRoute.query[k] === item.query![k])
            }

            return true
        }

        return false
    }

    return {
        isHomeActive,
        isItemActive,
    }
}
