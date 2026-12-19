// node:test 风格（纯函数，无 mock/无 vue 响应性），纳入 `node --test` 回归基线。
// errorToI18nKey 按 Controller 裁定放在 src/utils/workspace-binding.ts（.vue 内具名导出不可行）。
import test from 'node:test'
import assert from 'node:assert/strict'

import { errorToI18nKey } from '../src/utils/workspace-binding.ts'
import type { WorkspacePathError } from '../src/composables/useWorkspaceBinding.ts'
import zhMessages from '../src/i18n/zh.ts'
import enMessages from '../src/i18n/en.ts'

test('errorToI18nKey: 错误码映射到 i18n 键', () => {
    assert.equal(errorToI18nKey('not_exists'), 'workspaceBinding.errNotExists')
    assert.equal(errorToI18nKey('not_dir'), 'workspaceBinding.errNotDir')
    assert.equal(errorToI18nKey('invalid'), 'workspaceBinding.errInvalid')
    assert.equal(errorToI18nKey('server'), 'workspaceBinding.errServer')
    assert.equal(errorToI18nKey('network'), 'workspaceBinding.errNetwork')
    assert.equal(errorToI18nKey(null), null)
})

test('errorToI18nKey: 穷举 WorkspacePathError 全部成员，返回的键在 zh/en 均存在', () => {
    // WorkspacePathError 的每个成员都必须有映射（WorkspacePathField 用 t(key!) 渲染，漏项会直接抛）
    const allErrors: WorkspacePathError[] = ['not_exists', 'not_dir', 'invalid', 'server', 'network']
    for (const e of allErrors) {
        const key = errorToI18nKey(e)
        assert.ok(key, `missing i18n key mapping for ${e}`)
        assert.ok(getPath(zhMessages, key), `zh 缺键 ${key}`)
        assert.ok(getPath(enMessages, key), `en 缺键 ${key}`)
    }
})

test('workspaceBinding i18n: 新增 errServer（server 与 network 文案区分），不残留已移除错误码 errForbidden', () => {
    assert.equal(zhMessages.workspaceBinding.errServer, '服务器校验工作区路径失败，请稍后重试')
    assert.equal(enMessages.workspaceBinding.errServer, 'Server failed to validate workspace path, please try again')
    assert.notEqual(zhMessages.workspaceBinding.errServer, zhMessages.workspaceBinding.errNetwork)
    assert.notEqual(enMessages.workspaceBinding.errServer, enMessages.workspaceBinding.errNetwork)
    assert.equal('errForbidden' in zhMessages.workspaceBinding, false)
    assert.equal('errForbidden' in enMessages.workspaceBinding, false)
})

function getPath(messages: Record<string, unknown>, key: string): unknown {
    return key.split('.').reduce<unknown>((node, part) =>
        (node as Record<string, unknown> | undefined)?.[part], messages)
}
