import {
    Squares2X2Icon,
    CubeIcon,
    DocumentTextIcon,
    PuzzlePieceIcon,
    ServerStackIcon
} from '@heroicons/vue/24/outline'

export interface NavItem {
    label: string
    icon: any
    route: string
    query?: Record<string, string>
}

export const SIDEBAR_ITEMS: NavItem[] = [
    {
        label: 'agent.agents',
        icon: Squares2X2Icon,
        route: 'agents',
    },
    {
        label: 'sidebar.models',
        icon: CubeIcon,
        route: 'models',
    },
    {
        label: 'extensions.title',
        icon: PuzzlePieceIcon,
        route: 'extensions',
    },
    {
        label: 'prompt.title',
        icon: DocumentTextIcon,
        route: 'prompts',
    },
    {
        label: 'mcp.title',
        icon: ServerStackIcon,
        route: 'mcp',
    },
]
