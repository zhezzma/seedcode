import test from 'node:test'
import assert from 'node:assert/strict'

import {
    createMcpToolName,
    emptyForm,
    errorsForAuthMode,
    errorsForTransportKind,
    formFromItem,
    formToPayload,
    logLineClass,
    mcpToolNames,
    MCP_LOG_LEVELS,
    needsAuthPolling,
    needsConvergePolling,
    parseLogLines,
    serverLogTone,
    splitArgs,
    stateTone,
    validateForm,
} from '../src/utils/mcp.ts'
import { createHash } from 'node:crypto'
import type { McpFormErrorKey, McpServerItem } from '../src/utils/mcp.ts'

/** 最小 http 型服务器条目（新字段测试的基底）。 */
function makeHttpItem(): McpServerItem {
    return {
        id: 'remote',
        displayName: '远程',
        enabled: true,
        state: 'connected',
        toolCount: 0,
        toolNames: [],
        agents: ['a1'],
        transport: { type: 'http', url: 'https://a.b/mcp' },
        updatedAt: '',
    }
}

test('splitArgs: 空格/tab/换行切分，引号保留空格', () => {
    assert.deepEqual(splitArgs('npx -y server-fs /ws'), ['npx', '-y', 'server-fs', '/ws'])
    assert.deepEqual(splitArgs('  npx   -y  '), ['npx', '-y'])
    assert.deepEqual(splitArgs('cmd "a b" \'c d\''), ['cmd', 'a b', 'c d'])
    assert.deepEqual(splitArgs(''), [])
})

test('validateForm: stdio 缺 command / http 非法 url / agents 空 均被拦下', () => {
    const base = emptyForm()
    assert.equal(validateForm({ ...base, id: 'fs', command: 'npx' }).length, 0)

    assert.deepEqual(validateForm({ ...base, command: 'npx' }), ['idRequired'])
    assert.deepEqual(validateForm({ ...base, id: 'bad id!', command: 'npx' }), ['idPattern'])
    assert.deepEqual(validateForm({ ...base, id: 'x'.repeat(65), command: 'npx' }), ['idPattern'])
    assert.deepEqual(validateForm({ ...base, id: 'fs', command: '' }), ['commandRequired'])

    const http = { ...base, id: 'r', transportKind: 'http' as const, url: 'not-a-url' }
    assert.deepEqual(validateForm(http), ['urlInvalid'])
    const httpOk = { ...base, id: 'r', transportKind: 'http' as const, url: 'https://mcp.example.com/mcp' }
    assert.deepEqual(validateForm(httpOk), [])

    const noAgents = { ...httpOk, agentsAll: false, agents: [] }
    assert.deepEqual(validateForm(noAgents), ['agentsRequired'])
})

test('errorsForTransportKind: 切换传输类型清掉旧类型的错误键（切 stdio 一并清 apiKey 与 OAuth 错误）', () => {
    // 切到 http：清掉 stdio 的 commandRequired；切到 stdio：清掉 http 的 url / apiKey / OAuth 错误
    const httpForm = { ...emptyForm(), transportKind: 'http' as const }
    assert.deepEqual(errorsForTransportKind(httpForm, ['urlInvalid', 'commandRequired', 'agentsRequired']), [
        'urlInvalid',
        'agentsRequired',
    ])
    const stdioForm = { ...emptyForm(), transportKind: 'stdio' as const }
    assert.deepEqual(
        errorsForTransportKind(stdioForm, [
            'urlRequired',
            'urlInvalid',
            'apiKeyRequired',
            'callbackPortInvalid',
            'cimdConflict',
            'resourceMetadataUrlInvalid',
            'commandRequired',
            'agentsRequired',
        ]),
        ['commandRequired', 'agentsRequired'],
    )
})

test('formToPayload: stdio 表单 → wire 格式（args 切分、agentsAll → "*"）', () => {
    const form = { ...emptyForm(), id: 'fs', command: 'npx', argsText: '-y server-fs "/my ws"' }
    const payload = formToPayload(form) as any
    assert.equal(payload.id, 'fs')
    assert.equal(payload.enabled, true)
    assert.deepEqual(payload.agents, '*')
    assert.deepEqual(payload.transport, { type: 'stdio', command: 'npx', args: ['-y', 'server-fs', '/my ws'] })
})

// pi-mcp 1.8.0：protocol 字段（"auto" | "2026-07-28"）始终显式下发——服务端对
// 未携带字段有编辑保留语义，不显式发 auto 则已存的无状态配置切不回来
test('formToPayload: protocol 始终显式下发（缺省 auto、显式 2026-07-28）', () => {
    const auto = formToPayload({ ...emptyForm(), id: 'a', command: 'npx' }) as any
    assert.equal(auto.protocol, 'auto')
    const stateless = formToPayload({ ...emptyForm(), id: 'b', command: 'npx', protocol: '2026-07-28' }) as any
    assert.equal(stateless.protocol, '2026-07-28')
})

