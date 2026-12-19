import { computed, getCurrentScope, onScopeDispose, ref } from "vue";
import { ApiError, apiGet } from "./api-client";

export interface WorkspaceResolvePayload {
    resolved: { path: string; basename: string; isGit: boolean };
    seedcode: {
        hasSkills: boolean; hasExtensions: boolean;
        hasPrompts: boolean; hasTools: boolean;
    };
    boundAgents: Array<{ id: string; name: string }>;
    warnings: string[];
}

/**
 * 校验失败分类：
 * - not_exists / not_dir / invalid：服务端明确返回的路径错误码；
 * - server：服务端可达但处理失败（500、未知 errorCode、非法信封等），与路径本身无关；
 * - network：请求根本没到业务处理（断网/DNS/CORS/abort，或 0 / 502 / 503 / 504 网关断连）。
 */
export type WorkspacePathError = "not_exists" | "not_dir" | "invalid" | "server" | "network";

type WorkspacePathErrorCode = Exclude<WorkspacePathError, "server" | "network">;

const WORKSPACE_PATH_ERROR_CODES = new Set<WorkspacePathErrorCode>([
    "not_exists",
    "not_dir",
    "invalid",
]);

/** 网关/连接层状态：0 = 请求未发出（如 apiBaseUrl 未配置），502/503/504 = 反代/网关上游不可达。 */
const GATEWAY_STATUS_CODES = new Set([0, 502, 503, 504]);

/**
 * 校验异常 → WorkspacePathError。
 * 非 ApiError（fetch 原生 TypeError / abort 等）= 真正的网络失败；
 * ApiError 先按已知 errorCode 精确映射，再按网关断连状态码归 network，其余（500、未知 errorCode 等）归 server。
 */
export function toWorkspacePathError(e: unknown): WorkspacePathError {
    if (!(e instanceof ApiError)) return "network";
    const code = e.errorCode;
    if (code && WORKSPACE_PATH_ERROR_CODES.has(code as WorkspacePathErrorCode)) {
        return code as WorkspacePathErrorCode;
    }
    if (GATEWAY_STATUS_CODES.has(e.code)) return "network";
    return "server";
}

/**
 * 工作区绑定校验状态机（spec §5.1）。
 * 文件夹在远程服务器上：输入的是服务器路径，校验完全依赖
 * GET /api/workspace/resolve；防抖串行化请求，仅最新输入的结果生效。
 *
 * apiGet 语义（api-client.ts）：成功时已自动解包 envelope、resolve payload 本体；
 * HTTP !ok / body.ok===false / 网络拒绝均 throw（ApiError.message 携带服务端 error 串）。
 * 校验失败属防抖字段级反馈，统一传 silent=true 避免全局 toast。
 */
export function useWorkspaceBinding(options?: {
    agentId?: () => string | undefined;
    debounceMs?: number;
}) {
    const debounceMs = options?.debounceMs ?? 500;
    const path = ref("");
    const checking = ref(false);
    const result = ref<WorkspaceResolvePayload | null>(null);
    const error = ref<WorkspacePathError | null>(null);

    const basename = computed(() => result.value?.resolved.basename ?? "");
    const boundAgents = computed(() => result.value?.boundAgents ?? []);

    let seq = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function validate(value: string): Promise<void> {
        const mine = ++seq;
        checking.value = true;
        try {
            const agentId = options?.agentId?.();
            const qs = `path=${encodeURIComponent(value)}${agentId ? `&agentId=${encodeURIComponent(agentId)}` : ""}`;
            const res = await apiGet<WorkspaceResolvePayload>(`/api/workspace/resolve?${qs}`, true);
            if (mine !== seq) return; // 过期响应丢弃
            result.value = res; // apiGet 已解包，res 即 payload
            error.value = null;
        } catch (e) {
            if (mine === seq) {
                error.value = toWorkspacePathError(e);
                result.value = null;
            }
        } finally {
            if (mine === seq) checking.value = false;
        }
    }

    function setPath(v: string): void {
        seq++; // 无条件作废在途请求：非空重入同样作废（模态复用窗口期，旧路径的迟到响应不得穿透 seq 检查）
        path.value = v;
        if (timer) {
            clearTimeout(timer);
            timer = undefined;
        }
        if (!v.trim()) {
            checking.value = false;
            result.value = null;
            error.value = null;
            return;
        }
        checking.value = true; // 非空输入进入防抖即置「校验中」，直到该次校验落定才复位
        // 排程新校验即同步清旧结果：防抖+RTT 窗口内旧路径的 result 不得继续门控
        // canNext/「更新绑定」/「创建并开始」
        result.value = null;
        error.value = null;
        timer = setTimeout(() => {
            timer = undefined;
            void validate(v.trim());
        }, debounceMs);
    }

    if (getCurrentScope()) {
        onScopeDispose(() => {
            seq++;
            if (timer) {
                clearTimeout(timer);
                timer = undefined;
            }
        });
    }

    return { path, checking, result, error, basename, boundAgents, setPath };
}
