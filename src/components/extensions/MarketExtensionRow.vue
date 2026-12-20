<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import {
    PuzzlePieceIcon,
    ArrowTopRightOnSquareIcon,
    StarIcon,
    PlusIcon,
    CheckIcon,
} from '@heroicons/vue/24/outline'
import type { MarketViewCard } from './market-types'

defineProps<{
    card: MarketViewCard
    installing: boolean
}>()

const emit = defineEmits<{
    (e: 'action', card: MarketViewCard): void
    (e: 'openRepo', url: string): void
}>()

const { t } = useI18n()
</script>

<template>
    <div class="flex items-center gap-3.5 min-w-0 rounded-xl px-2.5 py-2.5 -mx-2.5 hover:bg-base-200/70 transition-colors">
        <div
            class="w-10 h-10 rounded-xl bg-base-200/80 border border-base-300/60 flex items-center justify-center shrink-0 text-base-content/75"
        >
            <span
                v-if="card.iconSvg"
                class="w-5 h-5 inline-flex items-center justify-center [&>svg]:w-5 [&>svg]:h-5"
                v-html="card.iconSvg"
            />
            <PuzzlePieceIcon v-else class="w-5 h-5 opacity-60" />
        </div>

        <div class="flex-1 min-w-0">
            <div class="flex items-center gap-1.5 min-w-0">
                <h4 class="font-medium text-sm text-base-content truncate">{{ card.name }}</h4>
                <span class="text-[11px] font-mono text-base-content/45 shrink-0">
                    <template v-if="card.hasUpdate && card.installedVersion && card.installedVersion !== card.defaultVersion">
                        v{{ card.installedVersion }} → v{{ card.defaultVersion }}
                    </template>
                    <template v-else>v{{ card.defaultVersion }}</template>
                </span>
                <span
                    v-if="card.source === 'community'"
                    class="badge badge-xs badge-accent badge-outline shrink-0"
                >
                    {{ t('extensions.sourceBadgeCommunity') }}
                </span>
                <span
                    v-if="card.stars !== undefined"
                    class="inline-flex items-center gap-0.5 text-[11px] text-base-content/45 shrink-0"
                >
                    <StarIcon class="h-3 w-3" />
                    {{ card.stars }}
                </span>
                <button
                    v-if="card.repoUrl"
                    type="button"
                    class="text-base-content/35 hover:text-primary shrink-0 cursor-pointer inline-flex items-center"
                    :title="t('extensions.repoLink')"
                    :aria-label="t('extensions.repoLink')"
                    @click.stop="emit('openRepo', card.repoUrl)"
                >
                    <ArrowTopRightOnSquareIcon class="h-3.5 w-3.5" />
                </button>
            </div>

            <p
                v-if="card.buttonState === 'conflict' && card.conflictReason"
                class="text-xs text-warning truncate mt-0.5"
                :title="card.conflictReason"
            >
                {{ card.conflictReason }}
            </p>
            <p
                v-else-if="card.buttonState === 'incompatible' && card.incompatibleReason"
                class="text-xs text-error truncate mt-0.5"
                :title="card.incompatibleReason"
            >
                {{ card.incompatibleReason }}
            </p>
            <p
                v-else
                class="text-xs text-base-content/55 truncate mt-0.5"
                :title="card.description || undefined"
            >
                {{ card.description || '—' }}
            </p>
        </div>

        <div class="shrink-0">
            <button
                v-if="card.buttonState === 'install'"
                type="button"
                class="btn btn-ghost btn-sm btn-circle text-base-content/60 hover:text-primary hover:bg-primary/10"
                :title="t('extensions.btnInstall')"
                :aria-label="t('extensions.btnInstall')"
                :disabled="installing"
                @click="emit('action', card)"
            >
                <span v-if="installing" class="loading loading-spinner loading-xs"></span>
                <PlusIcon v-else class="w-5 h-5" />
            </button>
            <button
                v-else-if="card.buttonState === 'hasUpdate'"
                type="button"
                class="btn btn-primary btn-xs rounded-full px-3"
                :disabled="installing"
                @click="emit('action', card)"
            >
                <span v-if="installing" class="loading loading-spinner loading-xs"></span>
                <span v-else>{{ t('extensions.btnUpdate') }}</span>
            </button>
            <span
                v-else-if="card.buttonState === 'installed'"
                class="inline-flex items-center gap-1 text-xs text-success/80 px-2 py-1 select-none"
            >
                <CheckIcon class="w-4 h-4" />
                <span>{{ t('extensions.btnInstalled') }}</span>
            </span>
            <span
                v-else-if="card.buttonState === 'builtin'"
                class="text-xs text-base-content/45 px-2 py-1 select-none"
            >
                {{ t('extensions.btnBuiltin') }}
            </span>
            <span
                v-else-if="card.buttonState === 'conflict'"
                class="badge badge-warning badge-outline badge-sm select-none"
                :title="card.conflictReason"
            >
                {{ t('extensions.btnConflict') }}
            </span>
            <span
                v-else
                class="badge badge-error badge-outline badge-sm select-none"
                :title="card.incompatibleReason"
            >
                {{ t('extensions.btnIncompatible') }}
            </span>
        </div>
    </div>
</template>
