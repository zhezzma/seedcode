<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter, useRoute } from 'vue-router'
import {
    type ASREngineType,
    type TTSEngineType,
    type AsrLanguageSetting,
    type EngineConfig,
    type BusySendBehavior,
    DEFAULT_ASR_SILENCE_TIMEOUT,
    MAX_ASR_SILENCE_TIMEOUT,
    isAsrConfigReady,
    isTtsConfigReady,
    normalizeAsrLanguage,
    normalizeAsrSilenceTimeout,
    useUiSettingsStore,
} from '../stores/setting'
import {
    ChevronRightIcon,
    ServerIcon,
    SunIcon,
    MoonIcon,
    QuestionMarkCircleIcon,
    ArrowRightOnRectangleIcon,
    MicrophoneIcon,
    SpeakerWaveIcon,
    StopIcon,
    DocumentTextIcon,
    ArrowTopRightOnSquareIcon,
    LanguageIcon,
    HomeIcon,
    PlusIcon,
    QrCodeIcon,
    QueueListIcon,
} from '@heroicons/vue/24/outline'
import ViewHeader from '@/components/ViewHeader.vue'
import LocalBackupPanel from '../components/settings/LocalBackupPanel.vue'
import CredentialProtectionPanel from '../components/settings/CredentialProtectionPanel.vue'
import DeviceManagementPanel from '../components/settings/DeviceManagementPanel.vue'
import { addPairedGateway, deviceLabel, normalizeDeviceGateway, pairingFromAddress, redeemGatewayPairing } from '../utils/device-pairing'
import { isDesktopTauri } from '../utils/environment'
import { useConfirm } from '../composables/useConfirm'
import { useToast } from '../composables/useToast'
import { useTTS } from '../composables/useTTS'
import { writeClipboard } from '../utils/clipboard'
import { localServer, restartLocalServer, switchGateway, gatewaySwitchBlockReason } from '../composables/local-server'
import { disconnectNotifyServer } from '../composables/notify-server-connection'
import { clearExtensionEventCache } from '../composables/extension-events'
import { clearAllExtensionCaches } from '../composables/extensions/extension-runtime'
import { parseGatewayShareQr } from '../utils/gateway-qr'
import { normalizeSendShortcut } from '../utils/send-shortcut.ts'
import { extensionStartPages } from '../extensions/start-pages'
import { normalizeStartPage } from '../utils/start-page'
import { DEFAULT_EDGE_TTS_VOICE, EDGE_TTS_VOICES } from '../utils/tts/edge-tts'
import { DEFAULT_CLOUDFLARE_TTS_MODEL } from '../utils/tts/cloudflare-tts'
import { cleanTextForTTS } from '../utils/textUtils'
import { SpeechRecognitionService } from '../utils/asr/speechRecognition'
import { VOICE_ACTIVITY_RMS_THRESHOLD } from '../utils/asr/audioProcessor'
import { getMicrophoneErrorMessage } from '../utils/microphone-errors'
import { takeAudioControl, releaseAudioControl } from '../utils/audioManager'
import QrScannerModal from '../components/QrScannerModal.vue'
import type { GatewayProfile } from '../stores/setting'

const router = useRouter()
const route = useRoute()
const { t } = useI18n()
const configStore = useUiSettingsStore()
const { confirm } = useConfirm()
const toast = useToast()

const startPages = computed(() => [
    { value: 'last', label: t('settings.lastPage') },
    { value: 'home', label: t('sidebar.home') },
    ...extensionStartPages(configStore.language),
])
const startPage = computed({
    get: () => configStore.startPage,
    set: (value: string) => configStore.save({ startPage: normalizeStartPage(value) }),
})

/** 连接弹窗的编辑态：__new__ 表示「新增服务器」草稿；其余为已存在条目 id。 */
const NEW_GATEWAY_DRAFT = '__new__'
const editForm = ref({
    editingGatewayId: NEW_GATEWAY_DRAFT,
    name: '',
    apiBaseUrl: '',
    token: '',
    asrEngine: 'cloudflare' as ASREngineType,
    ttsEngine: 'edge' as TTSEngineType,
    asrLanguage: 'auto' as AsrLanguageSetting,
    asrSilenceTimeout: DEFAULT_ASR_SILENCE_TIMEOUT,
    asrAutoSend: false,
    asrConfig: {
        engine: 'cloudflare' as ASREngineType,
        baseUrl: '',
        accountId: '',
        token: '',
        model: '',
    } as EngineConfig<ASREngineType>,
    ttsConfig: {
        engine: 'edge' as TTSEngineType,
        baseUrl: '',
        accountId: '',
        token: '',
        model: '',
        voice: DEFAULT_EDGE_TTS_VOICE,
    } as EngineConfig<TTSEngineType>,
})

const editingEntry = computed<GatewayProfile | null>(() =>
    editForm.value.editingGatewayId === NEW_GATEWAY_DRAFT
        ? null
        : configStore.gateways.find((g) => g.id === editForm.value.editingGatewayId) ?? null)
const editingIsLocal = computed(() => editingEntry.value?.type === 'local')
// 列表可见条目：local 仅 bundled 构建展示（与 GatewaySwitcher 口径对齐，防未加载完或非 bundled 环境闪现不可删条目）；local 置顶
const visibleGateways = computed<GatewayProfile[]>(() => {
    const list = configStore.gateways.filter((g) => g.type === 'remote' || localServer.bundled)
    return [...list.filter((g) => g.type === 'local'), ...list.filter((g) => g.type === 'remote')]
})
const isNewDraft = computed(() => editForm.value.editingGatewayId === NEW_GATEWAY_DRAFT)
// 编辑区标题：local 托管条目 / 新增草稿 / 已存在条目编辑
const editorTitle = computed(() =>
    editingIsLocal.value
        ? t('gateway.localManaged')
        : isNewDraft.value ? t('gateway.addServer') : t('common.edit'))

const cloneConfig = <T extends string>(config: EngineConfig<T>): EngineConfig<T> => ({ ...config })

const loadAsrFormForEngine = (engine: ASREngineType) => {
    editForm.value.asrEngine = engine
    const loaded = cloneConfig(configStore.getAsrConfig(engine))
    editForm.value.asrConfig = {
        ...loaded,
        accountId: loaded.accountId ?? '',
    }
}

const loadTtsFormForEngine = (engine: TTSEngineType) => {
    editForm.value.ttsEngine = engine
    const loaded = cloneConfig(configStore.getTtsConfig(engine))
    editForm.value.ttsConfig = {
        ...loaded,
        accountId: loaded.accountId ?? '',
        ...(engine === 'edge'
            ? { voice: loaded.voice ?? DEFAULT_EDGE_TTS_VOICE }
            : {}),
    }
}

const basicSettingsModalRef = ref<HTMLDialogElement | null>(null)
const pairMode = ref(true)
const pairCode = ref('')
const pairTarget = ref('')
const pairingBusy = ref(false)
let pairingAbort: AbortController | undefined
const devicesModal = ref<HTMLDialogElement | null>(null)
const devicesOpen = ref(false)
const openDevices = () => { devicesOpen.value = true; devicesModal.value?.showModal() }
const closeConnectionModal = () => { pairingAbort?.abort(); pairCode.value = ''; pairTarget.value = '' }
onUnmounted(() => pairingAbort?.abort())
const asrSettingsModalRef = ref<HTMLDialogElement | null>(null)
const ttsSettingsModalRef = ref<HTMLDialogElement | null>(null)

