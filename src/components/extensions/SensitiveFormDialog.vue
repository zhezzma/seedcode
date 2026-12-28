<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { activeSensitiveForm, closeSensitiveForm, sensitiveFormGatewayIdentity, type SensitiveFormRequest } from '../../composables/extensions/sensitive-form'
import { parseSensitiveFormOpen, type FormCondition, type SensitiveFormOpen } from '../../extensions/sensitive-form-schema'
import { useUiSettingsStore } from '../../stores/setting'

const props = defineProps<{ prompt: SensitiveFormRequest }>()
const settings = useUiSettingsStore()
const identity = sensitiveFormGatewayIdentity()
const dialog = ref<HTMLDialogElement>()
const form = ref<HTMLFormElement>()
const schema = ref<SensitiveFormOpen>()
const values = ref<Record<string,string|boolean>>({})
const loading = ref(true), busy = ref(false), done = ref(false), message = ref('')
let closed = false, ticket = ''
const controller = new AbortController()
function validGateway() {
    const now = sensitiveFormGatewayIdentity()
    return now.id === identity.id && now.base === identity.base && now.token === identity.token
}
function valid() { return !closed && !controller.signal.aborted && activeSensitiveForm.value===props.prompt && validGateway() }
function clearInputs() {
    for (const key of Object.keys(typed))delete typed[key]
    revealed.value=new Set()
    for (const input of form.value?.querySelectorAll<HTMLInputElement>('input[type="password"],input[type="text"]') ?? []) input.value=''
}
function route(action:'open'|'submit'|'cancel') {
    return identity.base.replace(/\/+$/, '') + '/api/extensions/' + encodeURIComponent(props.prompt.extensionId) + '/sensitive-forms/' + encodeURIComponent(props.prompt.id) + '/' + action
}
function headers(){
    const h:Record<string,string>={'Cache-Control':'no-store','Content-Type':'application/json'}
    if(identity.token.trim()) h.Authorization='Bearer '+identity.token.trim()
    return h
}
async function request(action:'open'|'submit', body:object):Promise<unknown>{
    if(!valid())throw new Error('Form is no longer current')
    const response=await fetch(route(action), {method:'POST', headers:headers(),body:JSON.stringify(body),cache:'no-store',credentials:'omit',redirect:'error',signal:controller.signal})
    if(!valid()||!response.ok)throw new Error('Request rejected')
    const data=await response.json() as {ok?:boolean;payload?:unknown}
    if(!valid()||data.ok!==true)throw new Error('Request rejected')
    return data.payload
}
function release(){
    const t=ticket;ticket=''
    if(!t||!validGateway())return
    void fetch(route('cancel'),{method:'POST',headers:headers(),body:JSON.stringify({ticket:t}),cache:'no-store',credentials:'omit',redirect:'error'}).catch(()=>{})
}
function close(){
    if(closed)return
    clearInputs();release();closed=true;controller.abort();dialog.value?.close()
    document.removeEventListener('visibilitychange',hidden);closeSensitiveForm(props.prompt)
}
watch(()=>[settings.activeGatewayId,settings.apiBaseUrl,settings.token],close,{flush:'sync'})
function matches(c?:FormCondition){return !c||c.values.includes(String(values.value[c.field]??''))}
const fields=computed(()=>schema.value?.form.fields.filter(f=>matches(f.showWhen))??[])
// Typed credentials live in a plain (non-reactive) object so switching the mode
// dropdown preserves them across hidden/reshown fields; they are wiped with the
// DOM inputs on submit, close and cancel, never entering Vue reactive state.
const typed:Record<string,string>=Object.create(null)
const revealed=ref<ReadonlySet<string>>(new Set())
function onType(id:string,value:string){typed[id]=value}
function toggleReveal(id:string){const next=new Set(revealed.value);if(next.has(id))next.delete(id);else next.add(id);revealed.value=next}
async function initialize(){
    try{
        const result=parseSensitiveFormOpen(await request('open',{}))
        if(!valid())return
        ticket=result.ticket
        schema.value=result
        for(const f of result.form.fields)if(f.type==='checkbox'||f.type==='select')values.value[f.id]=f.defaultValue??(f.type==='checkbox'?false:'')
    }catch{if(valid())message.value='无法确认当前请求。请关闭表单并重新打开。'}
    finally{loading.value=false}
}
async function submit(){
    if(!valid()||busy.value||done.value||!ticket||!form.value)return
    const submitted:Record<string,string|boolean>=Object.create(null)
    const data=new FormData(form.value)
    for(const field of fields.value){
        if(field.disabled)continue
        const value=field.type==='checkbox'?Boolean(values.value[field.id]):field.type==='select'?String(values.value[field.id]??''):String(data.get(field.id)??'')
        if(field.required&&(!value||value==='')){message.value='请填写必填项。';return}
        submitted[field.id]=value
    }
    busy.value=true;message.value='';clearInputs()
    const t=ticket;ticket='' // no retries after an uncertain effect
    try{
        const r=await request('submit',{ticket:t,values:submitted})
        if(!r||typeof r!=='object')throw new Error('Unexpected response')
        const result=r as {message?:unknown;close?:unknown}
        done.value=true
        if(result.close===true){close();return}
        message.value=typeof result.message==='string'&&result.message.length<=1000?result.message:'操作已结束。请查看状态。'
    }catch{done.value=true;message.value='操作未确认，输入已清空。请检查当前状态后重新发起，不能自动重试。'}
    finally{for(const key of Object.keys(submitted))delete submitted[key];clearInputs();busy.value=false}
}
function hidden(){if(document.hidden)close()}
onMounted(()=>{dialog.value?.showModal();document.addEventListener('visibilitychange',hidden);void initialize()})
onBeforeUnmount(close)
</script>
<template>
<dialog ref="dialog" class="rounded-xl bg-base-100 text-base-content shadow-xl w-[94vw] max-w-md max-h-[90dvh] overflow-auto m-auto p-0" aria-modal="true" aria-label="可信敏感输入表单" data-testid="sensitive-form" @cancel.prevent="close">
    <div class="w-full p-4 flex flex-col gap-3">
        <div class="flex justify-between items-center gap-2"><h2 class="font-semibold">{{schema?.form.title??'敏感输入请求'}}</h2><button class="btn btn-ghost btn-sm btn-circle" aria-label="关闭" @click="close">×</button></div>
        <p class="text-xs text-base-content/70">由 SeedCode 宿主直接提交至 {{prompt.extensionId}} 扩展服务，不进入聊天或模型上下文。</p>
        <div v-if="loading" class="flex justify-center p-6"><span class="loading loading-spinner"/></div>
        <p v-if="message" class="text-sm" role="status">{{message}}</p>
        <form v-if="!loading&&!done&&schema" ref="form" class="flex flex-col gap-3" autocomplete="off" @submit.prevent="submit">
            <p v-if="schema.form.description" class="text-sm">{{schema.form.description}}</p>
            <div v-if="schema.form.info" class="rounded border border-base-300 p-2 text-sm break-all whitespace-pre-line">{{schema.form.info}}</div>
            <div v-for="f in fields" :key="f.id">
                <label v-if="f.type==='checkbox'" class="flex items-start gap-2 text-sm"><input type="checkbox" :name="f.id" v-model="values[f.id]" :disabled="busy||f.disabled" :required="f.required" class="checkbox checkbox-sm shrink-0 mt-0.5"/><span>{{f.label}}</span></label>
                <label v-else-if="f.type==='select'" class="form-control">{{f.label}}<select :name="f.id" :value="values[f.id]" :disabled="busy||f.disabled" :required="f.required" class="select select-sm w-full" @change="values[f.id]=($event.target as HTMLSelectElement).value"><option value="" disabled>请选择</option><option v-for="choice in f.options" :key="choice.value" :value="choice.value">{{choice.label}}</option></select></label>
                <label v-else>{{f.label}}<span v-if="f.type==='password'" class="relative block">
                    <input :type="revealed.has(f.id)?'text':'password'" :name="f.id" :value="typed[f.id]??''" :disabled="busy||f.disabled" :required="f.required" :maxlength="f.maxLength??4096" :placeholder="f.placeholder" class="input input-sm w-full pr-9" autocomplete="off" spellcheck="false" @input="onType(f.id,($event.target as HTMLInputElement).value)"/>
                    <button type="button" class="btn btn-ghost btn-xs btn-square absolute right-1 top-1/2 -translate-y-1/2" :aria-label="revealed.has(f.id)?'隐藏密码':'显示密码'" :aria-pressed="revealed.has(f.id)" @click.stop="toggleReveal(f.id)"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="w-4 h-4 pointer-events-none"><template v-if="!revealed.has(f.id)"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></template><template v-else><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><path d="M6.7 6.7C3.9 8.5 1 12 1 12s4 8 11 8a10.9 10.9 0 0 0 5.3-1.4"/><line x1="1" y1="1" x2="23" y2="23"/></template></svg></button>
                </span><input v-else :type="f.type" :name="f.id" :value="typed[f.id]??f.defaultValue" :disabled="busy||f.disabled" :required="f.required" :maxlength="f.maxLength??4096" :placeholder="f.placeholder" class="input input-sm w-full" autocomplete="off" spellcheck="false" @input="onType(f.id,($event.target as HTMLInputElement).value)"/></label>
            </div>
            <p v-if="schema.form.note" class="text-xs text-base-content/60">{{schema.form.note}}</p>
            <div class="flex justify-end gap-2"><button type="button" class="btn btn-sm btn-ghost" @click="close">取消</button><button class="btn btn-sm btn-primary" :disabled="busy">{{busy?'正在确认…':schema.form.submitLabel}}</button></div>
        </form>
    </div>
</dialog>
</template>
<style scoped>dialog::backdrop{background:rgba(0,0,0,.6)}</style>