test('formFromItem: 服务端 protocol 回填（缺省 auto），formToPayload 往返保真', () => {
    const item = {
        id: 'p', displayName: 'p', enabled: true, state: 'connected',
        toolCount: 0, toolNames: [], agents: '*', updatedAt: '',
        transport: { type: 'stdio', command: 'npx' },
        protocol: '2026-07-28',
    } as any
    const form = formFromItem(item)
    assert.equal(form.protocol, '2026-07-28')
    assert.equal((formToPayload(form) as any).protocol, '2026-07-28')
    // 未投影 protocol 的服务端（旧版）回填缺省 auto
    const legacy = formFromItem({ ...item, protocol: undefined })
    assert.equal(legacy.protocol, 'auto')
})

test('formToPayload: 未知传输字段原样合回（UI 未建模的高级字段不丢配置）', () => {
    const form = {
        ...emptyForm(),
        id: 'fs',
        command: 'npx',
        extraTransport: { someFutureField: { nested: true }, another: 42 },
    }
    const payload = formToPayload(form) as any
    assert.deepEqual(payload.transport, {
        someFutureField: { nested: true },
        another: 42,
        type: 'stdio',
        command: 'npx',
    })
})

test('formToPayload: stdio env 键值对序列化（空行丢弃、*** 掩码原样回传、空集不下发）', () => {
    const form = {
        ...emptyForm(),
        id: 'mstodo',
        command: 'npx',
        envPairs: [
            { key: ' API_KEY ', value: ' sk-real ' },
            { key: 'MASKED', value: '***' },
            { key: '', value: '无 key 的行丢弃' },
            { key: 'EMPTY_VALUE', value: '' },
            { key: 'LANG', value: 'C.UTF-8' },
        ],
        // 服务端缺省 true，仅 false 下发
        inheritEnv: true,
    }
    const payload = formToPayload(form) as any
    assert.deepEqual(payload.transport, {
        type: 'stdio',
        command: 'npx',
        env: { API_KEY: 'sk-real', MASKED: '***', LANG: 'C.UTF-8' },
    })

    // 显式关闭继承（npx/uvx 需要 PATH 的场景相反面）与空 env 不下发
    const isolated = formToPayload({ ...form, envPairs: [], inheritEnv: false }) as any
    assert.deepEqual(isolated.transport, { type: 'stdio', command: 'npx', inheritEnv: false })
})

test('formFromItem: stdio env 回填为键值对（掩码 *** 保留），往返保真', () => {
    const item: McpServerItem = {
        id: 'mstodo',
        displayName: 'MSTODO',
        enabled: true,
        state: 'connected',
        toolCount: 0,
        toolNames: [],
        agents: '*',
        transport: {
            type: 'stdio',
            command: 'npx',
            env: { API_KEY: '***', LANG: 'C.UTF-8' },
            inheritEnv: false,
        },
        updatedAt: '',
    }
    const form = formFromItem(item)
    assert.deepEqual(form.envPairs, [
        { key: 'API_KEY', value: '***' },
        { key: 'LANG', value: 'C.UTF-8' },
    ])
    assert.equal(form.inheritEnv, false)
    // 往返：掩码原样回传（服务端按同键回退真值），inheritEnv: false 保留
    const payload = formToPayload(form) as any
    assert.deepEqual(payload.transport.env, { API_KEY: '***', LANG: 'C.UTF-8' })
    assert.equal(payload.transport.inheritEnv, false)
    // 无 env 的条目：回填空列表 + 继承缺省 true
    const bare = formFromItem({ ...item, transport: { type: 'stdio', command: 'npx' } })
    assert.deepEqual(bare.envPairs, [])
    assert.equal(bare.inheritEnv, true)
})

test('formToPayload: stdio 调优参数（maxMessageBytes/maxStderrBytes/closeTimeoutMs）空值不下发', () => {
    const form = {
        ...emptyForm(),
        id: 'fs',
        command: 'npx',
        maxMessageBytes: '1048576',
        maxStderrBytes: '',
        closeTimeoutMs: '5000',
    }
    const payload = formToPayload(form) as any
    assert.deepEqual(payload.transport, {
        type: 'stdio',
        command: 'npx',
        maxMessageBytes: 1048576,
        closeTimeoutMs: 5000,
    })
})

