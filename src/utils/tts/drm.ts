import { sha256Hex } from '../mcp.ts'

export const CHROMIUM_FULL_VERSION = '130.0.2849.68'
export const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4'
const WINDOWS_FILE_TIME_EPOCH = 11644473600n

export async function generateSecMsGecToken() {
    const ticks = BigInt(Math.floor((Date.now() / 1000) + Number(WINDOWS_FILE_TIME_EPOCH))) * 10000000n
    const roundedTicks = ticks - (ticks % 3000000000n)
    const strToHash = `${roundedTicks}${TRUSTED_CLIENT_TOKEN}`

    if (window.crypto && window.crypto.subtle) {
        try {
            const encoder = new TextEncoder()
            const data = encoder.encode(strToHash)
            const hashBuffer = await window.crypto.subtle.digest('SHA-256', data)
            const hashArray = Array.from(new Uint8Array(hashBuffer))
            return hashArray.map(b => b.toString(16).padStart(2, '0')).join('').toUpperCase()
        } catch (e) {
            return sha256Hex(strToHash).toUpperCase()
        }
    } else {
        return sha256Hex(strToHash).toUpperCase()
    }
}