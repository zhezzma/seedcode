/**
 * Monaco Setup 单例按需加载器。
 *
 * 独立于 monaco-languages.ts（绝不静态值导入 monaco-setup.ts），
 * 供 WorkspaceFileView 与 WorkspaceDiffEditor 共享同一加载 Promise，
 * 失败时自动清空缓存以便重试。
 */
export type MonacoSetup = typeof import('./monaco-setup')

let monacoSetupPromise: Promise<MonacoSetup> | null = null

export function loadMonacoSetup(): Promise<MonacoSetup> {
    return (monacoSetupPromise ??= import('./monaco-setup').catch((err) => {
        monacoSetupPromise = null
        throw err
    }))
}
