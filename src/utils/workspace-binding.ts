/**
 * 校验失败分类：
 * - not_exists / not_dir / invalid：服务端明确返回的路径错误码；
 * - server：服务端可达但处理失败（500、未知 errorCode、非法信封等），与路径本身无关；
 * - network：请求根本没到业务处理（断网/DNS/CORS/abort，或 0 / 502 / 503 / 504 网关断连）。
 */
export type WorkspacePathError = "not_exists" | "not_dir" | "invalid" | "server" | "network";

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
