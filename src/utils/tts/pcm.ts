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
    let firstSample: number | null = null
    let pendingByte: number | null = null

    if (prevPendingByte !== null) {
        // 零拷贝拼接首采样：低字节为 prevPendingByte，高字节为 data[0]（Int16 Little-Endian）
        let int16 = (data[0] << 8) | prevPendingByte
        if (int16 >= 0x8000) int16 -= 0x10000
        firstSample = int16 / 32768.0
        bytes = data.subarray(1)
    }

    if ((bytes.length & 1) === 1) {
        pendingByte = bytes[bytes.length - 1]
        bytes = bytes.subarray(0, bytes.length - 1)
    }

    const bodySamples = bytes.length / 2
    const totalSamples = bodySamples + (firstSample !== null ? 1 : 0)
    if (totalSamples <= 0) {
        return { samples: new Float32Array(0), pendingByte }
    }

    const samples = new Float32Array(totalSamples)
    let outIdx = 0
    if (firstSample !== null) {
        samples[outIdx++] = firstSample
    }

    if (bodySamples > 0) {
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        for (let i = 0; i < bodySamples; i++) {
            const int16 = view.getInt16(i * 2, true)
            samples[outIdx++] = int16 / 32768.0
        }
    }

    return { samples, pendingByte }
}