const openConnectionModal = () => {
    // 打开时聚焦当前激活条目（没有则落入新增草稿）；
    // 深链 /settings?gateway=new（侧边栏菜单「添加服务器」）强制落入新增草稿
    if (route.query.gateway !== 'new' && configStore.activeGateway) {
        selectGatewayForEdit(configStore.activeGateway.id)
    } else {
        startNewGatewayDraft()
    }
    basicSettingsModalRef.value?.showModal()
}

// 深链进入：清理 query（避免刷新/前进后退再次弹窗）后自动打开连接弹窗
onMounted(() => {
    if (route.query.gateway !== 'new') return
    void router.replace({ path: '/settings' })
    openConnectionModal()
})

/** 选中某条目进入编辑（local 条目地址/token 只读，由 local-server 托管）。 */
const selectGatewayForEdit = (id: string) => {
    if (pairingBusy.value) return
    pairMode.value = false; pairCode.value = ''; pairTarget.value = ''
    const entry = configStore.gateways.find((g) => g.id === id)
    if (!entry) return
    editForm.value.editingGatewayId = id
    editForm.value.name = entry.name
    editForm.value.apiBaseUrl = entry.apiBaseUrl
    editForm.value.token = entry.token
}

const startNewGatewayDraft = () => {
    if (pairingBusy.value) return
    pairMode.value = true; pairCode.value = ''; pairTarget.value = ''
    editForm.value.editingGatewayId = NEW_GATEWAY_DRAFT
    editForm.value.name = ''
    editForm.value.apiBaseUrl = ''
    editForm.value.token = ''
}

const qrScannerRef = ref<InstanceType<typeof QrScannerModal> | null>(null)

const openQrScan = () => qrScannerRef.value?.open()

/**
 * 扫码导入：语义 = 先点「添加服务器」开新草稿，再把二维码里的地址/令牌填进表单。
 * 刻意不保存——与手动填写一致，由用户核对后自行点「保存」。
 */
const onQrDecoded = (text: string) => {
    if (pairingBusy.value) return
    const info = parseGatewayShareQr(text)
    if (!info) {
        toast.warning(t('gateway.scanInvalid'))
        return
    }
    startNewGatewayDraft()
    editForm.value.apiBaseUrl = info.apiBaseUrl
    if ('pairCode' in info) {
        pairMode.value = true
        pairCode.value = info.pairCode
        pairTarget.value = info.apiBaseUrl
    } else {
        pairMode.value = false
        editForm.value.token = info.token
    }
}

/**
 * 保存（纯持久化，不连接）：
 * - 新增草稿：创建条目，编辑态落到新条目（不激活——连接是显式动作）；
 *   若当前没有任何激活条目（理论边角），保存后自动激活避免应用陷入无网关状态
 * - 已存在 remote 条目：写回条目（激活条目的生效值由 updateGateway 同步，
 *   但活动连接仍用旧值，重连需点「连接」）
 * local 条目不走这里（地址/令牌托管，弹窗内只读）
 * @returns 是否保存成功（空地址 toast 拦截并返回 false）
 */
const saveGatewayForm = async (): Promise<boolean> => {
    if (pairingBusy.value) return false
    let url = editForm.value.apiBaseUrl.trim()
    try {
        const pair = pairingFromAddress(url)
        if (pair) { url = pair.apiBaseUrl; editForm.value.apiBaseUrl = url; pairMode.value = true; pairCode.value = pair.pairCode; pairTarget.value = pair.apiBaseUrl; editForm.value.token = '' }
    } catch { editForm.value.apiBaseUrl = url.split('#')[0] ?? ''; toast.warning(t('devices.pairFailed')); return false }
    if (pairMode.value) {
        const base = normalizeDeviceGateway(url), code = pairCode.value.trim()
        if (!base || !code) { toast.warning(t('devices.enterCode')); return false }
        if (pairTarget.value && pairTarget.value !== base) { pairCode.value = ''; pairTarget.value = ''; toast.warning(t('devices.pairFailed')); return false }
        const activeSnapshot = JSON.stringify(configStore.activeGateway)
        const requestedName = editForm.value.name.trim()
        const controller = new AbortController()
        pairingAbort = controller; pairingBusy.value = true
        try {
            const credential = await redeemGatewayPairing(base,code,deviceLabel(requestedName),controller.signal)
            if (controller.signal.aborted || JSON.stringify(configStore.activeGateway) !== activeSnapshot) return false
            const entry = addPairedGateway(configStore,base,credential.token,requestedName)
            pairCode.value = ''; pairTarget.value = ''; pairMode.value = false
            editForm.value.editingGatewayId = entry.id
            editForm.value.apiBaseUrl = base; editForm.value.token = credential.token
            if (!configStore.activeGateway) switchGateway(entry.id)
            else toast.success(t('devices.pairSuccess'))
            return true
        } catch { if (!controller.signal.aborted) toast.error(t('devices.pairFailed')); return false }
        finally { if (pairingAbort === controller) { pairingAbort = undefined; pairingBusy.value = false } }
    }
    if (editForm.value.editingGatewayId === NEW_GATEWAY_DRAFT) {
        if (!url) {
            toast.warning(t('setup.enterGatewayUrl'))
            return false
        }
        const entry = configStore.addGateway({
            type: 'remote',
            name: editForm.value.name.trim(),
            apiBaseUrl: url,
            token: editForm.value.token,
        })
        // 编辑态跟随新条目：保存后可直接点该行「连接」激活
        editForm.value.editingGatewayId = entry.id
        if (!configStore.activeGateway) {
            switchGateway(entry.id)
            return true
        }
        toast.success(t('common.savedSuccess'))
        return true
    }
    const id = editForm.value.editingGatewayId
    const entry = configStore.gateways.find((g) => g.id === id)
    if (!entry || entry.type === 'local') return false
    if (!url) {
        toast.warning(t('setup.enterGatewayUrl'))
        return false
    }
    configStore.updateGateway(id, {
        name: editForm.value.name.trim(),
        apiBaseUrl: url,
        token: editForm.value.token,
    })
    toast.success(t('common.savedSuccess'))
    return true
}

/**
 * 连接（显式激活）：共享守卫拦截（local 未就绪/remote 未填地址），
 * 通过则 switchGateway 整页 reload 重绑全局连接。激活条目同样放行——
 * 编辑激活条目后生效值已同步但活动连接仍是旧值，「重新连接」负责重绑。
 * 表单正停留在该 remote 条目时，先把未保存修改写回再连接，避免连到旧地址。
 */
const connectGateway = async (entry: GatewayProfile) => {
    if (pairingBusy.value) return
    const edited = editForm.value.editingGatewayId === entry.id
    if (
        entry.type === 'remote'
        && editForm.value.editingGatewayId === entry.id
        && !await saveGatewayForm()
    ) {
        return
    }
    if (edited && editForm.value.editingGatewayId !== entry.id) {
        entry = configStore.gateways.find(g => g.id === editForm.value.editingGatewayId) ?? entry
    }
    const blocked = gatewaySwitchBlockReason(entry)
    if (blocked) {
        toast.warning(t(blocked))
        return
    }
    switchGateway(entry.id)
}

