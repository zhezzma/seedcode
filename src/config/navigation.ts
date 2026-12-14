import {
    Squares2X2Icon,
    CubeIcon,
    DocumentTextIcon,
    PuzzlePieceIcon,
    ServerStackIcon
} from '@heroicons/vue/24/outline'

import {
    Squares2X2Icon as Squares2X2IconSolid,
    CubeIcon as CubeIconSolid,
    DocumentTextIcon as DocumentTextIconSolid,
    PuzzlePieceIcon as PuzzlePieceIconSolid,
    ServerStackIcon as ServerStackIconSolid
} from '@heroicons/vue/24/solid'

export interface NavItem {
    label: string
    icon: any
    route: string
    query?: Record<string, string>
    activeIcon?: any
}

export const SIDEBAR_ITEMS: NavItem[] = [
    {
        label: 'agent.agents',
        icon: Squares2X2Icon,
        activeIcon: Squares2X2IconSolid,
        route: 'agents',
    },
    {
        label: 'sidebar.models',
        icon: CubeIcon,
        activeIcon: CubeIconSolid,
        route: 'models',
    },
    {
        label: 'extensions.title',
        icon: PuzzlePieceIcon,
        activeIcon: PuzzlePieceIconSolid,
        route: 'extensions',
    },
    {
        label: 'prompt.title',
        icon: DocumentTextIcon,
        activeIcon: DocumentTextIconSolid,
        route: 'prompts',
    },
    {
        label: 'mcp.title',
        icon: ServerStackIcon,
        activeIcon: ServerStackIconSolid,
        route: 'mcp',
    },
]