test('formToPayload: http 调优参数（maxMessageBytes/openGetStream/reconnect，两种鉴权方式通用）', () => {
    const base = {
        ...emptyForm(),
        id: 'r',
        transportKind: 'http' as const,
        url: 'https://a.b/mcp',
        maxMessageBytes: '2097152',
        openGetStream: true,
        reconnectInitialDelayMs: '500',
        reconnectMaxDelayMs: '',
        reconnectMaxRetries: '10',
    }
    // none 鉴权
    const none = formToPayload({ ...base, authMode: 'none' as const }) as any
    assert.deepEqual(none.transport, {
        type: 'http',
        url: 'https://a.b/mcp',
        maxMessageBytes: 2097152,
        reconnect: { initialDelayMs: 500, maxRetries: 10 },
    })
    // oauth 鉴权同样携带（调优字段不随鉴权方式丢失）
    const oauth = formToPayload({ ...base, authMode: 'oauth' as const }) as any
    assert.equal(oauth.transport.maxMessageBytes, 2097152)
    assert.deepEqual(oauth.transport.reconnect, { initialDelayMs: 500, maxRetries: 10 })

    // 缺省开关不下发：openGetStream=true 不发（服务端缺省）；false 才发
    const off = formToPayload({ ...base, openGetStream: false }) as any
    assert.equal(off.transport.openGetStream, false)
    const on = formToPayload(base) as any
    assert.equal(on.transport.openGetStream, undefined)
    // 全空 → 不产生 reconnect/maxMessageBytes 字段
    const clean = formToPayload({
        ...base,
        maxMessageBytes: '',
        reconnectInitialDelayMs: '',
        reconnectMaxDelayMs: '',
        reconnectMaxRetries: '',
    }) as any
    assert.equal(clean.transport.reconnect, undefined)
    assert.equal(clean.transport.maxMessageBytes, undefined)
})

test('formFromItem: http 调优参数回填，往返保真（openGetStream=false 保留）', () => {
    const item: McpServerItem = {
        ...makeHttpItem(),
        transport: {
            type: 'http',
            url: 'https://a.b/mcp',
            maxMessageBytes: 2097152,
            openGetStream: false,
            reconnect: { initialDelayMs: 500, maxRetries: 10 },
        },
    }
    const form = formFromItem(item)
    assert.equal(form.maxMessageBytes, '2097152')
    assert.equal(form.openGetStream, false)
    assert.equal(form.reconnectInitialDelayMs, '500')
    assert.equal(form.reconnectMaxDelayMs, '')
    assert.equal(form.reconnectMaxRetries, '10')
    const payload = formToPayload(form) as any
    assert.deepEqual(payload.transport, {
        type: 'http',
        url: 'https://a.b/mcp',
        maxMessageBytes: 2097152,
        openGetStream: false,
        reconnect: { initialDelayMs: 500, maxRetries: 10 },
    })
})

test('formToPayload: description 恒为字符串（空串 = 显式清除）、requestTimeoutMs 空下发 null 显式清除', () => {
    const form = { ...emptyForm(), id: 'r', command: 'npx', description: '文件系统工具', requestTimeoutMs: '60000' }
    const payload = formToPayload(form) as any
    assert.equal(payload.description, '文件系统工具')
    assert.equal(payload.requestTimeoutMs, 60000)

    // 空 = null（显式清除，回落服务端缺省——对齐 description 空串清除模式）：
    // 若发 undefined，服务端的部分更新保留语义会让已配置值永远清不掉
    const empty = formToPayload({ ...form, description: '', requestTimeoutMs: '' }) as any
    assert.equal(empty.description, '')
    assert.equal(empty.requestTimeoutMs, null)
})

test('formFromItem: description/requestTimeoutMs 回填（缺省空串/不下发）', () => {
    const item: McpServerItem = {
        ...makeHttpItem(),
        description: 'Internal docs',
        requestTimeoutMs: 120000,
    }
    const form = formFromItem(item)
    assert.equal(form.description, 'Internal docs')
    assert.equal(form.requestTimeoutMs, '120000')
    const payload = formToPayload(form) as any
    assert.equal(payload.description, 'Internal docs')
    assert.equal(payload.requestTimeoutMs, 120000)

    // 未配置时回填空串；清空保存 → null → 服务端显式清除
    const bare = formFromItem(makeHttpItem())
    assert.equal(bare.description, '')
    assert.equal(bare.requestTimeoutMs, '')
    assert.equal((formToPayload(bare) as any).requestTimeoutMs, null)
})

