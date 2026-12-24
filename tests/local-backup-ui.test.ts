import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"

const source = readFileSync(new URL("../src/components/settings/LocalBackupPanel.vue", import.meta.url), "utf8")
const action = source.match(/^async function run\(\) \{[\s\S]*?^}/m)?.[0]
assert.ok(action)
const makeRun = new Function("context", "with (context) {\n" + stripTypeScriptTypes(action) + "\nreturn run\n}")

class BackupRequestError extends Error {
    readonly status: number
    readonly code?: string
    constructor(status: number, message: string, code?: string) { super(message); this.status=status; this.code=code }
}

async function failed(err: Error, operation = "restore") {
    let calls = 0
    const state = {
        canRun:{value:true}, mode:{value:operation}, archive:{value:"fixture.seedbackup"}, parent:{value:"D:/fixture"}, targetDirectory:{value:"D:/new"},
        password:{value:"synthetic password"}, confirmation:{value:"synthetic password"}, credentialPassword:{value:""}, needsCredentialPassword:{value:false}, retainedRestoreTarget:{value:""}, acknowledged:{value:true},
        available:{value:true}, running:{value:false}, error:{value:""}, summary:{value:null},
        BackupRequestError, tr:(zh:string)=>zh,
        request:async()=> { calls++;throw err },
        clearSecrets:()=>{state.password.value="";state.confirmation.value="";state.credentialPassword.value=""},
    }
    await makeRun(state)()
    assert.equal(calls,1,"no automatic retry")
    assert.equal(state.password.value,"")
    assert.equal(state.confirmation.value,"")
    assert.equal(state.acknowledged.value,false)
    assert.equal(state.running.value,false)
    return state
}

test("definite verification failure is localized and allows a manual retry without refreshing", async () => {
    const r=await failed(new BackupRequestError(422,"Incorrect password or damaged backup"))
    assert.equal(r.available.value,true)
    assert.match(r.error.value,/密码错误或备份文件损坏/)
    const input=await failed(new BackupRequestError(400,"bad path"))
    assert.equal(input.available.value,true)
    assert.match(input.error.value,/路径或密码/)
})

test("transport uncertainty, permission and busy failures still require explicit refresh", async () => {
    for(const err of [new TypeError("network disconnected"),new BackupRequestError(409,"busy"),new BackupRequestError(401,"expired"),new BackupRequestError(403,"forbidden")]) {
        assert.equal((await failed(err)).available.value,false)
    }
})

test("stable overlap and size codes give relevant guidance rather than interpreting English prose", async () => {
    const overlap=await failed(new BackupRequestError(409,"irrelevant English text","backup_workspace_overlap"),"create")
    assert.equal(overlap.available.value,false)
    assert.match(overlap.error.value,/工作区与持久数据目录重叠/)
    const size=await failed(new BackupRequestError(422,"irrelevant English text","backup_config_too_large"))
    assert.equal(size.available.value,true)
    assert.match(size.error.value,/32 MiB/)
})

test("restore requests the original encryption password only if the archive password cannot unlock credentials", async () => {
    const state=await failed(new BackupRequestError(409,"recovery needed","backup_credential_password_required"))
    assert.equal(state.needsCredentialPassword.value,true)
    assert.equal(state.available.value,true)
    assert.equal(state.credentialPassword.value,"")
    assert.match(state.error.value,/原加密密码/)
})

test("published restore with key-install failure retains the target and forbids retry",async()=>{
    const state=await failed(new BackupRequestError(409,"key unavailable","backup_credential_key_install_failed"))
    assert.equal(state.retainedRestoreTarget.value,"D:/new")
    assert.equal(state.available.value,false)
    assert.equal(state.needsCredentialPassword.value,false)
    assert.match(state.error.value,/recover-key/)
    assert.match(state.error.value,/D:\/new/)
    assert.match(source,/targetDirectory.value !== retainedRestoreTarget.value/)
    assert.match(source,/retainedRestoreNotice && !error/)
})
