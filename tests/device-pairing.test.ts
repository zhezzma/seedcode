import test from 'node:test'
import assert from 'node:assert/strict'
import { createPinia,setActivePinia } from 'pinia'
import { useUiSettingsStore } from '../src/stores/setting.ts'
import { extractHashPair, parseGatewayShareQr } from '../src/utils/gateway-qr.ts'
import { parseGatewayHashBootstrap } from '../src/utils/gateway-hash.ts'
import { addPairedGateway, defaultSetupGateway, pairingErrorKey, DeviceRequestError, deviceRequest, makePairingLink, pairingFromAddress, redeemGatewayPairing } from '../src/utils/device-pairing.ts'
const code='c'.repeat(43), deviceToken='d'.repeat(43), server='https://server.invalid'
const device={id:'dev1',label:'Test phone',createdAt:1}
test('pair URL exact protocol and credentials distinct from legacy',()=>{
    const link=makePairingLink(server,code)!
    assert.equal(link,server+'/#pair='+code)
    assert.deepEqual(parseGatewayShareQr(link),{apiBaseUrl:server,pairCode:code})
    assert.deepEqual(pairingFromAddress(link),{apiBaseUrl:server,pairCode:code})
    assert.deepEqual(parseGatewayShareQr(server+'/#token=legacy'),{apiBaseUrl:server,token:'legacy'})
    for(const hash of ['#pair=bad&token=legacy','#token=legacy&pair='+code,'#pair='+code+'&pair='+code,'#pair=%ZZ','#pair','#pair=']){
        assert.equal(extractHashPair(hash).found,true)
        assert.equal(extractHashPair(hash).pairCode,null)
        assert.equal(parseGatewayShareQr(server+'/'+hash),null)
        assert.equal(parseGatewayHashBootstrap(hash),null)
        assert.throws(()=>pairingFromAddress(server+'/'+hash),DeviceRequestError)
    }
    assert.equal(parseGatewayShareQr('https://user:secret@server.invalid/#pair='+code),null)
    assert.equal(parseGatewayShareQr(server+'/?x=1#pair='+code),null)
    for(const url of ['http://localhost:18789','http://127.0.0.1:18789','http://[::1]:18789','http://0.0.0.0:18789'])assert.equal(makePairingLink(url,code),null)
    assert.equal(makePairingLink('http://192.168.1.20:18789',code),'http://192.168.1.20:18789/#pair='+code)
})
test('redeem sends only one-time code to its explicit server, no owner header or storage until successful',async()=>{
    const original=globalThis.fetch
    try{
        let used=false
        globalThis.fetch=async(input,init)=>{
            assert.equal(input,server+'/api/devices/redeem');assert.equal(init?.method,'POST');assert.equal(init?.cache,'no-store');assert.equal(init?.redirect,'error');assert.equal(init?.credentials,'omit')
            assert.equal(new Headers(init?.headers).has('Authorization'),false)
            assert.deepEqual(JSON.parse(String(init?.body)),{code,label:'Test phone'})
            if(used)return new Response('{}',{status:401});used=true
            return Response.json({ok:true,payload:{token:deviceToken,device}})
        }
        const credential=await redeemGatewayPairing(server,code,'Test phone')
        assert.deepEqual(credential,{token:deviceToken,device})
        const storage=new Map<string,string>();Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:(k:string)=>storage.get(k)??null,setItem:(k:string,v:string)=>storage.set(k,v),removeItem:(k:string)=>storage.delete(k)}})
        setActivePinia(createPinia());const settings=useUiSettingsStore()
        const owner=settings.addGateway({type:'remote',name:'Owner',apiBaseUrl:server,token:'existing-owner'});settings.setActiveGateway(owner.id)
        const entry=addPairedGateway(settings,server,credential.token,'Phone')
        assert.notEqual(entry.id,owner.id);assert.equal(settings.gateways.length,2);assert.equal(settings.activeGatewayId,owner.id)
        assert.equal(settings.gateways.find(g=>g.id===owner.id)?.token,'existing-owner')
        settings.setActiveGateway(entry.id);assert.equal(settings.token,deviceToken)
        const persisted=storage.get('openclaw_config')!;assert.ok(!persisted.includes(code));assert.ok(persisted.includes(deviceToken))
        await assert.rejects(redeemGatewayPairing(server,code,'Test phone'),(e:any)=>e.status===401)
        assert.equal(settings.gateways.length,2,'failed replay must not replace a profile')
    }finally{globalThis.fetch=original}
})
test('reject bad redemption envelope or echoed code and protect owner requests from redirects',async()=>{
    const original=globalThis.fetch
    try{
        globalThis.fetch=async()=>Response.json({ok:true,payload:{token:code,device}})
        await assert.rejects(redeemGatewayPairing(server,code,'x'),DeviceRequestError)
        globalThis.fetch=async(_url,init)=>{assert.equal(new Headers(init?.headers).get('Authorization'),'Bearer synthetic-owner');assert.equal(init?.redirect,'error');return Response.json({ok:true,payload:{kind:'owner'}})}
        assert.deepEqual(await deviceRequest(server,'/api/auth/session','synthetic-owner'),{kind:'owner'})
    }finally{globalThis.fetch=original}
})

test('browser setup retains LAN origin after rejected link, native setup does not use WebView origin',()=>{
    assert.equal(defaultSetupGateway('http://192.168.3.2:18789',false),'http://192.168.3.2:18789')
    assert.equal(defaultSetupGateway('https://remote.example',false),'https://remote.example')
    assert.equal(defaultSetupGateway('http://tauri.localhost',true),'http://localhost:18789')
    assert.equal(pairingErrorKey(new DeviceRequestError(401)),'devices.pairRejected')
    assert.equal(pairingErrorKey(new DeviceRequestError(400)),'devices.pairInvalid')
    assert.equal(pairingErrorKey(new TypeError('Network error')),'devices.pairFailed')
})
