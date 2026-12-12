<!-- 群回合 busy 条（MusicBar/TaskBar 同形态 dock widget）：折叠行 = 群回合标题 +
     在飞成员进度 + 排队数 + 停止当前/清空全部队列；点击展开排队明细，支持取消单条排队。 -->
<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChatBubbleLeftRightIcon, ChevronDownIcon, StopIcon, TrashIcon, XMarkIcon } from '@heroicons/vue/24/outline'
import { apiPost } from '../../composables/api-client'
import { useToast } from '../../composables/useToast'
import { useChatState } from '../../composables/useChatState'
import { useSessionsState, isGroupSessionRow } from '../../composables/useSessionsState'

const { t } = useI18n()
const chatState = useChatState()

const isGroupSession = computed(() => {
    const key = chatState.sessionKey
    if (!key) return false
    const row = useSessionsState().findSessionLocal(key)
    return isGroupSessionRow(row)
})

const sessionData = computed(() => chatState.sessionsMap.get(chatState.sessionKey))
const queue = computed(() => sessionData.value?.groupTurnQueue ?? [])
const progress = computed(() => sessionData.value?.groupTurnProgress ?? null)
const busy = computed(() => sessionData.value?.groupTurnBusy === true || queue.value.length > 0)
const visible = computed(() => isGroupSession.value && busy.value)

const progressText = computed(() => {
    const p = progress.value
    if (!p || p.activeMemberNames.length === 0) return ''
    const names = p.activeMemberNames.join(t('chat.groupTurnBar.nameSep'))
    if (p.picks.length > 1) {
        return t('chat.groupTurnBar.replyingProgress', {
            names,
            done: p.completedMemberKeys.length,
            total: p.picks.length,
        })
    }
    return t('chat.groupTurnBar.replying', { names })
})

/** picks（成员 key）→ 显示名：groupMembers 名册投影；查不到回退 key 尾段。 */
const memberNames = (picks: string[]): string => {
    const roster = new Map((sessionData.value?.groupMembers ?? []).map(m => [m.key, m.name]))
    return picks.map(key => roster.get(key) ?? key.replace(/^(in|ag)-/, '')).join(t('chat.groupTurnBar.nameSep'))
}

const expanded = ref(false)
watch(() => chatState.sessionKey, () => {
    expanded.value = false
})

const stopping = ref(false)
const callStop = async (body: Record<string, unknown>, successKey: string) => {
    const key = chatState.sessionKey
    if (!key || stopping.value) return
    stopping.value = true
    try {
        const res = (await apiPost(`/api/extensions/team-chat/groups/${encodeURIComponent(key)}/stop`, body)) as { stopped?: boolean; reason?: string } | undefined
        if (res && res.stopped === false) {
            useToast().info(res.reason || t('chat.groupTurnBar.stopFailed'), 3000)
        } else {
            useToast().info(t(successKey), 3000)
        }
        chatState.refreshGroupTurnState(key)
    } catch (error) {
        useToast().error((error as Error)?.message || t('chat.groupTurnBar.stopFailed'), 5000)
    } finally {
        stopping.value = false
    }
}

const stopCurrentTurn = () => callStop({}, 'chat.groupTurnBar.stopRequested')
const stopAllTurns = () => callStop({ scope: 'all' }, 'chat.groupTurnBar.stopAllRequested')
const cancelQueueItem = (taskId: string) => callStop({ taskId }, 'chat.groupTurnBar.stopItemRequested')
</script>

<template>
    <div v-if="visible" class="border-t border-base-300 bg-base-100/40 px-4 py-1 text-xs select-none">
        <div class="mx-auto w-full max-w-3xl">
            <div class="flex items-center gap-1.5 py-0.5">
                <button type="button"
                    class="flex min-w-0 flex-1 items-center gap-1.5 text-left text-base-content/70 hover:text-base-content transition-colors cursor-pointer"
                    :class="{ 'text-primary': busy }"
                    :aria-expanded="expanded" @click="expanded = !expanded">
                    <ChatBubbleLeftRightIcon class="h-3.5 w-3.5 shrink-0" />
                    <span class="font-medium whitespace-nowrap">{{ $t('chat.groupTurnBar.title') }}</span>
                    <span class="loading loading-dots loading-xs text-base-content/40"></span>
                    <span v-if="progressText" class="text-primary/80 truncate">
                        · {{ progressText }}
                    </span>
                    <span class="text-base-content/40 whitespace-nowrap shrink-0">
                        · {{ queue.length }} {{ $t('chat.groupTurnBar.queued') }}
                    </span>
                    <ChevronDownIcon class="ml-auto h-3.5 w-3.5 shrink-0 transition-transform duration-200"
                        :class="{ 'rotate-180': expanded }" />
                </button>
                <button v-if="queue.length > 1" type="button" @click="stopAllTurns()"
                    class="btn btn-ghost btn-xs btn-circle shrink-0 text-base-content/50 hover:text-error"
                    :disabled="stopping"
                    :title="$t('chat.groupTurnBar.stopAll')" :aria-label="$t('chat.groupTurnBar.stopAll')">
                    <TrashIcon class="h-3.5 w-3.5" />
                </button>
                <button type="button" @click="stopCurrentTurn()"
                    class="btn btn-ghost btn-xs btn-circle shrink-0 text-base-content/50 hover:text-error"
                    :disabled="stopping"
                    :title="$t('chat.groupTurnBar.stop')" :aria-label="$t('chat.groupTurnBar.stop')">
                    <StopIcon class="h-3.5 w-3.5" />
                </button>
            </div>
            <!-- 展开排队明细：队首=进行中，其余=等待中，均支持单条取消 -->
            <div v-if="expanded" class="flex flex-col gap-1 pb-1.5 pt-1 max-h-64 overflow-y-auto">
                <div v-for="(item, index) in queue" :key="item.taskId"
                    class="flex items-center gap-2 rounded-lg border border-base-300 bg-base-200 px-2 py-1"
                    :class="{ 'border-primary/30': index === 0 }">
                    <span class="badge badge-xs shrink-0 font-normal" :class="index === 0 ? 'badge-primary' : 'badge-ghost'">
                        {{ index === 0 ? $t('chat.groupTurnBar.running') : $t('chat.groupTurnBar.waiting') }}
                    </span>
                    <span class="min-w-0 flex-1 truncate text-base-content/70" :title="item.message">
                        {{ item.message }}
                    </span>
                    <span class="badge badge-ghost badge-xs shrink-0 font-normal max-w-40 truncate"
                        :title="memberNames(item.picks)">
                        {{ memberNames(item.picks) }}
                    </span>
                    <button type="button" @click="cancelQueueItem(item.taskId)"
                        class="btn btn-ghost btn-xs btn-circle h-5 w-5 min-h-0 shrink-0 text-base-content/40 hover:text-error"
                        :disabled="stopping"
                        :title="$t('chat.groupTurnBar.stopItem')" :aria-label="$t('chat.groupTurnBar.stopItem')">
                        <XMarkIcon class="h-3 w-3" />
                    </button>
                </div>
            </div>
        </div>
    </div>
</template>
