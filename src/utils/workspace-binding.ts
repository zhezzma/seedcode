import type { WorkspacePathError } from "../composables/useWorkspaceBinding";

/**
 * 工作区路径校验错误码 → i18n 键映射（workspaceBinding.* 键组，Task 2 落地）。
 * 独立成 utils 模块而非 .vue 内具名导出：<script setup> 不允许 ES 具名导出
 * （@vue/compiler-sfc 编译错误），且仓库测试从不 import .vue 模块。
 * 用 Record<WorkspacePathError, string> 穷举：WorkspacePathError 新增成员而漏配键时 tsc 直接报错。
 */
const ERROR_I18N_KEYS: Record<WorkspacePathError, string> = {
    "not_exists": "workspaceBinding.errNotExists",
    "not_dir": "workspaceBinding.errNotDir",
    "invalid": "workspaceBinding.errInvalid",
    "server": "workspaceBinding.errServer",
    "network": "workspaceBinding.errNetwork",
};

export function errorToI18nKey(e: WorkspacePathError | null): string | null {
    return e === null ? null : ERROR_I18N_KEYS[e];
}
