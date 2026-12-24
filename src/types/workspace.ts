export type DiffMode = 'unstaged' | 'staged' | 'commit' | 'untracked'

export type ViewerTarget =
    | { type: 'file'; path: string; preview?: boolean; directoryId?: string }
    | { type: 'agent-file'; path: string; preview?: boolean }
    | { type: 'absolute'; path: string; preview?: boolean }
    | { type: 'text'; content: string; title?: string; language?: string }
    | { type: 'diff'; repo: string; directoryId?: string; mode: DiffMode; file: string; ref?: string }
