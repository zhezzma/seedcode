import test from 'node:test'
import assert from 'node:assert/strict'
import { createPinia,setActivePinia } from 'pinia'
import { dedupeRepos,repoRef,sameRepo } from '../src/utils/workspace-repo.ts'

const mainIdentity='a'.repeat(64), extraIdentity='b'.repeat(64)
const related={id:'related',name:'Related project',path:'D:/related'}
const alias={id:'overlap',name:'Overlap',path:'D:/main/repo'}
const status=(repoIdentity:string)=>({repoIdentity,branch:'main',upstream:null,head:'abc',ahead:0,behind:0,staged:[],unstaged:[],untracked:[]})

test('dedupes actual repository identity, preserves independent worktrees and exact explicitly selected alias',()=>{
    const rows=[{path:'.',repoIdentity:mainIdentity},{path:'.',directoryId:'related',repoIdentity:extraIdentity},{path:'nested',directoryId:'overlap',repoIdentity:mainIdentity}]
    assert.deepEqual(dedupeRepos(rows).map(repoRef),['.',{directoryId:'related',path:'.'}])
    assert.deepEqual(dedupeRepos(rows,{directoryId:'overlap',path:'nested'}).map(repoRef),[{directoryId:'overlap',path:'nested'},{directoryId:'related',path:'.'}])
    assert.equal(sameRepo('.', {directoryId:'related',path:'.'}),false)
})

test('actual scoped fetches and mutation URL, gateway A-B-A invalidates old capture and in-flight response',async()=>{
    const originalFetch=globalThis.fetch
    const originalStorage=globalThis.localStorage
    Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:()=>null,setItem:()=>{},removeItem:()=>{}}})
    setActivePinia(createPinia())
    const {useUiSettingsStore}=await import('../src/stores/setting.ts')
    const settings=useUiSettingsStore();settings.apiBaseUrl='http://localhost';settings.token='test-token'
    const {useWorkspaceGit}=await import('../src/composables/useWorkspaceGit.ts')
    const git=useWorkspaceGit()
    const roots=(gateway:string)=>({main:'D:/main',gateway:[gateway,'http://localhost','test-token'] as [string,string,string],extras:[related,alias]})
    const urls:URL[]=[]
    let hold=false
    let currentExtraIdentity=extraIdentity
    let release:((r:Response)=>void)|undefined
    const response=(payload:unknown)=>new Response(JSON.stringify({ok:true,payload}),{status:200})
    globalThis.fetch=(async(raw:string)=>{
        const url=new URL(raw); urls.push(url)
        const directoryId=url.searchParams.get('directoryId')
        if(url.pathname.endsWith('/repos'))return response({repos:[{name:'repo',path:'.',repoIdentity:directoryId===related.id?currentExtraIdentity:mainIdentity,branch:'main',head:'abc',dirty:0,ahead:0,behind:0}]})
        const expected=url.searchParams.get('expectedRepoIdentity')
        const identity=directoryId===related.id?currentExtraIdentity:mainIdentity
        if(expected && expected!==identity) return new Response(JSON.stringify({ok:false,error:'Repository has changed; refresh before retrying',errorCode:'repo_identity_changed'}),{status:409})
        if(url.pathname.endsWith('/status')){
            if(hold){hold=false;return await new Promise<Response>(resolve=>{release=resolve})}
            return response(status(directoryId===related.id?currentExtraIdentity:mainIdentity))
        }
        if(url.pathname.endsWith('/commit/files'))return response({files:[{path:directoryId?'extra.ts':'main.ts',status:'M'}]})
        return response({ok:true,head:'c'})
    }) as typeof fetch
    try{
        git.ensureAgent('coder',roots('A'))
        await git.loadRepos('coder',{refresh:true})
        assert.equal(git.repos.value.length,2)
        assert.equal(urls.filter(u=>u.pathname.endsWith('/repos')).length,3)
        assert.equal(urls.some(u=>u.searchParams.has('refresh')),false,'multi-root discovery must not fetch remote refs for all repos')
        const extra={directoryId:related.id,path:'.'}
        await git.loadStatus('coder',extra)
        const captured=git.captureRepo('coder',extra)
        assert.equal(captured(),true)
        await git.stage('coder',extra,['a.ts'])
        const stage=urls.find(u=>u.pathname.endsWith('/stage'))!
        assert.equal(stage.searchParams.get('directoryId'),related.id)
        assert.equal(stage.searchParams.get('repo'),'.')
        assert.equal(stage.searchParams.get('expectedRepoIdentity'),extraIdentity)
        // A mutation rejected by the real API wrapper invalidates the old
        // status and draft, without automatically adopting or writing the new repo.
        git.setCommitMessage(extra,'old repository commit')
        currentExtraIdentity='c'.repeat(64)
        await assert.rejects(()=>git.discard('coder',extra,['a.ts']),/Repository has changed/)
        assert.equal(git.status.value,null)
        assert.equal(git.getCommitMessage(extra),'')
        assert.equal(git.canMutate.value,false)
        assert.equal(git.statusErrorCode.value,'repo_identity_changed')
        const beforeBackground=urls.length
        assert.equal(await git.loadStatus('coder',extra),false)
        assert.equal(urls.length,beforeBackground)
        assert.equal(await git.loadStatus('coder',extra,{refresh:true}),true)
        assert.equal(git.status.value?.repoIdentity,currentExtraIdentity)
        assert.equal(git.canMutate.value,true)
        // Recovery is a read, not an unguarded fetch.
        assert.equal(urls.at(-1)?.searchParams.has('refresh'),false)
        assert.equal(urls.at(-1)?.searchParams.has('expectedRepoIdentity'),false)
        currentExtraIdentity=extraIdentity
        assert.equal(await git.loadStatus('coder',extra,{refresh:true}),false)
        assert.equal(git.status.value,null)
        assert.equal(git.statusErrorCode.value,'repo_identity_changed')
        assert.equal(await git.loadStatus('coder',extra,{refresh:true}),true)
        await git.loadLog('coder','.')
        const main=await git.loadCommitFiles('coder','.','same-sha')
        await git.loadLog('coder',extra)
        const other=await git.loadCommitFiles('coder',extra,'same-sha')
        assert.equal(main[0]?.path,'main.ts')
        assert.equal(other[0]?.path,'extra.ts')
        hold=true
        const pending=git.loadStatus('coder',extra)
        assert.ok(release)
        git.ensureAgent('coder',roots('B'))
        git.ensureAgent('coder',roots('A'))
        assert.equal(captured(),false,'A→B→A must invalidate original confirmation even for identical paths')
        release!(response(status(extraIdentity)))
        await pending
        assert.equal(git.status.value,null)
        await assert.rejects(()=>git.discard('coder',extra,['a.ts']),/identity unavailable/)
    }finally{
        git.reset()
        globalThis.fetch=originalFetch
        Object.defineProperty(globalThis,'localStorage',{configurable:true,value:originalStorage})
    }
})
