/** Main workspace repos use their relative path; extra roots are explicit, never inferred. */
export type WorkspaceRepoRef = string | { directoryId: string; path: string }
export type ScopedRepoSummary = { path: string; directoryId?: string; directoryName?: string; repoIdentity?: string }
export const repoPath = (repo: WorkspaceRepoRef): string => typeof repo === 'string' ? repo : repo.path
export const repoDirectoryId = (repo: WorkspaceRepoRef): string | undefined => typeof repo === 'string' ? undefined : repo.directoryId
export const repoRef = (repo: ScopedRepoSummary): WorkspaceRepoRef => repo.directoryId === undefined ? repo.path : {directoryId:repo.directoryId,path:repo.path}
/** NUL cannot be part of a filesystem path, so main path keys and tuples cannot collide . */
export const repoKey = (repo: WorkspaceRepoRef): string => typeof repo === 'string' ? repo : '\0' + JSON.stringify([repo.directoryId,repo.path])
export function sameRepo(a: WorkspaceRepoRef | null | undefined,b: WorkspaceRepoRef | null | undefined):boolean {
    return a == null || b == null ? a == null && b == null : repoKey(a) === repoKey(b)
}
export function validRepoRef(value:unknown):value is WorkspaceRepoRef {
    return typeof value==='string' && !!value || !!value && typeof value==='object' &&
        typeof (value as any).directoryId==='string' && !!(value as any).directoryId &&
        typeof (value as any).path==='string' && !!(value as any).path
}
export function dedupeRepos<T extends ScopedRepoSummary>(rows:readonly T[], preferred?:WorkspaceRepoRef|null):T[] {
    const out:T[]=[]
    const seen=new Map<string,number>()
    for (const row of rows) {
        // An unresolved identity is not evidence another directory is the same repository.
        const id=row.repoIdentity
        if (!id) { out.push(row); continue }
        const index=seen.get(id)
        if(index===undefined){seen.set(id,out.length);out.push(row)}
        else if(preferred != null && sameRepo(repoRef(row),preferred))out[index]=row
    }
    return out
}