const removeGatewayEntry = async (entry: GatewayProfile) => {
    if (pairingBusy.value) return
    const ok = await confirm(
        t('settings.removeGatewayConfirm', { name: entry.name }),
        t('settings.removeGateway'),
    )
    if (!ok) return
    const wasActive = entry.id === configStore.activeGatewayId
    configStore.removeGateway(entry.id)
    const active = configStore.activeGateway
    // 删的是激活条目且还有剩余：与 connectGateway 一致走 switchGateway 整页
    // reload，让全局连接/会话列表/SSE/WS 重新绑定（否则弹窗显示新账号而
    // 应用其余部分仍在跟已删除的服务器通信，数据混台）
    if (wasActive && active) {
        switchGateway(active.id)
        return
    }
    // 删光了所有网关（原激活条目无替代者）：主动断开通知 WS，避免后台继续连接已删除服务器
    if (wasActive && !active) {
        await disconnectNotifyServer()
    }
    // 无剩余网关（或删的不是激活条目）：仅修正编辑态，不 reload
    if (editForm.value.editingGatewayId === entry.id) {
        if (active) selectGatewayForEdit(active.id)
        else startNewGatewayDraft()
    }
}

const openAsrModal = () => {
    loadAsrFormForEngine(configStore.asrEngine || 'cloudflare')
    editForm.value.asrLanguage = configStore.asrLanguage
    editForm.value.asrSilenceTimeout = configStore.asrSilenceTimeout
    editForm.value.asrAutoSend = configStore.asrAutoSend
    asrTestResult.value = ''
    asrTestError.value = ''
    asrSettingsModalRef.value?.showModal()
}

type AsrTestState = 'idle' | 'recording' | 'transcribing'
const asrTestState = ref<AsrTestState>('idle')
const asrTestResult = ref('')
const asrTestError = ref('')
let asrTestService: SpeechRecognitionService | null = null
let asrTestSilenceTimer: ReturnType<typeof setTimeout> | null = null
let asrTestSessionSeq = 0
let asrTestHasSpoken = false

const clearAsrTestSilenceTimer = () => {
    if (asrTestSilenceTimer !== null) {
        clearTimeout(asrTestSilenceTimer)
        asrTestSilenceTimer = null
    }
}

const cancelAsrTest = async () => {
    asrTestSessionSeq++
    clearAsrTestSilenceTimer()
    asrTestState.value = 'idle'
    asrTestHasSpoken = false
    releaseAudioControl(cancelAsrTest)
    await asrTestService?.cancel()
}

const finishAsrTest = async (_reason: 'manual' | 'silence') => {
    if (asrTestState.value !== 'recording') {
        return
    }
    if (!asrTestHasSpoken) {
        const nextSeq = asrTestSessionSeq + 1
        await cancelAsrTest()
        if (asrTestSessionSeq === nextSeq) {
            asrTestError.value = t('settings.asrTestNoSpeech')
        }
        return
    }
    const sessionSeq = asrTestSessionSeq
    clearAsrTestSilenceTimer()
    asrTestState.value = 'transcribing'
    await asrTestService?.stop({ discardBuffered: false })
    if (asrTestSessionSeq === sessionSeq) {
        asrTestState.value = 'idle'
        asrTestHasSpoken = false
        releaseAudioControl(cancelAsrTest)
        if (!asrTestResult.value.trim() && !asrTestError.value) {
            asrTestError.value = t('settings.asrTestNoSpeech')
        }
    }
}

const armAsrTestSilenceTimer = (delayMs: number, sessionSeq: number) => {
    clearAsrTestSilenceTimer()
    if (delayMs <= 0) {
        return
    }
    asrTestSilenceTimer = setTimeout(() => {
        if (asrTestState.value === 'recording' && asrTestSessionSeq === sessionSeq) {
            void finishAsrTest('silence')
        }
    }, delayMs)
}

const onAsrModalClose = () => {
    void cancelAsrTest()
}

const testAsr = async () => {
    if (asrTestState.value === 'recording') {
        await finishAsrTest('manual')
        return
    }
    if (asrTestState.value === 'transcribing') {
        await cancelAsrTest()
        return
    }
    if (!isAsrConfigReady(editForm.value.asrConfig)) {
        asrTestResult.value = ''
        asrTestError.value = t('asr.notConfigured')
        toast.error(t('asr.notConfigured'))
        return
    }
    if (!asrTestService) {
        asrTestService = new SpeechRecognitionService(() => ({
            engine: editForm.value.asrEngine,
            config: {
                ...editForm.value.asrConfig,
                accountId: editForm.value.asrConfig.accountId ?? '',
                language: editForm.value.asrLanguage === 'auto' ? configStore.language : editForm.value.asrLanguage,
            },
        }))
    }
    const sessionSeq = ++asrTestSessionSeq
    asrTestResult.value = ''
    asrTestError.value = ''
    asrTestHasSpoken = false
    takeAudioControl('SettingsAsrTest', cancelAsrTest)
    asrTestState.value = 'recording'

    const timeoutMs = normalizeAsrSilenceTimeout(editForm.value.asrSilenceTimeout) * 1000
    try {
        await asrTestService.start(
            (text: string) => {
                if (asrTestSessionSeq !== sessionSeq) return
                const trimmed = text.trim()
                if (!trimmed) return
                asrTestResult.value = asrTestResult.value
                    ? `${asrTestResult.value} ${trimmed}`
                    : trimmed
            },
            (err: Error) => {
                if (asrTestSessionSeq !== sessionSeq) return
                asrTestSessionSeq++
                clearAsrTestSilenceTimer()
                asrTestState.value = 'idle'
                asrTestHasSpoken = false
                releaseAudioControl(cancelAsrTest)
                asrTestError.value = err.message || t('asr.recognitionFailed')
            },
            (rms: number) => {
                if (asrTestSessionSeq !== sessionSeq || asrTestState.value !== 'recording') return
                if (rms >= VOICE_ACTIVITY_RMS_THRESHOLD) {
                    asrTestHasSpoken = true
                    if (timeoutMs > 0) {
                        armAsrTestSilenceTimer(timeoutMs, sessionSeq)
                    }
                }
            },
        )
        if (asrTestState.value === 'recording' && asrTestSessionSeq === sessionSeq && timeoutMs > 0 && !asrTestHasSpoken) {
            armAsrTestSilenceTimer(Math.max(timeoutMs, 10000), sessionSeq)
        }
    } catch (error: unknown) {
        if (asrTestSessionSeq === sessionSeq) {
            asrTestSessionSeq++
            clearAsrTestSilenceTimer()
            asrTestState.value = 'idle'
            asrTestHasSpoken = false
            releaseAudioControl(cancelAsrTest)
            const msg = getMicrophoneErrorMessage(error)
            asrTestError.value = msg
            toast.error(msg)
        }
    }
}

const openTtsModal = () => {
    loadTtsFormForEngine(configStore.ttsEngine || 'edge')
    ttsTestTextTouched.value = false
    ttsTestError.value = ''
    syncDefaultTtsTestText()
    ttsSettingsModalRef.value?.showModal()
}

