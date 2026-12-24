import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { CredentialOperationError, credentialRejectionMessage, credentialOperationComplete, credentialProtectionStatus, runCredentialProtection, secureCredentialGateway, sameCredentialGateway, type CredentialProtectionStatus } from '../src/utils/credential-protection.ts'
const gateway={id:'local',apiBaseUrl:'http://127.0.0.1:18789',token:'synthetic-owner'}
const plaintext:CredentialProtectionStatus={state:'plaintext',fresh:false,recoveryConfigured:false,busy:false,canManage:true,secure:true,bootId:'old',revision:'a'}
const enabled:CredentialProtectionStatus={...plaintext,state:'enabled',recoveryConfigured:true,bootId:'new',revision:'b'}
const ok=(payload:unknown)=>Response.json({ok:true,payload})
test('safe transport preflight and exact gateway identity',()=>{
    for(const url of ['https://example.test','http://127.0.0.2:18789','http://[::1]:18789','http://localhost:18789'])
        assert.equal(secureCredentialGateway({...gateway,apiBaseUrl:url}),true)
    for(const url of ['http://192.168.0.2:18789','http://example.test','http://127.example.test','https://user:pass@example.test','https://example.test/#token=a'])
        assert.equal(secureCredentialGateway({...gateway,apiBaseUrl:url}),false)
    assert.equal(sameCredentialGateway(gateway,{...gateway}),true)
    assert.equal(sameCredentialGateway(gateway,{...gateway,token:'other'}),false)
})
test('denied owner, busy, and stale phase cannot transmit password',async()=>{
    const original=globalThis.fetch;let calls=0;globalThis.fetch=async()=>{calls++;return ok({accepted:true})}
    try {
        const abort=new AbortController()
        for(const [target,state] of [[gateway,{...plaintext,canManage:false}],[gateway,{...plaintext,busy:true}],[gateway,{...plaintext,reason:'extension-update-required',blockedExtensions:['memory']}],[gateway,enabled]] as const)
            await assert.rejects(runCredentialProtection(target,state,{action:'enable',confirmed:true,password:'synthetic password'},abort.signal,()=>{},0,1))
        assert.equal(calls,0)
    } finally {globalThis.fetch=original}
})
test('HTTP LAN permits only one POST, pinned authenticated URL, no redirects, poll until new boot verifies state',async()=>{
    const original=globalThis.fetch;const trace:string[]=[];let polls=0
    globalThis.fetch=async(input,init)=>{
        assert.equal(init?.redirect,'error');assert.equal(init?.credentials,'omit')
        assert.equal((init?.headers as Record<string,string>).Authorization,'Bearer synthetic-owner')
        assert.match(String(input),/^http:\/\/192\.168\.3\.2:18789\/api\/credential-protection\//)
        trace.push(init?.method||'')
        if(init?.method==='POST'){assert.deepEqual(JSON.parse(String(init.body)),{action:'enable',confirmed:true,password:'synthetic password'});return ok({accepted:true})}
        polls++;return ok(polls===1?{...enabled,secure:false,bootId:'old'}:{...enabled,secure:false})
    }
    try {
        const operation={action:'enable' as const,confirmed:true as const,password:'synthetic password'}
        const result=await runCredentialProtection({...gateway,apiBaseUrl:'http://192.168.3.2:18789'},{...plaintext,secure:false},operation,new AbortController().signal,()=>{},0,2)
        assert.deepEqual(trace,['POST','GET','GET']);assert.equal(result.status.bootId,'new');assert.equal(operation.password,'')
    } finally {globalThis.fetch=original}
})
test('lost acknowledgement uses status only; unchanged revision never confirms a password change',async()=>{
    const original=globalThis.fetch;const trace:string[]=[]
    globalThis.fetch=async(_,init)=>{trace.push(init?.method||'');if(init?.method==='POST')throw new Error('disconnect');return ok({...enabled,bootId:'another'})}
    try {
        const operation={action:'change-password' as const,confirmed:true as const,oldPassword:'old synthetic password',newPassword:'new synthetic password'}
        await assert.rejects(runCredentialProtection(gateway,enabled,operation,new AbortController().signal,()=>{},0,2))
        assert.deepEqual(trace,['POST','GET','GET']);assert.equal(operation.oldPassword,'');assert.equal(operation.newPassword,'')
        assert.equal(credentialOperationComplete(enabled,{...enabled,bootId:'another',revision:'c'},'change-password'),true)
    } finally {globalThis.fetch=original}
})
test('settings live panel is common, boot recovery native only, malformed status rejected',async()=>{
    const settings=readFileSync(new URL('../src/views/SettingsView.vue',import.meta.url),'utf8')
    assert.match(settings,/<CredentialProtectionPanel v-if="configStore.activeGateway"/)
    assert.doesNotMatch(settings,/<CredentialMigrationPanel/)
    const app=readFileSync(new URL('../src/App.vue',import.meta.url),'utf8')
    assert.match(app,/<CredentialMigrationPanel[^>]*standalone/)
    const original=globalThis.fetch;globalThis.fetch=async()=>ok({state:'plaintext'})
    try{await assert.rejects(credentialProtectionStatus(gateway,new AbortController().signal))}finally{globalThis.fetch=original}
})

test('outdated critical extensions remain visible as blockers with refresh and no password admission', async()=>{
    const panel=readFileSync(new URL('../src/components/settings/CredentialProtectionPanel.vue',import.meta.url),'utf8')
    assert.match(panel,/status.reason === 'extension-update-required'/)
    assert.match(panel,/v-for="name in status.blockedExtensions"/)
    assert.match(panel,/@click="refresh"/)
    assert.match(panel,/This HTTP connection may expose your password/)
    assert.match(panel,/v-if="status.reason === 'extension-update-required'"/)
    const original=globalThis.fetch
    globalThis.fetch=async()=>ok({...plaintext,canManage:false,reason:'extension-update-required',blockedExtensions:['memory','mcp-server']})
    try {
        const status=await credentialProtectionStatus(gateway,new AbortController().signal)
        assert.deepEqual(status.blockedExtensions,['memory','mcp-server'])
    } finally {globalThis.fetch=original}
})
test('lost acknowledgement cannot be presented as a verified submitted password even when enabled state appears',async()=>{
    const original=globalThis.fetch
    globalThis.fetch=async(_,init)=>{if(init?.method==='POST')throw Error('disconnect');return ok(enabled)}
    try {
        const operation={action:'enable' as const,confirmed:true as const,password:'synthetic password'}
        const result=await runCredentialProtection(gateway,plaintext,operation,new AbortController().signal,()=>{},0,1)
        assert.equal(result.acknowledged,false)
        assert.equal(operation.password,'')
        const panel=readFileSync(new URL('../src/components/settings/CredentialProtectionPanel.vue',import.meta.url),'utf8')
        assert.match(panel,/success.value = result.acknowledged/)
        assert.match(panel,/submitted password is not verified/)
    } finally {globalThis.fetch=original}
})

test('shows safe specific rejection codes and does not retry or surface server-supplied text',async()=>{
    const original=globalThis.fetch;let calls=0
    try {
        globalThis.fetch=async()=>{calls++;return Response.json({ok:false,errorCode:'backup_workspace_overlap',error:'do not expose this raw text'}, {status:409})}
        const op={action:'enable' as const,confirmed:true as const,password:'synthetic password'}
        await assert.rejects(runCredentialProtection(gateway,plaintext,op,new AbortController().signal,()=>{},0,1), (error:unknown)=>{
            assert.ok(error instanceof CredentialOperationError)
            assert.equal(error.code,'backup_workspace_overlap')
            assert.match(credentialRejectionMessage(error,(_zh,en)=>en),/overlaps a separate workspace/)
            assert.doesNotMatch(error.message,/do not expose/)
            return true
        })
        assert.equal(calls,1);assert.equal(op.password,'')
        assert.match(credentialRejectionMessage(new CredentialOperationError(409,'unknown'),(_zh,en)=>en),/HTTP 409/)
    } finally {globalThis.fetch=original}
})