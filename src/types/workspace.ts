export type DiffMode = 'unstaged' | 'staged' | 'commit' | 'untracked'

export type ViewerTarget =
    | { type: 'file'; path: string; preview?: boolean | 'visual'; directoryId?: string }
    | { type: 'agent-file'; path: string; preview?: boolean | 'visual' }
    | { type: 'absolute'; path: string; preview?: boolean | 'visual' }
    | { type: 'text'; content: string; title?: string; language?: string }
    | { type: 'diff'; repo: string; directoryId?: string; mode: DiffMode; file: string; ref?: string }
