import test from 'node:test'
import assert from 'node:assert/strict'

import {
    MAX_FILE_SIZE_BYTES,
    MAX_DOCUMENT_CHARS,
    assertFileSizeLimit,
    isLikelyBinaryBytes,
    extractPdfTextWithLimits,
    formatExcelSheetsWithLimits,
    truncateTextWithNotice,
    readFileTextAsync,
} from '../src/utils/fileReader.ts'

test('assertFileSizeLimit allows files up to limit and rejects oversized files', () => {
    assert.doesNotThrow(() => assertFileSizeLimit(0))
    assert.doesNotThrow(() => assertFileSizeLimit(MAX_FILE_SIZE_BYTES))
    assert.throws(() => assertFileSizeLimit(MAX_FILE_SIZE_BYTES + 1), /20MB/)
})

test('isLikelyBinaryBytes allows UTF-8/ASCII text and UTF-16 BOM text, blocks NUL and dense control bytes', () => {
    const encoder = new TextEncoder()
    assert.equal(isLikelyBinaryBytes(new Uint8Array(0)), false)
    assert.equal(isLikelyBinaryBytes(encoder.encode('Hello world\n你好世界\t123')), false)

    // UTF-8 BOM + text
    const utf8Bom = new Uint8Array([0xef, 0xbb, 0xbf, ...encoder.encode('plain text')])
    assert.equal(isLikelyBinaryBytes(utf8Bom), false)

    // UTF-16 LE BOM with embedded 0x00 high bytes must NOT be misclassified as binary
    const utf16Le = new Uint8Array([0xff, 0xfe, 0x48, 0x00, 0x69, 0x00, 0x0a, 0x00])
    assert.equal(isLikelyBinaryBytes(utf16Le), false)

    // UTF-16 BE BOM with embedded 0x00 high bytes must NOT be misclassified as binary
    const utf16Be = new Uint8Array([0xfe, 0xff, 0x00, 0x48, 0x00, 0x69])
    assert.equal(isLikelyBinaryBytes(utf16Be), false)

    // NUL byte in non-UTF-16 stream (e.g. PNG/ELF/ZIP) -> binary
    const withNul = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01])
    assert.equal(isLikelyBinaryBytes(withNul), true)

    // Dense non-whitespace control bytes without NUL -> binary
    const denseControl = new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x41, 0x42])
    assert.equal(isLikelyBinaryBytes(denseControl), true)
})

test('extractPdfTextWithLimits enforces page cap and char cap with truncation notice', async () => {
    const fakePdf = {
        numPages: 5,
        async getPage(pageNumber: number) {
            return {
                async getTextContent() {
                    return { items: [{ str: `page-${pageNumber}` }] }
                },
            }
        },
    }

    // Normal within limits: exact output, no notice
    const full = await extractPdfTextWithLimits(fakePdf, { maxPages: 10, maxChars: 1000 })
    assert.equal(full, 'page-1\npage-2\npage-3\npage-4\npage-5\n')

    // Page cap hit
    const pageCapped = await extractPdfTextWithLimits(fakePdf, { maxPages: 2, maxChars: 1000 })
    assert.match(pageCapped, /^page-1\npage-2\n/)
    assert.match(pageCapped, /已截断/)
    assert.doesNotMatch(pageCapped, /page-3/)

    // Char cap hit
    const charCapped = await extractPdfTextWithLimits(fakePdf, { maxPages: 10, maxChars: 10 })
    assert.match(charCapped, /^page-1\npag/)
    assert.match(charCapped, /已截断/)
})