test('validateForm: 调优参数镜像服务端 validatePositiveNumber（非正整数拦下、空放过）', () => {
    // stdio 三参数
    const stdio = { ...emptyForm(), id: 'fs', command: 'npx' }
    assert.ok(validateForm({ ...stdio, maxMessageBytes: 'abc' }).includes('maxMessageBytesInvalid'))
    assert.ok(validateForm({ ...stdio, maxMessageBytes: '0' }).includes('maxMessageBytesInvalid'))
    assert.ok(validateForm({ ...stdio, maxMessageBytes: '-5' }).includes('maxMessageBytesInvalid'))
    assert.ok(validateForm({ ...stdio, maxStderrBytes: '1.5' }).includes('maxStderrBytesInvalid'))
    assert.ok(validateForm({ ...stdio, closeTimeoutMs: 'x' }).includes('closeTimeoutInvalid'))
    assert.deepEqual(validateForm({ ...stdio, maxMessageBytes: '1048576', maxStderrBytes: '65536', closeTimeoutMs: '5000' }), [])

    // http 调优（maxMessageBytes + reconnect 三件套）
    const http = { ...emptyForm(), id: 'r', transportKind: 'http' as const, url: 'https://a.b/mcp' }
    assert.ok(validateForm({ ...http, maxMessageBytes: '0' }).includes('maxMessageBytesInvalid'))
    assert.ok(validateForm({ ...http, reconnectInitialDelayMs: 'abc' }).includes('reconnectInvalid'))
    assert.ok(validateForm({ ...http, reconnectMaxDelayMs: '0' }).includes('reconnectInvalid'))
    assert.ok(validateForm({ ...http, reconnectMaxRetries: '-1' }).includes('reconnectInvalid'))
    // maxRetries = 0 合法（无限重连→零重试的上界）
    assert.deepEqual(validateForm({
        ...http,
        maxMessageBytes: '1048576',
        reconnectInitialDelayMs: '500',
        reconnectMaxDelayMs: '30000',
        reconnectMaxRetries: '0',
    }), [])

    // 顶层请求超时（两种传输通用）
    assert.ok(validateForm({ ...stdio, requestTimeoutMs: 'abc' }).includes('requestTimeoutInvalid'))
    assert.ok(validateForm({ ...http, requestTimeoutMs: '0' }).includes('requestTimeoutInvalid'))
    assert.deepEqual(validateForm({ ...stdio, requestTimeoutMs: '30000' }), [])
})

test('errorsForTransportKind: 切换传输类型清理新调优字段的错误键（通用键保留）', () => {
    // → stdio：http 专属的 reconnectInvalid 清掉；通用 maxMessageBytesInvalid/requestTimeoutInvalid 保留
    const toStdio = { ...emptyForm(), transportKind: 'stdio' as const }
    assert.deepEqual(errorsForTransportKind(toStdio, ['urlInvalid', 'reconnectInvalid', 'maxMessageBytesInvalid', 'requestTimeoutInvalid']), [
        'maxMessageBytesInvalid',
        'requestTimeoutInvalid',
    ])
    // → http：stdio 专属的 maxStderrBytesInvalid/closeTimeoutInvalid 清掉
    const toHttp = { ...emptyForm(), transportKind: 'http' as const }
    assert.deepEqual(errorsForTransportKind(toHttp, ['commandRequired', 'maxStderrBytesInvalid', 'closeTimeoutInvalid', 'maxMessageBytesInvalid']), [
        'maxMessageBytesInvalid',
    ])
})

test('formToPayload: http + oauth 模式 → auth 字段且不写 headers', () => {
    const form = {
        ...emptyForm(),
        id: 'r',
        transportKind: 'http' as const,
        url: 'https://a.b/mcp',
        authMode: 'oauth' as const,
        apiKeyValue: 'Bearer leftover', // oauth 模式下应被忽略
        extraHeaders: [{ key: 'X-A', value: '1' }],
    }
    const payload = formToPayload(form) as any
    assert.deepEqual(payload.transport, { type: 'http', url: 'https://a.b/mcp', auth: { type: 'oauth' } })
})

test('formToPayload: http + none 模式不泄露残留 apiKey/extraHeaders', () => {
    const form = {
        ...emptyForm(),
        id: 'r',
        transportKind: 'http' as const,
        url: 'https://a.b/mcp',
        authMode: 'none' as const,
        apiKeyHeader: 'Authorization',
        apiKeyValue: 'Bearer leftover',
        extraHeaders: [{ key: 'X-Secret', value: 'top-secret' }],
    }
    const payload = formToPayload(form) as any
    assert.deepEqual(payload.transport, { type: 'http', url: 'https://a.b/mcp' })
    assert.equal(payload.transport.headers, undefined)
})

test('formToPayload: oauth 细化字段全量序列化（空值省略、dcr 省略、掩码原样回传）', () => {
    const full = {
        ...emptyForm(),
        id: 'r',
        transportKind: 'http' as const,
        url: 'https://a.b/mcp',
        authMode: 'oauth' as const,
        oauthClientId: ' cid ',
        oauthClientSecret: '***',
        callbackPort: '18099',
        callbackTimeoutMs: '900000',
        callbackUrl: 'http://127.0.0.1:18099/callback',
        oauthScope: ' read write ',
        clientName: 'seed',
        clientRegistration: 'cimd' as const,
        authServerMetadataUrl: 'https://idp.example.com/.well-known/oauth',
    }
    const payload = formToPayload(full) as any
    assert.deepEqual(payload.transport.auth, {
        type: 'oauth',
        clientId: 'cid',
        clientSecret: '***', // 掩码原样回传，服务端按同键回退真值
        callbackPort: 18099,
        callbackTimeoutMs: 900000,
        callbackUrl: 'http://127.0.0.1:18099/callback',
        scope: 'read write',
        clientName: 'seed',
        clientRegistration: 'cimd',
        authServerMetadataUrl: 'https://idp.example.com/.well-known/oauth',
    })
})

