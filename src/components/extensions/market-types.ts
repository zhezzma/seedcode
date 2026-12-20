export type MarketButtonState = 'builtin' | 'conflict' | 'incompatible' | 'hasUpdate' | 'installed' | 'install'

export interface MarketExtensionCard {
    id: string
    name: string
    description?: string
    category?: string
    iconSvg?: string
    source: 'official' | 'community'
    repo?: string
    stars?: number
    builtin: boolean
    installed: boolean
    installedVersion?: string
    defaultVersion: string
    compatible: boolean
    incompatibleReason?: string
    hasUpdate: boolean
    conflict: boolean
    conflictReason?: string
}

export interface MarketViewCard extends MarketExtensionCard {
    buttonState: MarketButtonState
    repoUrl: string | null
    searchText: string
}