test('formatExcelSheetsWithLimits enforces row cap and char cap with truncation notice', () => {
    const sheets = [
        { name: 'S1', rows: [['a', 1], ['b', 2], ['c', 3]] },
        { name: 'S2', rows: [['d', 4]] },
    ]

    // Normal within limits
    const full = formatExcelSheetsWithLimits(sheets, { maxRows: 10, maxChars: 1000 })
    assert.equal(full, 'Sheet: S1\na, 1\nb, 2\nc, 3\n\nSheet: S2\nd, 4\n\n')

    // Row cap hit
    const rowCapped = formatExcelSheetsWithLimits(sheets, { maxRows: 2, maxChars: 1000 })
    assert.match(rowCapped, /^Sheet: S1\na, 1\nb, 2\n/)
    assert.doesNotMatch(rowCapped, /c, 3/)
    assert.match(rowCapped, /已截断/)

    // Char cap hit
    const charCapped = formatExcelSheetsWithLimits(sheets, { maxRows: 10, maxChars: 15 })
    assert.match(charCapped, /已截断/)

    // [满行 Sheet, 空 Sheet, 非空 Sheet]：空 Sheet 不能提前 break 吞掉后续非空 Sheet 的截断提示
    const withEmptyMiddle = formatExcelSheetsWithLimits(
        [
            { name: 'Full', rows: [['a', 1], ['b', 2]] },
            { name: 'Empty', rows: [] },
            { name: 'Tail', rows: [['c', 3]] },
        ],
        { maxRows: 2, maxChars: 1000 },
    )
    assert.match(withEmptyMiddle, /^Sheet: Full\na, 1\nb, 2\n\n/)
    assert.doesNotMatch(withEmptyMiddle, /Sheet: Empty/)
    assert.doesNotMatch(withEmptyMiddle, /Sheet: Tail/)
    assert.match(withEmptyMiddle, /已截断/)

    // [满行 Sheet, 空 Sheet]：后面只有空 Sheet，无数据被丢弃，不应误报截断
    const withEmptyTailOnly = formatExcelSheetsWithLimits(
        [
            { name: 'Full', rows: [['a', 1], ['b', 2]] },
            { name: 'Empty', rows: [] },
        ],
        { maxRows: 2, maxChars: 1000 },
    )
    assert.doesNotMatch(withEmptyTailOnly, /已截断/)
})

test('truncateTextWithNotice keeps short text and appends notice for long text', () => {
    assert.equal(truncateTextWithNotice('abc', 5), 'abc')
    const truncated = truncateTextWithNotice('abcdef', 3)
    assert.ok(truncated.startsWith('abc'))
    assert.match(truncated, /已截断/)
})

test('readFileTextAsync enforces MAX_DOCUMENT_CHARS cap with truncation notice', async () => {
    const originalFileReader = globalThis.FileReader

    class MockFileReader {
        result: string | ArrayBuffer | null = null
        onload: ((e: { target: { result: string | ArrayBuffer | null } }) => void) | null = null
        onerror: ((e: unknown) => void) | null = null

        readAsArrayBuffer(blob: Blob) {
            blob.arrayBuffer().then(
                (buf) => {
                    this.result = buf
                    this.onload?.({ target: { result: buf } })
                },
                (err) => this.onerror?.(err),
            )
        }

        readAsText(blob: Blob) {
            blob.text().then(
                (text) => {
                    this.result = text
                    this.onload?.({ target: { result: text } })
                },
                (err) => this.onerror?.(err),
            )
        }
    }

    ;(globalThis as any).FileReader = MockFileReader
    try {
        const shortFile = new File(['hello world'], 'short.txt', { type: 'text/plain' })
        assert.equal(await readFileTextAsync(shortFile), 'hello world')

        const oversizedText = 'x'.repeat(MAX_DOCUMENT_CHARS + 500)
        const longFile = new File([oversizedText], 'large.txt', { type: 'text/plain' })
        const result = await readFileTextAsync(longFile)
        assert.ok(result.startsWith('x'.repeat(MAX_DOCUMENT_CHARS)))
        assert.match(result, /已截断/)
        assert.ok(result.length < oversizedText.length)
    } finally {
        ;(globalThis as any).FileReader = originalFileReader
    }
})