test('formFromItem: oauth 细化字段回填（数字→字符串、缺省 dcr、掩码回显）', () => {
    const item: McpServerItem = {
        id: 'remote',
        displayName: 'Remote',
        enabled: true,
        state: 'disabled',
        toolCount: 0,
        toolNames: [],
        agents: '*',
        transport: {
            type: 'http',
            url: 'https://a.b/mcp',
            auth: {
                type: 'oauth',
                clientId: 'cid',
                clientSecret: '***',
                callbackPort: 18099,
                callbackTimeoutMs: 900000,
                scope: 'read write',
                authServerMetadataUrl: 'https://idp.example.com/m',
            },
        },
        updatedAt: '2026-01-01T00:00:00Z',
    }
    const form = formFromItem(item)
    assert.equal(form.authMode, 'oauth')
    assert.equal(form.oauthClientId, 'cid')
    assert.equal(form.oauthClientSecret, '***')
    assert.equal(form.callbackPort, '18099')
    assert.equal(form.callbackTimeoutMs, '900000')
    assert.equal(form.oauthScope, 'read write')
    assert.equal(form.clientRegistration, 'dcr')
    assert.equal(form.authServerMetadataUrl, 'https://idp.example.com/m')
})

test('validateForm: oauth 细化字段镜像服务端规则（端口/超时/回调地址/成对/cimd/元数据 URL）', () => {
    const base = { ...emptyForm(), id: 'r', transportKind: 'http' as const, url: 'https://a.b/mcp', authMode: 'oauth' as const }
    // 合法全量通过
    assert.deepEqual(validateForm({
        ...base,
        oauthClientId: 'cid',
        oauthClientSecret: 'sec',
        callbackPort: '18099',
        callbackTimeoutMs: '900000',
        callbackUrl: 'http://127.0.0.1:18099/callback',
        authServerMetadataUrl: 'https://idp.example.com/m',
    }), [])
    // 端口/超时越界
    assert.ok(validateForm({ ...base, callbackPort: '99999' }).includes('callbackPortInvalid'))
    assert.ok(validateForm({ ...base, callbackTimeoutMs: '500' }).includes('callbackTimeoutInvalid'))
    // secret 无 clientId
    assert.ok(validateForm({ ...base, oauthClientSecret: 's' }).includes('oauthSecretNeedsId'))
    // 回调地址：https / 外部主机 / 带 query 全拒
    assert.ok(validateForm({ ...base, callbackUrl: 'https://127.0.0.1:1/callback' }).includes('callbackUrlInvalid'))
    assert.ok(validateForm({ ...base, callbackUrl: 'http://example.com/callback' }).includes('callbackUrlInvalid'))
    assert.ok(validateForm({ ...base, callbackUrl: 'http://127.0.0.1:1/callback?x=1' }).includes('callbackUrlInvalid'))
    // 地址带端口与回调端口字段不一致（数值比较镜像服务端，前导零不误报）
    assert.ok(validateForm({ ...base, callbackUrl: 'http://127.0.0.1:18099/callback', callbackPort: '18100' }).includes('callbackPortMismatch'))
    assert.ok(!validateForm({ ...base, callbackUrl: 'http://127.0.0.1:18099/callback', callbackPort: '018099' }).includes('callbackPortMismatch'))
    // cimd 与 clientId/clientName 冲突；cimd 回调 path 不是 /callback
    assert.ok(validateForm({ ...base, clientRegistration: 'cimd', oauthClientId: 'cid' }).includes('cimdConflict'))
    assert.ok(validateForm({ ...base, clientRegistration: 'cimd', clientName: 'seed' }).includes('cimdConflict'))
    assert.ok(validateForm({ ...base, clientRegistration: 'cimd', callbackUrl: 'http://127.0.0.1:1/cb' }).includes('cimdCallbackUrl'))
    // 元数据 URL：外部 http 拒、loopback http 过、https 过
    assert.ok(validateForm({ ...base, authServerMetadataUrl: 'http://idp.example.com/m' }).includes('authMetadataUrlInvalid'))
    assert.ok(!validateForm({ ...base, authServerMetadataUrl: 'http://127.0.0.1:9/m' }).includes('authMetadataUrlInvalid'))
    assert.ok(!validateForm({ ...base, authServerMetadataUrl: 'https://idp.example.com/m' }).includes('authMetadataUrlInvalid'))
})

