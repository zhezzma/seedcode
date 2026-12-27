export interface FormChoice { value: string; label: string }
export interface FormCondition { field: string; values: string[] }
export interface FormField {
    id: string
    type: 'text' | 'password' | 'select' | 'checkbox'
    label: string
    required?: boolean
    disabled?: boolean
    defaultValue?: string | boolean
    options?: FormChoice[]
    showWhen?: FormCondition
    maxLength?: number
    placeholder?: string
}
export interface SensitiveFormSchema {
    title: string
    description?: string
    info?: string
    note?: string
    submitLabel: string
    fields: FormField[]
}
export interface SensitiveFormOpen { form: SensitiveFormSchema; ticket: string }
const record = (v: unknown): v is Record<string,unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const string = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max
const id = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(v) && !['constructor','prototype'].includes(v)
const condition = (v: unknown): v is FormCondition => record(v) && id(v.field) && Array.isArray(v.values) && v.values.length <= 32 && v.values.every(x=>string(x,128))

/** Only bounded, plain text controls. No HTML, action URLs, or default passwords. */
export function parseSensitiveFormOpen(v:unknown): SensitiveFormOpen {
    const reject = ():never => { throw new Error('Invalid sensitive form schema') }
    if (!record(v) || !string(v.ticket,128) || !/^[A-Za-z0-9_-]{16,128}$/.test(v.ticket) || !record(v.form)) return reject()
    const f=v.form
    if (!string(f.title,120) || !f.title || !string(f.submitLabel,80) || !f.submitLabel || !Array.isArray(f.fields) || !f.fields.length || f.fields.length > 24) return reject()
    for (const k of ['description','info','note']) if(f[k]!==undefined&&!string(f[k],1000)) return reject()
    const fields: FormField[] = []
    for (const q of f.fields) {
        if(!record(q)||!id(q.id)||fields.some(x=>x.id===q.id)||!string(q.label,240)||!q.label||!['text','password','select','checkbox'].includes(String(q.type))) return reject()
        for(const k of ['required','disabled']) if(q[k]!==undefined&&typeof q[k]!=='boolean')return reject()
        if(q.type==='password'&&q.defaultValue!==undefined)return reject()
        if(q.defaultValue!==undefined&&(q.type==='checkbox'?typeof q.defaultValue!=='boolean':!string(q.defaultValue,2048)))return reject()
        if(q.showWhen!==undefined&&!condition(q.showWhen))return reject()
        if(q.placeholder!==undefined&&!string(q.placeholder,240))return reject()
        if(q.maxLength!==undefined&&(!Number.isInteger(q.maxLength)||Number(q.maxLength)<1||Number(q.maxLength)>4096))return reject()
        if(q.type==='select'){
            if(!Array.isArray(q.options)||!q.options.length||q.options.length>100||q.options.some(x=>!record(x)||!string(x.value,128)||!x.value||!string(x.label,240)))return reject()
            if(new Set(q.options.map(x=>x.value)).size!==q.options.length)return reject()
            if(q.defaultValue!==undefined&&q.defaultValue!==''&&!q.options.some(x=>x.value===q.defaultValue))return reject()
        }else if(q.options!==undefined)return reject()
        fields.push(q as unknown as FormField)
    }
    const validCondition=(c:FormCondition|undefined)=>!c||fields.some(x=>x.id===c.field&&x.type==='select'&&x.options?.every(o=>string(o.value,128))&&c.values.every(v=>x.options?.some(o=>o.value===v)))
    if(fields.some(x=>x.showWhen?.field===x.id||!validCondition(x.showWhen)))return reject()
    return {ticket:v.ticket,form:{title:f.title,submitLabel:f.submitLabel,fields,description:f.description as string|undefined,info:f.info as string|undefined,note:f.note as string|undefined}}
}