const onAsrEngineChange = (event: Event) => {
    void cancelAsrTest()
    asrTestResult.value = ''
    asrTestError.value = ''
    loadAsrFormForEngine((event.target as HTMLSelectElement).value as ASREngineType)
}

const TTS_PREVIEW_MSG_ID = '__tts_settings_preview__'
const { currentReadingMsgId, readAloud, stopPlayback } = useTTS()
const isTestingTts = computed(() => currentReadingMsgId.value === TTS_PREVIEW_MSG_ID)
const ttsTestText = ref('')
const ttsTestTextTouched = ref(false)
const ttsTestError = ref('')

const getDefaultTtsSampleText = () => {
    if (editForm.value.ttsEngine === 'edge') {
        const voice = (editForm.value.ttsConfig.voice ?? DEFAULT_EDGE_TTS_VOICE).trim()
        return voice.startsWith('en-') ? t('settings.ttsTestSampleEn') : t('settings.ttsTestSampleZh')
    }
    if (editForm.value.ttsEngine === 'cloudflare') {
        const model = ((editForm.value.ttsConfig.model ?? '').trim() || DEFAULT_CLOUDFLARE_TTS_MODEL).toLowerCase()
        if (model.includes('aura')) {
            return t('settings.ttsTestSampleEn')
        }
    }
    return configStore.language === 'en' ? t('settings.ttsTestSampleEn') : t('settings.ttsTestSampleZh')
}

const syncDefaultTtsTestText = () => {
    if (!ttsTestTextTouched.value) {
        ttsTestText.value = getDefaultTtsSampleText()
    }
}

const onTtsModelInput = () => {
    if (editForm.value.ttsEngine === 'cloudflare') {
        syncDefaultTtsTestText()
    }
}

const stopTtsPreview = () => {
    if (isTestingTts.value) {
        stopPlayback()
    }
}

const onTtsEngineChange = (event: Event) => {
    stopTtsPreview()
    ttsTestError.value = ''
    loadTtsFormForEngine((event.target as HTMLSelectElement).value as TTSEngineType)
    syncDefaultTtsTestText()
}

const onEdgeVoiceChange = () => {
    stopTtsPreview()
    ttsTestError.value = ''
    syncDefaultTtsTestText()
}

const onTtsModalClose = () => {
    stopTtsPreview()
}

const testTts = () => {
    if (isTestingTts.value) {
        stopPlayback()
        return
    }
    const engine = editForm.value.ttsEngine
    const previewConfig: EngineConfig<TTSEngineType> = engine === 'edge'
        ? {
            engine: 'edge',
            baseUrl: '',
            token: '',
            model: '',
            voice: editForm.value.ttsConfig.voice || DEFAULT_EDGE_TTS_VOICE,
        }
        : engine === 'cloudflare'
            ? {
                engine: 'cloudflare',
                baseUrl: editForm.value.ttsConfig.baseUrl,
                accountId: editForm.value.ttsConfig.accountId ?? '',
                token: editForm.value.ttsConfig.token,
                model: editForm.value.ttsConfig.model,
                ...(editForm.value.ttsConfig.voice ? { voice: editForm.value.ttsConfig.voice } : {}),
            }
            : {
                engine: 'gemini',
                baseUrl: editForm.value.ttsConfig.baseUrl,
                token: editForm.value.ttsConfig.token,
                model: editForm.value.ttsConfig.model,
                ...(editForm.value.ttsConfig.voice ? { voice: editForm.value.ttsConfig.voice } : {}),
            }
    ttsTestError.value = ''
    if (!isTtsConfigReady(engine, previewConfig)) {
        const msg = t('tts.notConfigured')
        ttsTestError.value = msg
        toast.error(msg)
        return
    }
    const rawSample = ttsTestText.value.trim()
    const sample = cleanTextForTTS(rawSample) ? rawSample : getDefaultTtsSampleText()
    void readAloud(TTS_PREVIEW_MSG_ID, sample, {
        engine,
        config: previewConfig,
        language: configStore.language,
        onError: (message: string) => {
            ttsTestError.value = message
        },
    })
}

onUnmounted(() => {
    stopTtsPreview()
    void cancelAsrTest()
})

const localStateText = () => {
    switch (localServer.state) {
        case 'running': return `${t('settings.localServerRunning')} · ${localServer.url ?? ''}`
        case 'starting': return t('settings.localServerStarting')
        case 'restarting': return t('settings.localServerRestarting')
        case 'failed': return `${t('settings.localServerFailed')}${localServer.lastError ? `：${localServer.lastError}` : ''}`
        default: return t('settings.localServerUnavailable')
    }
}

const onRestartServer = () => { restartLocalServer() }

const onCopyToken = () => {
    if (localServer.token) writeClipboard(localServer.token)
}

// 设置 › 输入框：排队消息 / 发送快捷键。radio 挂 @change 写回（方向键在组内切换只触发 change，不触发 click）
const setBusySendBehavior = (value: string) => configStore.save({ busySendBehavior: value as BusySendBehavior })

const setSendShortcut = (value: string) => configStore.save({ sendShortcut: normalizeSendShortcut(value) })

const saveAsr = () => {
    void cancelAsrTest()
    const silenceTimeout = normalizeAsrSilenceTimeout(editForm.value.asrSilenceTimeout)
    configStore.save({
        asrEngine: editForm.value.asrEngine,
        asrLanguage: normalizeAsrLanguage(editForm.value.asrLanguage),
        asrSilenceTimeout: silenceTimeout,
        asrAutoSend: Boolean(editForm.value.asrAutoSend),
    })
    configStore.saveAsrEngineConfig(editForm.value.asrEngine, {
        baseUrl: editForm.value.asrConfig.baseUrl,
        accountId: editForm.value.asrConfig.accountId ?? '',
        token: editForm.value.asrConfig.token,
        model: editForm.value.asrConfig.model,
    })
}

const saveTts = () => {
    stopTtsPreview()
    configStore.save({
        ttsEngine: editForm.value.ttsEngine,
    })
    if (editForm.value.ttsEngine === 'edge') {
        configStore.saveTtsEngineConfig('edge', {
            voice: editForm.value.ttsConfig.voice || DEFAULT_EDGE_TTS_VOICE,
        })
        return
    }
    if (editForm.value.ttsEngine === 'cloudflare') {
        configStore.saveTtsEngineConfig('cloudflare', {
            baseUrl: editForm.value.ttsConfig.baseUrl,
            accountId: editForm.value.ttsConfig.accountId ?? '',
            token: editForm.value.ttsConfig.token,
            model: editForm.value.ttsConfig.model,
        })
        return
    }
    configStore.saveTtsEngineConfig('gemini', {
        baseUrl: editForm.value.ttsConfig.baseUrl,
        token: editForm.value.ttsConfig.token,
        model: editForm.value.ttsConfig.model,
    })
}

const navigateToLogs = () => {
    router.push('/logs')
}

const getAsrEngineLabel = (engine?: string) => {
    switch (engine) {
        case 'cloudflare':
            return t('settings.asrEngineCloudflare')
        default:
            return t('settings.notConfigured')
    }
}

const getTtsEngineLabel = (engine?: string) => {
    switch (engine) {
        case 'edge':
            return t('settings.ttsEngineEdge')
        case 'cloudflare':
            return t('settings.ttsEngineCloudflare')
        case 'gemini':
            return t('settings.ttsEngineGemini')
        default:
            return t('settings.notConfigured')
    }
}