test('errorsForAuthMode: 切换鉴权方式清理旧模式专属错误键', () => {
    const keys: McpFormErrorKey[] = ['apiKeyRequired', 'callbackPortInvalid', 'cimdConflict', 'agentsRequired']
    // → oauth：清 apiKey 错误，保留 oauth 错误
    assert.deepEqual(errorsForAuthMode({ ...emptyForm(), authMode: 'oauth' }, keys), [
        'callbackPortInvalid',
        'cimdConflict',
        'agentsRequired',
    ])
    // → apiKey：清 oauth 错误，保留 apiKey 错误
    assert.deepEqual(errorsForAuthMode({ ...emptyForm(), authMode: 'apiKey' }, keys), [
        'apiKeyRequired',
        'agentsRequired',
    ])
    // → none：两侧都清
    assert.deepEqual(errorsForAuthMode({ ...emptyForm(), authMode: 'none' }, keys), ['agentsRequired'])
})

test('formToPayload: apiKey 模式 → Authorization header（默认头名可覆盖）', () => {
    const form = {
        ...emptyForm(),
        id: 'r',
        transportKind: 'http' as const,
        url: 'https://a.b/mcp',
        authMode: 'apiKey' as const,
        apiKeyHeader: 'Authorization',
        apiKeyValue: 'Bearer YOUR_API_KEY',
        extraHeaders: [
            { key: 'X-Trace', value: '1' },
            { key: '', value: '忽略空 key' },
        ],
    }
    const payload = formToPayload(form) as any
    assert.deepEqual(payload.transport, {
        type: 'http',
        url: 'https://a.b/mcp',
        headers: { Authorization: 'Bearer YOUR_API_KEY', 'X-Trace': '1' },
    })

    // 自定义头名
    const custom = { ...form, apiKeyHeader: 'X-Api-Key' }
    const payload2 = formToPayload(custom) as any
    assert.equal(payload2.transport.headers['X-Api-Key'], 'Bearer YOUR_API_KEY')
    assert.equal(payload2.transport.headers.Authorization, undefined)
})

test('formToPayload: 同名自定义 Header 不静默覆盖主鉴权头', () => {
    const form = {
        ...emptyForm(),
        id: 'r',
        transportKind: 'http' as const,
        url: 'https://a.b/mcp',
        authMode: 'apiKey' as const,
        apiKeyHeader: 'Authorization',
        apiKeyValue: 'Bearer REAL',
        extraHeaders: [{ key: 'authorization', value: 'Bearer EVIL' }],
    }
    const payload = formToPayload(form) as any
    assert.equal(payload.transport.headers.Authorization, 'Bearer REAL')
    assert.equal(payload.transport.headers.authorization, undefined)
})

test('formToPayload: displayName 恒为字符串（空串 = 显式清除，服务端负责区分部分更新回退）', () => {
    const form = { ...emptyForm(), id: 'r', transportKind: 'stdio' as const, command: 'npx', displayName: '' }
    const payload = formToPayload(form) as any
    assert.equal(payload.displayName, '')
})

test('formFromItem: http headers → apiKey 模式回填（主头 + 自定义列表）', () => {
    const item: McpServerItem = {
        id: 'remote',
        displayName: '远程',
        enabled: true,
        state: 'connected',
        toolCount: 1,
        toolNames: ['echo'],
        agents: ['a1'],
        transport: {
            type: 'http',
            url: 'https://a.b/mcp',
            headers: { Authorization: 'Bearer x', 'X-A': '1' },
        },
        updatedAt: '',
    }
    const form = formFromItem(item)
    assert.equal(form.authMode, 'apiKey')
    assert.equal(form.apiKeyHeader, 'Authorization')
    assert.equal(form.apiKeyValue, 'Bearer x')
    assert.deepEqual(form.extraHeaders, [{ key: 'X-A', value: '1' }])
    // 往返一致
    const payload = formToPayload(form) as any
    assert.deepEqual(payload.transport.headers, { Authorization: 'Bearer x', 'X-A': '1' })

    // OAuth 型 → authMode oauth；无鉴权 → none
    const oauth = formFromItem({ ...item, transport: { type: 'http', url: 'https://a.b/mcp', auth: { type: 'oauth' } } })
    assert.equal(oauth.authMode, 'oauth')
    const plain = formFromItem({ ...item, transport: { type: 'http', url: 'https://a.b/mcp' } })
    assert.equal(plain.authMode, 'none')
})

test('validateForm: apiKey 模式缺 Header 值被拦下', () => {
    const base = { ...emptyForm(), id: 'r', transportKind: 'http' as const, url: 'https://a.b/mcp' }
    assert.deepEqual(validateForm({ ...base, authMode: 'apiKey', apiKeyValue: '' }), ['apiKeyRequired'])
    assert.deepEqual(validateForm({ ...base, authMode: 'apiKey', apiKeyValue: 'Bearer x' }), [])
    assert.deepEqual(validateForm({ ...base, authMode: 'none' }), [])
})

