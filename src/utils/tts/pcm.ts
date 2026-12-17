export interface PcmDecodeResult {
    samples: Float32Array
    pendingByte: number | null
}

/**
 * 16-bit Little-Endian PCM 流式解码（纯函数）：
 * - 若上片遗留 1 字节，拼接后再按 2 字节对齐；
 * - 若总字节数为奇数，暂存末字节到下一片，避免丢尾字节造成后续采样错位爆音；
 * - 严格按 bytes.byteOffset / bytes.byteLength 构造 DataView，正确支持非零偏移 subarray。
 */
export function decodePcm16LeChunk(
    data: Uint8Array,
    prevPendingByte: number | null,
): PcmDecodeResult {
    if (data.length === 0) {
        return { samples: new Float32Array(0), pendingByte: prevPendingByte }
    }

    let bytes = data
    let pendingByte: number | null = null

    if (prevPendingByte !== null) {
        const combined = new Uint8Array(data.length + 1)
        combined[0] = prevPendingByte
        combined.set(data, 1)
        bytes = combined
    }

    if ((bytes.length & 1) === 1) {
        pendingByte = bytes[bytes.length - 1]
        bytes = bytes.subarray(0, bytes.length - 1)
    }

    const numSamples = bytes.length / 2
    if (numSamples <= 0) {
        return { samples: new Float32Array(0), pendingByte }
    }

    const samples = new Float32Array(numSamples)
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

    for (let i = 0; i < numSamples; i++) {
        const int16 = view.getInt16(i * 2, true)
        samples[i] = int16 / 32768.0
    }

    return { samples, pendingByte }
}
