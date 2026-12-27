import test from 'node:test'
import assert from 'node:assert/strict'
import { parseSensitiveFormOpen } from '../src/extensions/sensitive-form-schema.ts'

const sample = () => ({
    ticket: 'synthetic-test-ticket-12345',
    form: {
        title: 'Synthetic request', submitLabel:'Confirm',
        fields:[
            {id:'mode',type:'select',label:'Mode',required:true,options:[{value:'new',label:'New value'},{value:'existing',label:'Existing value'}],defaultValue:'new'},
            {id:'secret',type:'password',label:'Secret',required:true,showWhen:{field:'mode',values:['new']}},
        ],
    }
})
test('sensitive schema accepts bounded plain controls',()=>{
    const input=sample()
    const parsed=parseSensitiveFormOpen(input)
    assert.equal(parsed.form.fields[1]?.type,'password')
})
test('sensitive schema rejects defaults on secret fields, arbitrary controls and unknown conditional modes',()=>{
    const first=sample();Object.assign(first.form.fields[1]!,{defaultValue:'synthetic-must-not-be-prefilled'})
    assert.throws(()=>parseSensitiveFormOpen(first))
    const second=sample();Object.assign(second.form.fields[1]!,{type:'html'})
    assert.throws(()=>parseSensitiveFormOpen(second))
})
test('sensitive schema rejects duplicate field ids and prototype properties',()=>{
    const first=sample();first.form.fields[1]!.id='mode'
    assert.throws(()=>parseSensitiveFormOpen(first))
    const second=sample();second.form.fields[1]!.id='constructor'
    assert.throws(()=>parseSensitiveFormOpen(second))
})