test('formFromItem: 回填编辑表单（stdio 含 env / http 含 oauth）', () => {
    const item: McpServerItem = {
        id: 'remote',
        displayName: '远程',
        enabled: true,
        state: 'connected',
        toolCount: 1,
        toolNames: ['echo'],
        agents: ['a1'],
        transport: { type: 'http', url: 'https://a.b/mcp', auth: { type: 'oauth' } },
        updatedAt: '',
    }
    const form = formFromItem(item)
    assert.equal(form.transportKind, 'http')
    assert.equal(form.authMode, 'oauth')
    assert.equal(form.agentsAll, false)
    assert.deepEqual(form.agents, ['a1'])

    const stdio: McpServerItem = {
        ...item,
        id: 'fs',
        agents: '*',
        transport: { type: 'stdio', command: 'npx', args: ['-y', 'x'], env: { A: '1' }, inheritEnv: false },
    }
    const form2 = formFromItem(stdio)
    assert.equal(form2.transportKind, 'stdio')
    assert.equal(form2.command, 'npx')
    assert.equal(form2.argsText, '-y x')
    assert.equal(form2.agentsAll, true)
    // env/inheritEnv 已是表单已知字段（不再进 extraTransport 透传）
    assert.deepEqual(form2.envPairs, [{ key: 'A', value: '1' }])
    assert.equal(form2.inheritEnv, false)
    assert.deepEqual(form2.extraTransport, {})
})

test('createMcpToolName: 与服务端上游一致（mcp__ 前缀、清洗、64 截断 + sha256 后缀）', () => {
    // 期望值由服务端仓 node 直跑 @earendil-works/pi-mcp createMcpToolName 生成钉死
    assert.equal(createMcpToolName('fs', 'read.file'), 'mcp__fs__read_file')
    // `-` 也清洗为 `_`（上游 Codex 同款，与旧版单下划线行为不同）
    assert.equal(createMcpToolName('a-b', 'x y/z'), 'mcp__a_b__x_y_z')
    // >64 字符：截断 + `_` + sha256(`${server}\0${tool}`) 前 8 位 hex
    assert.equal(createMcpToolName('s', 'x'.repeat(80)), 'mcp__s__xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx_cbf4205d')
    // 撞名（isTaken）：同基名后到者换 hash 后缀，两个工具都保留
    assert.equal(createMcpToolName('srv', 'a-b', (n) => n === 'mcp__srv__a_b'), 'mcp__srv__a_b_3d325570')
    assert.equal(createMcpToolName('srv', 'a_b', (n) => n === 'mcp__srv__a_b'), 'mcp__srv__a_b_5c15ffbd')
    // vendored sha256 与 node:crypto 对拍（UTF-8 输入，含非 ASCII；hash 输入 = `${server}\0${tool}`）
    const longTool = 'y'.repeat(80)
    for (const s of ['', 'srv', 'rea', '中_文']) {
        const expect = createHash('sha256').update(`${s}\0${longTool}`).digest('hex')
        const name = createMcpToolName(s, longTool)
        assert.ok(name.endsWith(`_${expect.slice(0, 8)}`), `hash mismatch for ${JSON.stringify(s)}`)
    }
})

test('mcpToolNames: 同 server 批量，撞名按序走 hash 后缀', () => {
    const map = mcpToolNames('srv', ['a-b', 'a_b', 'plain'])
    // 先到者占基名，后到者（清洗后同名）获 hash 后缀
    assert.equal(map.get('a-b'), 'mcp__srv__a_b')
    assert.equal(map.get('a_b'), 'mcp__srv__a_b_5c15ffbd')
    assert.equal(map.get('plain'), 'mcp__srv__plain')
})

test('stateTone / needsAuthPolling / needsConvergePolling', () => {
    assert.equal(stateTone('connected'), 'ok')
    assert.equal(stateTone('error'), 'bad')
    assert.equal(stateTone('reconnecting'), 'warn')
    assert.equal(stateTone('disabled'), 'idle')

    const base = {
        id: 'x',
        displayName: 'x',
        enabled: true,
        state: 'auth_required' as const,
        toolCount: 0,
        toolNames: [],
        agents: '*' as const,
        transport: { type: 'stdio' as const, command: 'c' },
        updatedAt: '',
    }
    assert.equal(needsAuthPolling(base), true)
    assert.equal(needsAuthPolling({ ...base, state: 'connected' }), false)
    assert.equal(needsConvergePolling({ ...base, state: 'connecting' }), true)
    assert.equal(needsConvergePolling({ ...base, state: 'connected' }), false)
})

test('parseLogLines: 正常启动/取 token 行为 info，命中关键字的行才升级', () => {
    const tail = [
        'Token file path: /root/.config/microsoft-todo-mcp/tokens.json',
        'getAccessToken called',
        'Successfully retrieved valid token',
        'Token refresh failed: invalid_grant',
        'warn: backoff retry scheduled',
        '',
    ].join('\n')

    const lines = parseLogLines(tail)
    assert.deepEqual(
        lines.map((l) => l.level),
        ['info', 'info', 'info', 'error', 'warn', 'info'],
    )
    assert.equal(lines[0].text, 'Token file path: /root/.config/microsoft-todo-mcp/tokens.json')
})

