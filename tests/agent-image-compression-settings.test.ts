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

test('AgentInfo / ImageCompressionSettings 暴露 imageCompression 字段供 GET 回显', () => {
    assert.match(
        stateSource,
        /imageCompression\?: ImageCompressionSettings/,
        'AgentInfo must expose imageCompression for GET echo',
    )
    assert.match(
        stateSource,
        /export interface ImageCompressionSettings \{[\s\S]*?enabled\?: boolean;[\s\S]*?maxWidth\?: number;[\s\S]*?maxHeight\?: number;[\s\S]*?maxBytes\?: number;[\s\S]*?\}/,
        'ImageCompressionSettings must mirror the server AgentConfig.imageCompression shape',
    )
})

test('useAgentsState UpdateAgentPatch 允许 imageCompression 顶层与子字段传 null', () => {
    assert.match(
        stateSource,
        /export type ImageCompressionSettingsPatch = NullablePatch<ImageCompressionSettings>/,
        'useAgentsState must define ImageCompressionSettingsPatch allowing null field values',
    )
    assert.match(
        stateSource,
        /imageCompression\?: ImageCompressionSettingsPatch \| null/,
        'UpdateAgentPatch must allow imageCompression top-level and field-level null',
    )
})

test('压缩弹窗回显对齐服务端 DEFAULT_AGENT_CONFIG（2000×2000 / 4.5MB，默认启用）', () => {
    assert.match(
        source,
        /const c = props\.agent\?\.imageCompression;/,
        'openImageCompressionModal must echo the per-agent imageCompression config',
    )
    assert.match(
        source,
        /enabled: c\?\.enabled \?\? true,\s*maxWidth: c\?\.maxWidth \?\? 2000,\s*maxHeight: c\?\.maxHeight \?\? 2000,\s*maxMb: c\?\.maxBytes != null \? bytesToMb\(c\.maxBytes\) : 4\.5/,
        'modal open must fall back to the server defaults 2000×2000 / 4.5MB with enabled=true',
    )
})

test('MB ↔ bytes 换算：展示两位小数、提交 Math.round 回整数（同旧 image-gen 表单语义）', () => {
    assert.match(
        source,
        /const bytesToMb = \(bytes: number\): number => Math\.round\(\(bytes \/ MB\) \* 100\) \/ 100/,
        'display side must round MB to two decimals',
    )
    assert.match(
        source,
        /const mbToBytes = \(mb: number\): number => Math\.round\(mb \* MB\)/,
        'submit side must round MB back to an integer byte count (server requires safe integer maxBytes)',
    )
    assert.match(
        source,
        /const maxBytes = maxMb === null \? null : mbToBytes\(maxMb\)/,
        'cleared MB input must send the null sentinel instead of a byte value',
    )
})

test('saveImageCompression 清空输入框显式发 null 删键且校验镜像服务端钳位', () => {
    assert.match(
        source,
        /const maxWidth = toNumOrNull\(imageCompressionSettings\.value\.maxWidth\)/,
        'saveImageCompression must normalize maxWidth via toNumOrNull',
    )
    assert.match(
        source,
        /const maxHeight = toNumOrNull\(imageCompressionSettings\.value\.maxHeight\)/,
        'saveImageCompression must normalize maxHeight via toNumOrNull',
    )
    assert.match(
        source,
        /const maxMb = toNumOrNull\(imageCompressionSettings\.value\.maxMb\)/,
        'saveImageCompression must normalize maxMb via toNumOrNull',
    )
    assert.match(
        source,
        /imageCompression:\s*\{\s*enabled:\s*imageCompressionSettings\.value\.enabled,\s*maxWidth,\s*maxHeight,\s*maxBytes,\s*\}/,
        'saveImageCompression must explicitly send all numeric fields (including null) to delete keys on server',
    )
    // 前端校验镜像服务端 agents.ts 路由：宽/高整数 [1, 32768]，单图 MB (0, 100]
    assert.match(
        source,
        /Number\.isSafeInteger\(v\) && v >= 1 && v <= 32768/,
        'dims validation must mirror the server [1, 32768] integer range',
    )
    assert.match(
        source,
        /Number\.isFinite\(maxMb\) && maxMb > 0 && maxMb <= 100/,
        'MB validation must mirror the server [1, 100MB] byte budget',
    )
})
