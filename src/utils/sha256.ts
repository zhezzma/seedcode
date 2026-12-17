/** SHA-256（原始字节流 / UTF-8 字符串 → 64 位小写 hex），标准 FIPS 180-4；与 node:crypto 逐位一致。 */
const SHA256_K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]

function rotr32(x: number, n: number): number {
    return ((x >>> n) | (x << (32 - n))) | 0
}

export function sha256BytesHex(data: Uint8Array): string {
    // 填充：msg || 0x80 || 零填充 || 8 字节大端 bit 长度，总长 64 字节对齐
    const totalLen = ((data.length + 9 + 63) >> 6) << 6
    const padded = new Uint8Array(totalLen)
    padded.set(data)
    padded[data.length] = 0x80
    const view = new DataView(padded.buffer)
    view.setUint32(totalLen - 8, Math.floor((data.length / 0x20000000)), false)
    view.setUint32(totalLen - 4, (data.length << 3) >>> 0, false)

    const h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]
    const w = new Int32Array(64)
    for (let off = 0; off < totalLen; off += 64) {
        for (let i = 0; i < 16; i++) w[i] = view.getInt32(off + i * 4, false)
        for (let i = 16; i < 64; i++) {
            const s0 = rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >>> 3)
            const s1 = rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >>> 10)
            w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0
        }
        let a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7]
        for (let i = 0; i < 64; i++) {
            const S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25)
            const ch = (e & f) ^ (~e & g)
            const t1 = (hh + S1 + ch + SHA256_K[i] + w[i]) | 0
            const S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22)
            const maj = (a & b) ^ (a & c) ^ (b & c)
            const t2 = (S0 + maj) | 0
            hh = g; g = f; f = e
            e = (d + t1) | 0
            d = c; c = b; b = a
            a = (t1 + t2) | 0
        }
        h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0
        h[4] = (h[4] + e) | 0; h[5] = (h[5] + f) | 0; h[6] = (h[6] + g) | 0; h[7] = (h[7] + hh) | 0
    }
    return h.map((x) => (x >>> 0).toString(16).padStart(8, '0')).join('')
}

export function sha256Hex(input: string): string {
    return sha256BytesHex(new TextEncoder().encode(input))
}