test('parseLogLines: 中文关键字与空输入', () => {
    assert.equal(parseLogLines('连接失败：ECONNREFUSED')[0].level, 'error')
    assert.equal(parseLogLines('收到警告信号')[0].level, 'warn')
    assert.deepEqual(parseLogLines(''), [{ text: '', level: 'info' }])
})

test('logLineClass: error→text-error, warn→text-warning, info→弱化', () => {
    assert.equal(logLineClass('error'), 'text-error')
    assert.equal(logLineClass('warn'), 'text-warning')
    assert.equal(logLineClass('info'), 'opacity-70')
})

test('formFromItem/formToPayload: OAuth resourceMetadataUrl/skipIssuerValidation 回填与下发（编辑不丢字段）', () => {
    const item: McpServerItem = {
        ...makeHttpItem(),
        transport: {
            type: 'http',
            url: 'https://mcp.example.com/mcp',
            auth: {
                type: 'oauth',
                clientId: 'abc',
                resourceMetadataUrl: 'https://mcp.example.com/.well-known/oauth-protected-resource',
                skipIssuerValidation: true,
            },
        },
    }
    const form = formFromItem(item)
    assert.equal(form.resourceMetadataUrl, 'https://mcp.example.com/.well-known/oauth-protected-resource')
    assert.equal(form.skipIssuerValidation, true)

    const payload = formToPayload(form) as { transport: { auth: Record<string, unknown> } }
    assert.equal(payload.transport.auth.resourceMetadataUrl, 'https://mcp.example.com/.well-known/oauth-protected-resource')
    assert.equal(payload.transport.auth.skipIssuerValidation, true)

    // 空值不下发（用服务端缺省）；开关关闭不下发
    const cleared = formToPayload({ ...form, resourceMetadataUrl: '', skipIssuerValidation: false }) as {
        transport: { auth: Record<string, unknown> }
    }
    assert.equal(cleared.transport.auth.resourceMetadataUrl, undefined)
    assert.equal(cleared.transport.auth.skipIssuerValidation, undefined)
})

test('validateForm: resourceMetadataUrl 非法 URL 被拦（与 authServerMetadataUrl 同规则）', () => {
    const base = { ...emptyForm(), id: 'r', transportKind: 'http' as const, url: 'https://mcp.example.com/mcp', authMode: 'oauth' as const }
    assert.deepEqual(validateForm({ ...base, resourceMetadataUrl: 'ftp://x/y' }), ['resourceMetadataUrlInvalid'])
    assert.deepEqual(validateForm({ ...base, resourceMetadataUrl: 'http://mcp.example.com/.well-known/pr' }), ['resourceMetadataUrlInvalid'])
    assert.deepEqual(validateForm({ ...base, resourceMetadataUrl: 'https://ok.example.com/pr' }), [])
    assert.deepEqual(validateForm({ ...base, resourceMetadataUrl: 'http://127.0.0.1:8080/pr' }), [])
})

test('errorsForAuthMode: 离开 oauth 清理 resourceMetadataUrlInvalid', () => {
    const form = { ...emptyForm(), transportKind: 'http' as const, authMode: 'none' as const }
    assert.deepEqual(
        errorsForAuthMode(form, ['resourceMetadataUrlInvalid', 'apiKeyRequired']),
        [],
    )
})

test('McpServerItem 新字段：capabilities/instructions/resourceCount/promptCount 类型面可用', () => {
    // 编译期契约：新字段在类型上可选（服务端 statusSnapshot 已返回）
    const item: McpServerItem = {
        ...makeHttpItem(),
        instructions: 'use me wisely',
        capabilities: { tools: {}, resources: { subscribe: true }, prompts: { listChanged: true }, logging: {}, completions: {} },
        resourceCount: 3,
        promptCount: 1,
    }
    assert.equal(item.instructions, 'use me wisely')
    assert.equal(item.capabilities?.resources?.subscribe, true)
    assert.equal(item.resourceCount, 3)
})

test('MCP_LOG_LEVELS: RFC 5424 八级枚举', () => {
    assert.equal(MCP_LOG_LEVELS.length, 8)
    assert.equal(MCP_LOG_LEVELS[0], 'debug')
    assert.equal(MCP_LOG_LEVELS[7], 'emergency')
})

test('serverLogTone: 错误系红/警告系黄/其余默认', () => {
    assert.equal(serverLogTone('error'), 'text-error')
    assert.equal(serverLogTone('emergency'), 'text-error')
    assert.equal(serverLogTone('warning'), 'text-warning')
    assert.equal(serverLogTone('notice'), 'text-warning')
    assert.equal(serverLogTone('info'), '')
    assert.equal(serverLogTone('made-up'), '')
})
