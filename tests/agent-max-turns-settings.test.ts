import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const testDir = path.dirname(fileURLToPath(import.meta.url))
const componentPath = path.resolve(testDir, '../src/components/agents/tabs/AgentOverview.vue')
const statePath = path.resolve(testDir, '../src/composables/useAgentsState.ts')
const source = readFileSync(componentPath, 'utf8')
const stateSource = readFileSync(statePath, 'utf8')

test('maxTurns 输入框 change 提交而非逐击键提交', () => {
    // 回归锚：type=number 对 "1."/"-" 等未完成输入在 DOM 层规范为空串，逐击键
    // （input 事件）会把「正在输入」误读成「主动清空」而误发 maxTurns: null，
    // 用户敲 1.5 的过程实际把上限解除。.lazy 让 setter 只在失焦/回车触达。
    assert.match(
        source,
        /v-model\.number\.lazy="maxTurns"/,
        'maxTurns input must commit on change (.lazy), not per keystroke',
    )
})

test('maxTurns 清空发 null 哨兵，非法值 toast 明示', () => {
    // null 是服务端 PATCH merge 站点的显式解除信号（deepMerge 跳过 undefined，
    // 发 undefined 表达不了「清掉存量值」）；0/负/非整数宁拒不吞且有反馈。
    assert.match(
        source,
        /maxTurns: null/,
        'clearing maxTurns must send the null sentinel, not undefined',
    )
    assert.match(
        source,
        /toast\.error\(t\('agent\.maxTurnsInvalid'\)\)/,
        'rejecting an invalid maxTurns must surface feedback instead of failing silently',
    )
})

test('AgentInfo / ProgressSettings 暴露 1.5.0 新字段供 GET 回显', () => {
    assert.match(stateSource, /maxTurns\?: number/, 'AgentInfo must expose maxTurns for GET echo')
    assert.match(
        stateSource,
        /persistWithinMs\?: number/,
        'ProgressSettings must expose persistWithinMs for GET echo',
    )
})

test('进度弹窗接线 persistWithinMs 且清空发 null 删键回落默认', () => {
    assert.match(
        source,
        /persistWithinMs: p\?\.persistWithinMs \?\? 1000/,
        'progress modal must echo persistWithinMs with the upstream default 1000',
    )
    assert.doesNotMatch(
        source,
        /toNumOrUndefined/,
        'AgentOverview must use toNumOrNull instead of toNumOrUndefined so cleared inputs do not revive stale values',
    )
    assert.match(
        source,
        /const toNumOrNull = \(v: number \| '' \| undefined\): number \| null =>/,
        'AgentOverview must normalize empty number inputs to null',
    )
})

test('compaction / retry / progress 清空输入框显式发 null 且做非负整数校验', () => {
    // 1. compaction
    assert.match(
        source,
        /const reserveTokens = toNumOrNull\(compactionSettings\.value\.reserveTokens\)/,
        'saveCompaction must normalize reserveTokens via toNumOrNull',
    )
    assert.match(
        source,
        /const keepRecentTokens = toNumOrNull\(compactionSettings\.value\.keepRecentTokens\)/,
        'saveCompaction must normalize keepRecentTokens via toNumOrNull',
    )
    assert.match(
        source,
        /compaction:\s*\{\s*enabled:\s*compactionSettings\.value\.enabled,\s*reserveTokens,\s*keepRecentTokens,\s*\}/,
        'saveCompaction must explicitly send reserveTokens and keepRecentTokens (including null) to delete keys on server',
    )

    // 2. retry
    assert.match(
        source,
        /const maxRetries = toNumOrNull\(retrySettings\.value\.maxRetries\)/,
        'saveRetry must normalize maxRetries via toNumOrNull',
    )
    assert.match(
        source,
        /const baseDelayMs = toNumOrNull\(retrySettings\.value\.baseDelayMs\)/,
        'saveRetry must normalize baseDelayMs via toNumOrNull',
    )
    assert.match(
        source,
        /const maxAgentDelayMs = toNumOrNull\(retrySettings\.value\.maxAgentDelayMs\)/,
        'saveRetry must normalize maxAgentDelayMs via toNumOrNull',
    )
    assert.match(
        source,
        /retry:\s*\{\s*enabled:\s*retrySettings\.value\.enabled,\s*maxRetries,\s*baseDelayMs,\s*maxAgentDelayMs,\s*\}/,
        'saveRetry must explicitly send retry numeric fields (including null) to delete keys on server',
    )

    // 3. progress
    assert.match(
        source,
        /const partialIntervalMs = toNumOrNull\(progressSettings\.value\.partialIntervalMs\)/,
        'saveProgress must normalize partialIntervalMs via toNumOrNull',
    )
    assert.match(
        source,
        /const outputIntervalMs = toNumOrNull\(progressSettings\.value\.outputIntervalMs\)/,
        'saveProgress must normalize outputIntervalMs via toNumOrNull',
    )
    assert.match(
        source,
        /const persistWithinMs = toNumOrNull\(progressSettings\.value\.persistWithinMs\)/,
        'saveProgress must normalize persistWithinMs via toNumOrNull',
    )
    assert.match(
        source,
        /progress:\s*\{\s*partialIntervalMs,\s*outputIntervalMs,\s*persistWithinMs,\s*\}/,
        'saveProgress must explicitly send progress numeric fields (including null) to delete keys on server',
    )

    // 4. 非负整数校验
    assert.match(
        source,
        /Number\.isSafeInteger\(v\) && v >= 0/,
        'AgentOverview must validate non-negative safe integers before submitting policy settings',
    )
})

test('useAgentsState UpdateAgentInput / UpdateAgentPatch 允许 compaction / retry / progress 传 null', () => {
    assert.match(
        stateSource,
        /export type NullablePatch<T> = \{\s*\[K in keyof T\]\?: T\[K\] \| null;\s*\}/,
        'useAgentsState must define NullablePatch<T> allowing null field values',
    )
    assert.match(
        stateSource,
        /compaction\?: CompactionSettingsPatch \| null/,
        'UpdateAgentPatch must allow compaction top-level and field-level null',
    )
    assert.match(
        stateSource,
        /retry\?: RetrySettingsPatch \| null/,
        'UpdateAgentPatch must allow retry top-level and field-level null',
    )
    assert.match(
        stateSource,
        /progress\?: ProgressSettingsPatch \| null/,
        'UpdateAgentPatch must allow progress top-level and field-level null',
    )
    assert.match(
        stateSource,
        /const updateAgent = async \(params: UpdateAgentInput\)/,
        'updateAgent must use UpdateAgentInput request type',
    )
})