const logout = async () => {
    if (await confirm(t('settings.clearDataConfirm'), t('settings.confirmLogout'))) {
        await disconnectNotifyServer()
        clearExtensionEventCache()
        await clearAllExtensionCaches()
        configStore.clear()
        // 聊天/会话模块状态（sessionsMap、sseConnections、historyLoadedAt 等）不随路由
        // 清理，仅清配置不重载会让旧服务器数据驻留内存；重连另一台服务器时（durable 会话
        // id 是各库独立的小整数序列，跨库撞号 + attach 增量命中）可拼出混合历史。
        // 整页重载对齐 switchGateway 的兜底做法，彻底清理模块级会话内存状态
        window.location.assign('/')
    }
}
</script>

<template>
    <div class="flex flex-col h-full ">
        <ViewHeader :title="$t('settings.title')" wc-pad :is-main-page="true">
        </ViewHeader>

        <div class="flex-1 overflow-y-auto ">
            <div class="max-w-2xl mx-auto p-4 space-y-6">
                <div class="space-y-2">
                    <h4 class="text-sm font-medium text-base-content/60 px-2">{{ $t('settings.basic') }}</h4>
                    <div class="card bg-base-200 shadow-sm">
                        <ul class="divide-y divide-base-300">
                            <li class="flex items-center justify-between p-4 cursor-pointer hover:bg-base-300 transition-colors"
                                @click="openConnectionModal">
                                <div class="flex items-center gap-3">
                                    <ServerIcon class="h-5 w-5 text-base-content/60" />
                                    <div>
                                        <span class="font-medium">{{ $t('settings.gatewaySettings') }}</span>
                                        <p class="text-xs text-base-content/50 truncate max-w-48">{{
                                            configStore.apiBaseUrl
                                        }}</p>
                                    </div>
                                </div>
                                <ChevronRightIcon class="h-5 w-5 text-base-content/40" />
                            </li>

                            <li v-if="configStore.activeGateway" class="p-0">
                                <button type="button" class="w-full flex items-center justify-between p-4 text-left hover:bg-base-300 transition-colors" @click="openDevices">
                                    <div class="flex items-center gap-3"><ServerIcon class="h-5 w-5 text-base-content/60" /><span class="font-medium">{{ $t('devices.title') }}</span></div>
                                    <ChevronRightIcon class="h-5 w-5 text-base-content/40" />
                                </button>
                            </li>
                            <LocalBackupPanel v-if="isDesktopTauri && localServer.bundled && configStore.activeGateway?.type === 'local'" />
                            <CredentialProtectionPanel v-if="configStore.activeGateway" />

                            <li>
                                <label class="flex items-center justify-between gap-3 p-4">
                                    <span class="flex shrink-0 items-center gap-3 font-medium">
                                        <HomeIcon class="h-5 w-5 text-base-content/60" />
                                        {{ $t('settings.startPage') }}
                                    </span>
                                    <select v-model="startPage" :aria-label="$t('settings.startPage')"
                                        class="select select-bordered select-sm w-auto min-w-0 max-w-[60%] truncate">
                                        <option v-for="page in startPages" :key="page.value" :value="page.value">{{ page.label }}</option>
                                        <option v-if="!startPages.some(page => page.value === startPage)" :value="startPage" disabled>
                                            {{ $t('settings.startPageUnavailable') }}
                                        </option>
                                    </select>
                                </label>
                            </li>

                            <li class="flex items-center justify-between p-4">
                                <div class="flex items-center gap-3">
                                    <template v-if="configStore.isDark">
                                        <MoonIcon class="h-5 w-5 text-base-content/60" />
                                    </template>
                                    <template v-else>
                                        <SunIcon class="h-5 w-5 text-base-content/60" />
                                    </template>
                                    <span class="font-medium">{{ $t('settings.theme') }}</span>
                                </div>
                                <div class="flex items-center gap-2">
                                    <span class="text-sm text-base-content/60">{{ configStore.isDark ?
                                        $t('settings.dark') : $t('settings.light')
                                        }}</span>
                                    <input type="checkbox" class="toggle toggle-primary" :checked="configStore.isDark"
                                        @change="configStore.toggleTheme()" />
                                </div>
                            </li>

                            <li class="flex items-center justify-between p-4">
                                <div class="flex items-center gap-3">
                                    <LanguageIcon class="h-5 w-5 text-base-content/60" />
                                    <span class="font-medium ">{{ $t('settings.language') }}</span>
                                </div>
                                <div class="flex items-center gap-2">
                                    <select class="select select-bordered select-sm" :value="configStore.language"
                                        @change="(e: Event) => configStore.setLanguage((e.target as HTMLSelectElement).value as 'zh' | 'en')">
                                        <option value="zh">中文</option>
                                        <option value="en">English</option>
                                    </select>
                                </div>
                            </li>

                            <li class="hidden lg:flex items-center justify-between gap-4 p-4">
                                <div class="flex items-center gap-3">
                                    <QueueListIcon class="h-5 w-5 text-base-content/60" />
                                    <div>
                                        <span class="font-medium">{{ $t('settings.sessionTreeRail') }}</span>
                                        <p class="text-xs text-base-content/50">{{ $t('settings.sessionTreeRailDesc') }}</p>
                                    </div>
                                </div>
                                <input type="checkbox" class="toggle toggle-primary"
                                    :checked="configStore.isSessionTreeRailVisible"
                                    @change="configStore.toggleSessionTreeRail()" />
                            </li>
                        </ul>
                    </div>
                </div>

                <div class="space-y-2">
                    <h4 class="text-sm font-medium text-base-content/60 px-2">{{ $t('settings.inputBox.title') }}</h4>
                    <div class="card bg-base-200 shadow-sm">
                        <ul class="divide-y divide-base-300">
                            <!-- 分段控件用 daisyUI join radio（与 CronView / McpView 同款）：aria-label 即可见文字、跟随语言，
                                 选中项自动主色；两组 name 必须不同，否则会被浏览器算成同一组 -->
                            <li class="flex items-center justify-between gap-4 p-4">
                                <div>
                                    <span class="font-medium">{{ $t('settings.inputBox.queueMessage') }}</span>
                                    <p class="text-xs text-base-content/50">{{ $t('settings.inputBox.queueMessageDesc') }}</p>
                                </div>
                                <div class="join shrink-0">
                                    <input class="join-item btn btn-sm" type="radio" name="busy-send-behavior" value="follow"
                                        :aria-label="$t('settings.inputBox.queueWait')"
                                        :checked="configStore.busySendBehavior === 'follow'"
                                        @change="setBusySendBehavior('follow')" />
                                    <input class="join-item btn btn-sm" type="radio" name="busy-send-behavior" value="steer"
                                        :aria-label="$t('settings.inputBox.insert')"
                                        :checked="configStore.busySendBehavior === 'steer'"
                                        @change="setBusySendBehavior('steer')" />
                                </div>
                            </li>
                            <li class="flex items-center justify-between gap-4 p-4">
                                <div>
                                    <span class="font-medium">{{ $t('settings.inputBox.sendShortcut') }}</span>
                                    <p class="text-xs text-base-content/50">{{ $t('settings.inputBox.sendShortcutDesc') }}</p>
                                </div>
                                <div class="join shrink-0">
                                    <input class="join-item btn btn-sm" type="radio" name="send-shortcut" value="enter"
                                        :aria-label="$t('settings.inputBox.enter')"
                                        :checked="configStore.sendShortcut === 'enter'"
                                        @change="setSendShortcut('enter')" />
                                    <input class="join-item btn btn-sm" type="radio" name="send-shortcut" value="ctrl-enter"
                                        :aria-label="$t('settings.inputBox.ctrlEnter')"
                                        :checked="configStore.sendShortcut === 'ctrl-enter'"
                                        @change="setSendShortcut('ctrl-enter')" />
                                </div>
                            </li>
                        </ul>
                    </div>
                </div>

                <div class="space-y-2">
                    <h4 class="text-sm font-medium text-base-content/60 px-2">{{ $t('settings.voice') }}</h4>
                    <div class="card bg-base-200 shadow-sm">
                        <ul class="divide-y divide-base-300">
                            <li class="flex items-center justify-between p-4 cursor-pointer hover:bg-base-300 transition-colors"
                                @click="openAsrModal">
                                <div class="flex items-center gap-3">
                                    <MicrophoneIcon class="h-5 w-5 text-base-content/60" />
                                    <div>
                                        <span class="font-medium">{{ $t('settings.asr') }}</span>
                                        <p class="text-xs text-base-content/50">{{ getAsrEngineLabel(configStore.asrEngine) }}
                                        </p>
                                    </div>
                                </div>
                                <ChevronRightIcon class="h-5 w-5 text-base-content/40" />
                            </li>
                            <li class="flex items-center justify-between p-4 cursor-pointer hover:bg-base-300 transition-colors"
                                @click="openTtsModal">
                                <div class="flex items-center gap-3">
                                    <SpeakerWaveIcon class="h-5 w-5 text-base-content/60" />
                                    <div>
                                        <span class="font-medium">{{ $t('settings.tts') }}</span>
                                        <p class="text-xs text-base-content/50">{{ getTtsEngineLabel(configStore.ttsEngine) }}</p>
                                    </div>
                                </div>
                                <ChevronRightIcon class="h-5 w-5 text-base-content/40" />
                            </li>
                        </ul>
                    </div>
                </div>

                <div class="space-y-2">
                    <h4 class="text-sm font-medium text-base-content/60 px-2">{{ $t('settings.helpFeedback') }}</h4>
                    <div class="card bg-base-200 shadow-sm">
                        <ul class="divide-y divide-base-300">
                            <li @click="navigateToLogs"
                                class="flex items-center justify-between p-4 cursor-pointer hover:bg-base-300 transition-colors">
                                <div class="flex items-center gap-3">
                                    <DocumentTextIcon class="h-5 w-5 text-base-content/60" />
                                    <div>
                                        <span class="font-medium">{{ $t('settings.systemLogs') }}</span>
                                        <p class="text-xs text-base-content/50">{{ $t('settings.systemLogsDesc') }}</p>
                                    </div>
                                </div>
                                <ChevronRightIcon class="h-5 w-5 text-base-content/40" />
                            </li>

                            <li>
                                <a href="https://github.com/zhezzma/seedcode" target="_blank" rel="noopener noreferrer"
                                    class="flex items-center justify-between p-4 cursor-pointer hover:bg-base-300 transition-colors">
                                    <div class="flex items-center gap-3">
                                        <QuestionMarkCircleIcon class="h-5 w-5 text-base-content/60" />
                                        <span class="font-medium">{{ $t('settings.usageHelp') }}</span>
                                    </div>
                                    <ArrowTopRightOnSquareIcon class="h-5 w-5 text-base-content/40" />
                                </a>
                            </li>
                        </ul>
                    </div>
                </div>

                <div class="pt-4">
                    <button @click="logout" class="btn btn-outline btn-error btn-block gap-2">
                        <ArrowRightOnRectangleIcon class="h-5 w-5" />
                        {{ $t('settings.clearData') }}
                    </button>
                </div>

                <div class="text-center py-4">
                    <p class="text-xs text-base-content/40">Seedcode v0.1.0</p>
                </div>
            </div>
        </div>
    </div>

    <dialog id="basic_settings_modal" ref="basicSettingsModalRef" class="modal" @close="closeConnectionModal" @cancel="pairingBusy && $event.preventDefault()">
        <div class="modal-box">
            <h3 class="font-bold text-lg mb-4">{{ $t('settings.gatewaySettings') }}</h3>

            <!-- 服务器账号列表：点行 = 选中编辑（不切换、无副作用）；「连接」才切换激活（会重载）。
                 local 托管条目置顶且不可删除；选中行加高亮环，与「当前」徽标（激活态）区分 -->
            <ul class="space-y-1 mb-3">
                <li v-for="entry in visibleGateways" :key="entry.id"
                    class="flex items-center gap-2 rounded-xl border px-3 py-2 transition-colors"
                    :class="[
                        entry.id === configStore.activeGatewayId ? 'border-primary/40 bg-primary/10' : 'border-base-300',
                        editForm.editingGatewayId === entry.id && 'ring-2 ring-primary/40',
                    ]">
                    <button type="button" class="flex min-w-0 flex-1 items-center gap-2 text-left cursor-pointer"
                        :title="$t('common.edit')" :disabled="pairingBusy" @click="selectGatewayForEdit(entry.id)">
                        <span class="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold"
                            :class="entry.type === 'local' ? 'bg-primary/15 text-primary' : 'bg-base-300 text-base-content/70'">
                            {{ Array.from(entry.name)[0]?.toUpperCase() ?? '?' }}
                        </span>
                        <span class="min-w-0 flex-1">
                            <span class="block truncate text-sm font-semibold">{{ entry.name }}</span>
                            <span class="block truncate text-xs text-base-content/50">{{ entry.type === 'local' ? $t('gateway.localManaged') : entry.apiBaseUrl }}</span>
                        </span>
                        <span v-if="entry.id === configStore.activeGatewayId" class="badge badge-primary badge-sm shrink-0">{{ $t('gateway.current') }}</span>
                    </button>
                    <!-- 连接（显式激活，激活条目显示「重新连接」：编辑激活条目后负责重绑） -->
                    <button type="button" class="btn btn-ghost btn-xs shrink-0"
                        :title="entry.id === configStore.activeGatewayId ? $t('gateway.reconnect') : $t('gateway.connect')"
                        :disabled="pairingBusy" @click="connectGateway(entry)">
                        {{ entry.id === configStore.activeGatewayId ? $t('gateway.reconnect') : $t('gateway.connect') }}
                    </button>
                    <button v-if="entry.type === 'remote'" type="button" class="btn btn-ghost btn-xs shrink-0 text-error"
                        :disabled="pairingBusy" @click="removeGatewayEntry(entry)">
                        {{ $t('common.delete') }}
                    </button>
                </li>
            </ul>
            <div class="mb-4 flex gap-2">
                <button type="button" class="btn btn-outline btn-sm flex-1 gap-2" :disabled="pairingBusy" @click="startNewGatewayDraft">
                    <PlusIcon class="h-4 w-4" />
                    {{ $t('gateway.addServer') }}
                </button>
                <button type="button" class="btn btn-outline btn-sm flex-1 gap-2" :disabled="pairingBusy" @click="openQrScan">
                    <QrCodeIcon class="h-4 w-4" />
                    {{ $t('gateway.scanServer') }}
                </button>
            </div>

            <div class="divider my-0 mb-4">{{ editorTitle }}</div>

            <div class="form-control w-full space-y-4">
                <!-- local 托管条目：地址/令牌只读，展示服务端状态与重启入口 -->
                <template v-if="editingIsLocal">
                    <div class="text-sm space-y-2">
                        <p class="text-base-content/70">
                            {{ localStateText() }}
                        </p>

                        <div v-if="localServer.token" class="flex items-center gap-2 ">
                            <span class="shrink-0">{{ $t('settings.token') }}</span>
                            <code class="font-mono text-xs break-all  text-base-content/50">{{ localServer.token }}</code>
                            <button type="button" class="btn btn-ghost btn-xs shrink-0" @click="onCopyToken">
                                {{ $t('common.copy') }}
                            </button>
                        </div>

                        <p>
                            <span v-if="localServer.bundled" class="block text-xs text-base-content/50 mt-1">
                                {{ $t('settings.localServerManagedHint') }}
                            </span>
                        </p>
         
                        <button v-if="localServer.state === 'failed' || localServer.state === 'running'"
                            class="btn btn-outline btn-sm" @click="onRestartServer">
                            {{ $t('settings.restartServer') }}
                        </button>
                    </div>
                </template>
                <!-- remote 条目/新增草稿：名称 + 地址 + 令牌 -->
                <template v-else>
                    <div>
                        <label class="label">
                            <span class="label-text">{{ $t('gateway.serverName') }}</span>
                        </label>
                        <input type="text" v-model="editForm.name" :disabled="pairingBusy" :placeholder="$t('gateway.serverNamePlaceholder')"
                            class="input input-bordered w-full" />
                    </div>
                    <div>
                        <label class="label">
                            <span class="label-text">{{ $t('settings.gatewayUrl') }}</span>
                        </label>
                        <input type="text" v-model="editForm.apiBaseUrl" :disabled="pairingBusy" :placeholder="$t('settings.gatewayUrlPlaceholder')"
                            class="input input-bordered w-full" />
                    </div>
                    <div>
                        <label class="label">
                            <span class="label-text">{{ $t('devices.credentials') }}</span>
                        </label>
                        <div v-if="isNewDraft || pairMode" class="flex gap-2 mb-2">
                            <button type="button" class="btn btn-sm flex-1" :disabled="pairingBusy" :class="pairMode ? 'btn-primary' : 'btn-ghost'" @click="pairMode=true; editForm.token=''">{{ $t('devices.code') }}</button>
                            <button type="button" class="btn btn-sm flex-1" :disabled="pairingBusy" :class="!pairMode ? 'btn-primary' : 'btn-ghost'" @click="pairMode=false; pairCode=''; pairTarget=''">{{ $t('devices.legacyToken') }}</button>
                        </div>
                        <input v-if="pairMode" type="password" v-model="pairCode" :disabled="pairingBusy" autocomplete="off" :placeholder="$t('devices.enterCode')" class="input input-bordered w-full" />
                        <input v-else type="password" v-model="editForm.token" :disabled="pairingBusy" :placeholder="$t('settings.tokenPlaceholder')" class="input input-bordered w-full" />
                        <p class="text-xs text-base-content/60 mt-1">{{ pairMode ? $t('devices.importHint') : (isNewDraft ? $t('devices.legacyHint') : $t('devices.storedCredentialHint')) }}</p>
                    </div>
                </template>
            </div>
            <div class="modal-action">
                <form method="dialog">
                    <button class="btn btn-ghost mr-2" :disabled="pairingBusy">{{ $t('common.cancel') }}</button>
                    <button v-if="!editingIsLocal" type="button" class="btn btn-primary" :disabled="pairingBusy" @click="saveGatewayForm"><span v-if="pairingBusy" class="loading loading-spinner loading-xs" />{{ $t('gateway.save') }}</button>
                </form>
            </div>
        </div>
        <form method="dialog" class="modal-backdrop">
            <button>close</button>
        </form>
    </dialog>

    <QrScannerModal ref="qrScannerRef" @decoded="onQrDecoded" />
    <dialog ref="devicesModal" class="modal" @close="devicesOpen=false">
        <div class="modal-box max-w-lg">
            <DeviceManagementPanel v-if="devicesOpen" />
            <div class="modal-action"><form method="dialog"><button class="btn">{{ $t('common.close') }}</button></form></div>
        </div>
        <form method="dialog" class="modal-backdrop"><button>close</button></form>
    </dialog>

    <dialog id="asr_settings_modal" ref="asrSettingsModalRef" class="modal" @close="onAsrModalClose">
        <div class="modal-box">
            <h3 class="font-bold text-lg mb-4">{{ $t('settings.asr') }}</h3>
            <div class="form-control w-full space-y-4">
                <div class="divider my-1 text-xs text-base-content/50">{{ $t('settings.asrGeneralSettings') }}</div>
                <div>
                    <label class="label">
                        <span class="label-text">{{ $t('settings.asrLanguage') }}</span>
                    </label>
                    <select v-model="editForm.asrLanguage" class="select select-bordered w-full">
                        <option value="auto">{{ $t('settings.asrLanguageAuto') }}</option>
                        <option value="zh">{{ $t('settings.asrLanguageZh') }}</option>
                        <option value="en">{{ $t('settings.asrLanguageEn') }}</option>
                    </select>
                </div>
                <div>
                    <label class="label">
                        <span class="label-text">{{ $t('settings.asrSilenceTimeout') }}</span>
                    </label>
                    <input type="number" min="0" :max="MAX_ASR_SILENCE_TIMEOUT" step="0.5"
                        v-model.number="editForm.asrSilenceTimeout"
                        class="input input-bordered w-full" />
                    <p class="text-xs text-base-content/50 mt-1">{{ $t('settings.asrSilenceTimeoutHint') }}</p>
                </div>
                <div class="flex items-center justify-between gap-4 pt-1">
                    <div>
                        <span class="label-text">{{ $t('settings.asrAutoSend') }}</span>
                        <p class="text-xs text-base-content/50">{{ $t('settings.asrAutoSendHint') }}</p>
                    </div>
                    <input type="checkbox" class="toggle toggle-primary shrink-0"
                        v-model="editForm.asrAutoSend"
                        :disabled="!(Number(editForm.asrSilenceTimeout) > 0)" />
                </div>
                <div class="divider my-1 text-xs text-base-content/50">{{ $t('settings.asrModelSelection') }}</div>
                <div>
                    <label class="label">
                        <span class="label-text">{{ $t('settings.asrEngine') }}</span>
                    </label>
                    <select v-model="editForm.asrEngine" class="select select-bordered w-full" @change="onAsrEngineChange">
                        <option value="cloudflare">{{ $t('settings.asrEngineCloudflare') }}</option>
                    </select>
                </div>
                <div>
                    <label class="label">
                        <span class="label-text">{{ $t('settings.baseUrl') }}</span>
                    </label>
                    <input type="text" v-model="editForm.asrConfig.baseUrl"
                        :placeholder="$t('settings.baseUrlPlaceholder')"
                        class="input input-bordered w-full" />
                </div>
                <div>
                    <label class="label">
                        <span class="label-text">{{ $t('settings.accountId') }}</span>
                    </label>
                    <input type="text" v-model="editForm.asrConfig.accountId"
                        :placeholder="$t('settings.accountIdPlaceholder')"
                        class="input input-bordered w-full" />
                </div>
                <div>
                    <label class="label">
                        <span class="label-text">{{ $t('settings.engineToken') }}</span>
                    </label>
                    <input type="password" v-model="editForm.asrConfig.token"
                        :placeholder="$t('settings.engineTokenPlaceholder')"
                        class="input input-bordered w-full" />
                </div>
                <div>
                    <label class="label">
                        <span class="label-text">{{ $t('settings.modelId') }}</span>
                    </label>
                    <input type="text" v-model="editForm.asrConfig.model" :placeholder="$t('settings.asrModelPlaceholder')"
                        class="input input-bordered w-full" />
                </div>
                <div class="divider my-1 text-xs text-base-content/50">{{ $t('settings.asrTestTitle') }}</div>
                <div class="flex items-center gap-2">
                    <input type="text" readonly :value="asrTestResult"
                        :aria-label="$t('settings.asrTestTitle')"
                        :placeholder="$t('settings.asrTestPlaceholder')"
                        class="input input-bordered input-sm flex-1 min-w-0" />
                    <button type="button" class="btn btn-sm shrink-0 gap-1.5"
                        :class="asrTestState === 'recording' ? 'btn-success' : asrTestState === 'transcribing' ? 'btn-outline border-success/50 text-success' : 'btn-primary btn-outline'"
                        :title="asrTestState === 'transcribing' ? $t('common.cancel') : undefined"
                        :aria-busy="asrTestState === 'transcribing'"
                        @click="testAsr">
                        <span v-if="asrTestState === 'transcribing'" class="loading loading-spinner loading-xs"></span>
                        <StopIcon v-else-if="asrTestState === 'recording'" class="h-4 w-4" />
                        <MicrophoneIcon v-else class="h-4 w-4" />
                        <span>{{ asrTestState === 'transcribing' ? $t('settings.asrTestTranscribing') : asrTestState === 'recording' ? $t('settings.asrTestStop') : $t('settings.asrTestStart') }}</span>
                    </button>
                </div>
                <p v-if="asrTestError" role="alert" class="text-xs text-error break-words">{{ asrTestError }}</p>
            </div>
            <div class="modal-action">
                <form method="dialog">
                    <button class="btn btn-ghost mr-2">{{ $t('common.cancel') }}</button>
                    <button class="btn btn-primary" @click="saveAsr">{{ $t('common.save') }}</button>
                </form>
            </div>
        </div>
        <form method="dialog" class="modal-backdrop">
            <button>close</button>
        </form>
    </dialog>

    <dialog id="tts_settings_modal" ref="ttsSettingsModalRef" class="modal" @close="onTtsModalClose">
        <div class="modal-box">
            <h3 class="font-bold text-lg mb-4">{{ $t('settings.tts') }}</h3>
            <div class="form-control w-full space-y-4">
                <div>
                    <label class="label">
                        <span class="label-text">{{ $t('settings.ttsEngine') }}</span>
                    </label>
                    <select v-model="editForm.ttsEngine" class="select select-bordered w-full" @change="onTtsEngineChange">
                        <option value="edge">{{ $t('settings.ttsEngineEdge') }}</option>
                        <option value="cloudflare">{{ $t('settings.ttsEngineCloudflare') }}</option>
                        <option value="gemini">{{ $t('settings.ttsEngineGemini') }}</option>
                    </select>
                </div>
                <template v-if="editForm.ttsEngine === 'edge'">
                    <div>
                        <label class="label">
                            <span class="label-text">{{ $t('settings.ttsVoice') }}</span>
                        </label>
                        <select v-model="editForm.ttsConfig.voice" class="select select-bordered w-full" @change="onEdgeVoiceChange">
                            <option v-for="voice in EDGE_TTS_VOICES" :key="voice.value" :value="voice.value">
                                {{ configStore.language === 'en' ? voice.labelEn : voice.labelZh }}
                            </option>
                        </select>
                    </div>
                </template>
                <template v-else>
                    <div>
                        <label class="label">
                            <span class="label-text">{{ $t('settings.baseUrl') }}</span>
                        </label>
                        <input type="text" v-model="editForm.ttsConfig.baseUrl"
                            :placeholder="editForm.ttsEngine === 'gemini' ? $t('settings.geminiBaseUrlPlaceholder') : $t('settings.baseUrlPlaceholder')"
                            class="input input-bordered w-full" />
                    </div>
                    <div v-if="editForm.ttsEngine === 'cloudflare'">
                        <label class="label">
                            <span class="label-text">{{ $t('settings.accountId') }}</span>
                        </label>
                        <input type="text" v-model="editForm.ttsConfig.accountId"
                            :placeholder="$t('settings.accountIdPlaceholder')"
                            class="input input-bordered w-full" />
                    </div>
                    <div>
                        <label class="label">
                            <span class="label-text">{{ $t('settings.engineToken') }}</span>
                        </label>
                        <input type="password" v-model="editForm.ttsConfig.token"
                            :placeholder="$t('settings.engineTokenPlaceholder')"
                            class="input input-bordered w-full" />
                    </div>
                    <div>
                        <label class="label">
                            <span class="label-text">{{ $t('settings.modelId') }}</span>
                        </label>
                        <input type="text" v-model="editForm.ttsConfig.model"
                            @input="onTtsModelInput"
                            :placeholder="editForm.ttsEngine === 'gemini' ? $t('settings.geminiTtsModelPlaceholder') : $t('settings.cloudflareTtsModelPlaceholder')"
                            class="input input-bordered w-full" />
                    </div>
                </template>
                <div class="divider my-1 text-xs text-base-content/50">{{ $t('settings.ttsTestTitle') }}</div>
                <div class="flex items-center gap-2">
                    <input type="text" v-model="ttsTestText" @input="ttsTestTextTouched = true"
                        :aria-label="$t('settings.ttsTestTitle')"
                        :placeholder="$t('settings.ttsTestPlaceholder')"
                        class="input input-bordered input-sm flex-1 min-w-0" />
                    <button type="button" class="btn btn-sm shrink-0 gap-1.5"
                        :class="isTestingTts ? 'btn-error btn-outline' : 'btn-primary btn-outline'"
                        @click="testTts">
                        <StopIcon v-if="isTestingTts" class="h-4 w-4" />
                        <SpeakerWaveIcon v-else class="h-4 w-4" />
                        <span>{{ isTestingTts ? $t('settings.ttsTestStop') : $t('settings.ttsTestPlay') }}</span>
                    </button>
                </div>
                <p v-if="ttsTestError" role="alert" class="text-xs text-error break-words">{{ ttsTestError }}</p>
            </div>
            <div class="modal-action">
                <form method="dialog">
                    <button class="btn btn-ghost mr-2">{{ $t('common.cancel') }}</button>
                    <button class="btn btn-primary" @click="saveTts">{{ $t('common.save') }}</button>
                </form>
            </div>
        </div>
        <form method="dialog" class="modal-backdrop">
            <button>close</button>
        </form>
    </dialog>
</template>
