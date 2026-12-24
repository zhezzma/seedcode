<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import QRCode from 'qrcode'
import { isLocalGateway } from '../../utils/gateway-url'
import { useI18n } from 'vue-i18n'
import { ArrowPathIcon, DevicePhoneMobileIcon } from '@heroicons/vue/24/outline'
import { useUiSettingsStore } from '../../stores/setting'
import { useConfirm } from '../../composables/useConfirm'
import { isLocalServerBooting, waitForLocalServerReady } from '../../composables/local-server'
import { useToast } from '../../composables/useToast'
import { writeClipboard } from '../../utils/clipboard'
import { deviceRequest, DeviceRequestError, makePairingLink, type AuthSession, type DeviceInfo, type Pairing, type PairingStatus } from '../../utils/device-pairing'

const { t }=useI18n(), settings=useUiSettingsStore(), {confirm}=useConfirm(), toast=useToast()
const auth=ref<AuthSession>(), devices=ref<DeviceInfo[]>([]), pairing=ref<Pairing>()
const loading=ref(false), busy=ref(false), error=ref(''), now=ref(Date.now())
const pairingNotice=ref(''), pairingUncertain=ref(false)
const lanAddresses=ref<string[]>([]), selectedLanAddress=ref(''), qrDataUrl=ref('')
let statusController:AbortController|undefined
let controller:AbortController|undefined
let revision=0
// Copy one profile, never the separately synchronized effective URL/token.
const scope=()=>{const profile=settings.activeGateway;return{id:profile?.id??'',url:profile?.apiBaseUrl??'',token:profile?.token??''}}
const key=()=>JSON.stringify(scope())
const current=(rev:number,k:string)=>rev===revision&&key()===k
function fail(e:unknown){return e instanceof DeviceRequestError&&e.status===401?t('devices.authFailed'):t('devices.requestFailed')}
async function load(){
    controller?.abort();statusController?.abort();statusController=undefined;const signalController=new AbortController();controller=signalController
    const rev=++revision,k=key(),s=scope();loading.value=true;busy.value=false;error.value='';auth.value=undefined;devices.value=[];pairing.value=undefined;pairingNotice.value='';pairingUncertain.value=false;lanAddresses.value=[];selectedLanAddress.value=''
    try{
        if(isLocalServerBooting())await waitForLocalServerReady()
        if(!current(rev,k))return
        const identity=await deviceRequest<AuthSession>(s.url,'/api/auth/session',s.token,'GET',undefined,signalController.signal)
        if(!current(rev,k))return
        if(identity?.kind!=='owner'&&identity?.kind!=='device')throw new DeviceRequestError(502)
        if(identity.kind==='device') {auth.value=identity;return}
        const rows=await deviceRequest<DeviceInfo[]>(s.url,'/api/devices',s.token,'GET',undefined,signalController.signal)
        if(!current(rev,k))return
        if(!Array.isArray(rows))throw new DeviceRequestError(502)
        auth.value=identity;devices.value=rows
        if(isLocalGateway(s.url)){
            try{
                const entries=await deviceRequest<string[]>(s.url,'/api/devices/addresses',s.token,'GET',undefined,signalController.signal)
                if(!current(rev,k))return
                if(Array.isArray(entries)){lanAddresses.value=entries.filter(u=>typeof u==='string'&&makePairingLink(u,'A'.repeat(43))!==null);selectedLanAddress.value=lanAddresses.value[0]??''}
            }catch{ /* A code can still be entered manually if LAN discovery fails. */ }
        }
    }catch(e){if(current(rev,k))error.value=fail(e)}
    finally{if(current(rev,k))loading.value=false}
}
watch(key,()=>void load(),{immediate:true,flush:'sync'})
const remaining=computed(()=>Math.max(0,Math.ceil(((pairing.value?.expiresAt??0)-now.value)/1000)))
const expires=computed(()=>`${Math.floor(remaining.value/60)}:${String(remaining.value%60).padStart(2,'0')}`)
const link=computed(()=>pairing.value&&remaining.value>0?makePairingLink(isLocalGateway(scope().url)?selectedLanAddress.value:scope().url,pairing.value.code):null)
watch(link,url=>{
    qrDataUrl.value=''
    if(!url)return
    void QRCode.toDataURL(url,{margin:4,width:320,errorCorrectionLevel:'M'}).then(data=>{
        if(link.value===url)qrDataUrl.value=data
    }).catch(()=>{})
})
// Poll only the active displayed pairing. Its ID is non-secret; the code is
// never sent back except by the device redeeming it. Ignore stale responses.
async function checkPairing(){
    const active=pairing.value
    if(!active||statusController||auth.value?.kind!=='owner')return
    const rev=revision,k=key(),s=scope(),request=new AbortController()
    statusController=request
    const stillCurrent=()=>current(rev,k)&&pairing.value?.id===active.id&&!request.signal.aborted
    try{
        const result=await deviceRequest<PairingStatus>(s.url,`/api/devices/pairing/${encodeURIComponent(active.id)}`,s.token,'GET',undefined,request.signal)
        if(!stillCurrent())return
        if(!result||!['active','used','expired','replaced'].includes(result.state))throw new DeviceRequestError(502)
        pairingUncertain.value=false
        if(result.state==='active')return
        if(result.state==='used'&&(!result.device||typeof result.device.id!=='string'||typeof result.device.label!=='string'))throw new DeviceRequestError(502)
        pairing.value=undefined
        if(result.state==='used'){
            const label=result.device.label
            // Update immediately, then reload the complete list (including
            // revocations made on another owner client).
            devices.value=[...devices.value.filter(d=>d.id!==result.device.id),result.device]
            pairingNotice.value=t('devices.pairedDevice',{name:label})
            toast.success(pairingNotice.value)
        }else pairingNotice.value=t(result.state==='expired'?'devices.pairExpired':'devices.pairReplaced')
        try{
            const rows=await deviceRequest<DeviceInfo[]>(s.url,'/api/devices',s.token,'GET',undefined,request.signal)
            if(current(rev,k)&&!request.signal.aborted&&Array.isArray(rows))devices.value=rows
        }catch{ /* Keep the confirmed status visible. */ }
    }catch(e){
        if(!stillCurrent())return
        if(e instanceof DeviceRequestError&&(e.status===401||e.status===403)){
            pairing.value=undefined;auth.value=undefined;devices.value=[];error.value=fail(e)
        }else pairingUncertain.value=true
    }finally{if(statusController===request)statusController=undefined}
}
const timer=setInterval(()=>{now.value=Date.now();void checkPairing()},1000)
onUnmounted(()=>{revision++;controller?.abort();statusController?.abort();clearInterval(timer);pairing.value=undefined})
async function generate(){
    if(busy.value||auth.value?.kind!=='owner')return
    statusController?.abort();statusController=undefined
    const rev=revision,k=key(),s=scope();busy.value=true;error.value='';pairing.value=undefined;pairingNotice.value='';pairingUncertain.value=false
    try{
        const item=await deviceRequest<Pairing>(s.url,'/api/devices/pairing',s.token,'POST',{},controller?.signal)
        if(!current(rev,k))return
        if(!item||typeof item.id!=='string'||!item.id||typeof item.code!=='string'||!(/^[A-Za-z0-9_-]{43}$/).test(item.code)||!Number.isFinite(item.expiresAt)||item.expiresAt<=Date.now())throw new DeviceRequestError(502)
        now.value=Date.now();pairing.value=item;void checkPairing()
    }catch(e){if(current(rev,k)){error.value=fail(e);if(e instanceof DeviceRequestError&&e.status===401){auth.value=undefined;pairing.value=undefined;devices.value=[]}}}finally{if(current(rev,k))busy.value=false}
}
async function copy(value:string){if(!pairing.value||remaining.value<=0||auth.value?.kind!=='owner')return;try{await writeClipboard(value);toast.success(t('devices.copied'))}catch{toast.error(t('devices.copyFailed'))}}
async function revoke(device:DeviceInfo){
    if(busy.value||auth.value?.kind!=='owner'||device.revokedAt)return
    const rev=revision,k=key(),s=scope();busy.value=true;error.value=''
    try{
        const approved=await confirm(t('devices.revokeConfirm',{name:device.label}),t('devices.revoke'),{danger:true})
        if(!approved||!current(rev,k)||auth.value?.kind!=='owner')return
        await deviceRequest(s.url,`/api/devices/${encodeURIComponent(device.id)}`,s.token,'DELETE',undefined,controller?.signal)
        if(!current(rev,k))return
        await load()
    }catch(e){if(current(rev,k)){error.value=fail(e);if(e instanceof DeviceRequestError&&e.status===401){auth.value=undefined;pairing.value=undefined;devices.value=[]}}}
    finally{if(current(rev,k))busy.value=false}
}
const localDate=(value:number)=>new Date(value).toLocaleString()
</script>
<template>
    <div class="space-y-4">
        <div class="flex items-center justify-between gap-2"><h3 class="font-bold text-lg">{{ t('devices.title') }}</h3><button type="button" class="btn btn-sm btn-ghost btn-square" :aria-label="t('devices.refresh')" :disabled="loading||busy" @click="load"><ArrowPathIcon class="w-4 h-4" /></button></div>
        <p class="text-xs text-base-content/60 truncate">{{ settings.activeGateway?.name }} · {{ settings.apiBaseUrl }}</p>
        <p v-if="error" role="alert" class="alert alert-error text-sm">{{ error }}</p>
        <div v-if="loading" class="text-center py-4"><span class="loading loading-spinner loading-sm" /></div>
        <template v-else-if="auth?.kind==='device'">
            <div class="flex gap-3 items-center rounded-lg bg-base-200 p-3"><DevicePhoneMobileIcon class="h-5 w-5 shrink-0" /><div class="min-w-0"><div class="font-medium break-words">{{ auth.label }}</div><div class="text-xs text-base-content/60">{{ t('devices.thisDevice') }}</div></div></div>
            <p class="text-sm text-base-content/70">{{ t('devices.deviceHint') }}</p>
        </template>
        <template v-else-if="auth?.kind==='owner'">
            <div class="rounded-lg border border-base-300 p-3 space-y-3">
                <div class="flex flex-wrap items-center justify-between gap-2"><div class="font-medium">{{ t('devices.add') }}</div><button type="button" class="btn btn-sm btn-primary" :disabled="busy" @click="generate">{{ t('devices.generate') }}</button></div>
                <p class="text-xs text-base-content/60">{{ t('devices.pairHint') }}</p>
                <p v-if="pairingNotice" class="text-sm text-base-content/80" role="status">{{ pairingNotice }}</p>
                <p v-if="pairingUncertain || (pairing && remaining===0)" class="text-xs text-base-content/70" role="status">{{ t('devices.pairChecking') }}</p>
                <template v-if="pairing && remaining>0">
                    <div class="text-xs text-base-content/70">{{ t('devices.expires',{time:expires}) }}</div>
                    <code class="block select-all break-all text-xs bg-base-200 p-2 rounded">{{ pairing.code }}</code>
                    <div v-if="lanAddresses.length>1" class="flex flex-wrap gap-1.5">
                        <button v-for="address in lanAddresses" :key="address" type="button" class="btn btn-xs" :class="selectedLanAddress===address?'btn-primary':'btn-outline'" @click="selectedLanAddress=address">{{ address.replace('http://','') }}</button>
                    </div>
                    <div v-if="link" class="flex flex-col items-center gap-1">
                        <img v-if="qrDataUrl" :src="qrDataUrl" :alt="t('devices.pairQr')" class="size-40 rounded-lg bg-white object-contain" />
                        <p class="text-xs text-base-content/60 break-all">{{ t('devices.scanHint') }}</p>
                        <p class="text-xs text-base-content/50 break-all">{{ isLocalGateway(scope().url)?selectedLanAddress:scope().url }}</p>
                        <p v-if="link.startsWith('http://')" class="text-xs text-warning">{{ t('devices.trustedLan') }}</p>
                    </div>
                    <div class="flex flex-wrap gap-2"><button type="button" class="btn btn-outline btn-sm" @click="copy(pairing.code)">{{ t('devices.copyCode') }}</button><button v-if="link" type="button" class="btn btn-outline btn-sm" @click="copy(link)">{{ t('devices.copyLink') }}</button></div>
                    <p v-if="!link" class="text-xs text-base-content/60">{{ t('devices.localHint') }}</p>
                </template>
            </div>
            <h4 class="font-medium text-sm">{{ t('devices.authorized') }}</h4>
            <p class="text-xs text-base-content/60">{{ t('devices.legacyListHint') }}</p>
            <p v-if="!devices.length" class="text-sm text-base-content/50 py-2">{{ t('devices.empty') }}</p>
            <div v-else class="divide-y divide-base-300">
                <div v-for="device in devices" :key="device.id" class="flex items-center justify-between gap-3 py-3">
                    <div class="min-w-0"><p class="text-sm font-medium break-words">{{ device.label }}</p><p class="text-xs text-base-content/50">{{ localDate(device.createdAt) }}</p></div>
                    <span v-if="device.revokedAt" class="badge badge-ghost badge-sm shrink-0">{{ t('devices.revoked') }}</span>
                    <button v-else type="button" class="btn btn-xs btn-outline btn-error shrink-0" :disabled="busy" @click="revoke(device)">{{ t('devices.revoke') }}</button>
                </div>
            </div>
        </template>
    </div>
</template>
