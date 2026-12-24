import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { initializeFreshCredentials, validInitialCredentialPassword, canContinueInitialCredentials } from '../src/utils/setup-credential-migration.ts'

const password='synthetic setup password'
test('blank setup password skips native encryption and restart on any gateway',async()=>{
    let calls=0
    for(const eligible of [true,false])await initializeFreshCredentials('','',eligible,async()=>{calls++},async()=>{calls++})
    assert.equal(calls,0)
    assert.equal(validInitialCredentialPassword('',''),true)
})
test('fresh local setup uses exact native action and waits for running after confirmation',async()=>{
    const trace:unknown[]=[]
    await initializeFreshCredentials(password,password,true,async(cmd,args)=>{trace.push({cmd,args});return {state:'enabled'}},async()=>{trace.push('running')})
    assert.deepEqual(trace,[{cmd:'credential_migrate',args:{options:{action:'initialize-fresh',confirmed:true,recoveryPassword:password}}},'running'])
})
test('nonfresh or remote, mismatched, weak or oversized password never invokes migration',async()=>{
    let calls=0;const invoke=async()=>{calls++;return {state:'enabled'}}
    for(const [pw,confirm,eligible] of [[password,password,false],[password,'other',true],['short','short',true],['','nonempty',true],['😀'.repeat(257),'😀'.repeat(257),true]] as const) await assert.rejects(initializeFreshCredentials(pw,confirm,eligible,invoke,async()=>{calls++}))
    assert.equal(calls,0)
})
test('native failure or unconfirmed result never proceeds to setup models',async()=>{
    let after=0;const wait=async()=>{after++}
    await assert.rejects(initializeFreshCredentials(password,password,true,async()=>{throw Error('synthetic failure')},wait))
    await assert.rejects(initializeFreshCredentials(password,password,true,async()=>({state:'plaintext'}),wait))
    assert.equal(after,0)
    const source=readFileSync(new URL('../src/views/SetupView.vue',import.meta.url),'utf8')
    assert.match(source,/isDesktopTauri && localServer\.bundled && isLocalMode\.value && !showRemoteForm\.value/)
    assert.match(source,/status\.fresh === true && status\.state === 'plaintext'/)
    assert.match(source,/finally \{ clearSetupEncryption\(\) \}/)
    assert.match(source,/v-if="freshEncryption"/)
})

test('an unconfirmed encryption attempt requires a valid retry or an explicit continuation, not empty inputs',()=>{
    assert.equal(canContinueInitialCredentials('','',false),true)
    assert.equal(canContinueInitialCredentials('','',true),false)
    assert.equal(canContinueInitialCredentials(password,password,true),true)
    assert.equal(canContinueInitialCredentials(password,'other',true),false)
    const source=readFileSync(new URL('../src/views/SetupView.vue',import.meta.url),'utf8')
    assert.match(source,/setupEncryptionRetry.value = true\s+clearSetupEncryption/)
    assert.match(source,/modelEncryptionRetry.value = true\s+modelEncryptionUncertain.value = true/)
    assert.match(source,/!result.acknowledged/)
    assert.match(source,/@click="resolveSetupEncryptionRetry"/)
    assert.match(source,/@click="resolveModelEncryptionRetry"/)
    assert.match(source,/if \(isLoading.value \|\| !validSetupEncryption.value\) return/)
})
