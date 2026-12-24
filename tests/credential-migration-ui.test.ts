import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'

const source = readFileSync(new URL('../src/components/settings/CredentialMigrationPanel.vue', import.meta.url), 'utf8')
const run = source.match(/^async function run\(\) \{[\s\S]*?^}/m)?.[0]
assert.ok(run)
const makeRun = new Function('context', 'with (context) {\n' + stripTypeScriptTypes(run.replace("const { invoke } = await import('@tauri-apps/api/core')", 'const { invoke } = native')) + '\nreturn run\n}')
const ref = <T>(value:T) => ({value})
async function execute(action:string, fail=false) {
    const calls: unknown[] = []
    const state = {
        canRun:ref(true),action:ref(action),needsBackup:ref(['migrate','import-and-migrate','change-password'].includes(action)),
        needsSource:ref(action==='import-and-migrate'),changingPassword:ref(action==='change-password'),needsRecoveryPassword:ref(action!=='recover-sync'),
        backupDirectory:ref('fixture-backup-dir'),sourceDirectory:ref('fixture-source-dir'),oldPassword:ref('synthetic old password'),recoveryPassword:ref('synthetic new password'),recoveryConfirmation:ref('synthetic new password'),confirmed:ref(true),
        running:ref(false),error:ref(''),result:ref<any>(undefined),status:ref<any>({recoveryConfigured:true}),disposed:false,
        assertLocal:()=>{},tr:(zh:string)=>zh,toast:{success:()=>{}},
        native: { invoke:async(cmd:string,args:unknown)=>{calls.push({cmd,args:structuredClone(args)});if(fail)throw new Error('test failure');return {state:'enabled'} } },
        clearSecrets:()=>{state.oldPassword.value='';state.recoveryPassword.value='';state.recoveryConfirmation.value='';state.confirmed.value=false},
        resetForm:()=>state.clearSecrets(),
    }
    await makeRun(state)()
    assert.equal(state.oldPassword.value,'');assert.equal(state.recoveryPassword.value,'');assert.equal(state.recoveryConfirmation.value,'');assert.equal(state.confirmed.value,false);assert.equal(state.running.value,false)
    assert.equal(calls.length,1,'no automatic retry')
    return {state,calls}
}
test('first enable and join use one recovery password; no raw key or separate backup password',async()=>{
    const base = {confirmed:true,backupDirectory:'fixture-backup-dir',recoveryPassword:'synthetic new password'}
    assert.deepEqual((await execute('migrate')).calls,[{cmd:'credential_migrate',args:{options:{action:'migrate',...base}}}])
    assert.deepEqual((await execute('import-and-migrate')).calls,[{cmd:'credential_migrate',args:{options:{action:'import-and-migrate',...base,sourceDirectory:'fixture-source-dir'}}}])
})
test('change password sends old and new, recovery uses local data and rollback needs no password',async()=>{
    const f=async(action:string)=>(await execute(action)).calls
    assert.deepEqual(await f('change-password'),[{cmd:'credential_migrate',args:{options:{action:'change-password',confirmed:true,backupDirectory:'fixture-backup-dir',oldPassword:'synthetic old password',newPassword:'synthetic new password'}}}])
    assert.deepEqual(await f('recover'),[{cmd:'credential_migrate',args:{options:{action:'recover',confirmed:true,recoveryPassword:'synthetic new password'}}}])
    assert.deepEqual(await f('recover-sync'),[{cmd:'credential_migrate',args:{options:{action:'recover-sync',confirmed:true}}}])
})
test('uncertain failure clears inputs and invalidates previously loaded status',async()=>{
    const {state}=await execute('migrate',true)
    assert.equal(state.status.value,undefined)
    assert.equal(state.error.value,'test failure')
})
test('wizard does not expose native recovery file or remote HTTP and is available from boot failure overlay',()=>{
    assert.doesNotMatch(source,/recoveryOutput|recoveryInput|export-recovery|localStorage|fetch\(/)
    assert.match(source,/isDesktopTauri && localServer\.bundled && effectiveGatewayMode\(\) === 'local'/)
    const root=readFileSync(new URL('../src/App.vue',import.meta.url),'utf8')
    assert.match(root,/v-if="bootFailedVisible"[\s\S]*CredentialMigrationPanel[^>]+standalone/)
})
