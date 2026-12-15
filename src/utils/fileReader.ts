export const MAX_FILE_SIZE_BYTES = 20 * 1024 * 1024
export const BINARY_SNIFF_BYTES = 8 * 1024
export const MAX_PDF_PAGES = 100
export const MAX_EXCEL_ROWS = 5000
export const MAX_DOCUMENT_CHARS = 200_000

let pdfjsPromise: Promise<any> | null = null;

async function loadPdfJs() {
    if (!pdfjsPromise) {
        pdfjsPromise = (async () => {
            //@ts-ignore
            const pdfjsLib = await import('pdfjs-dist');
            // 首次加载 PDF.js 时配置 worker，避免首屏加载顶层静态依赖
            //@ts-ignore
            pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
                'pdfjs-dist/build/pdf.worker.min.mjs',
                import.meta.url,
            ).toString();
            return pdfjsLib;
        })().catch((err) => {
            pdfjsPromise = null;
            throw err;
        });
    }
    return pdfjsPromise;
}

export function assertFileSizeLimit(size: number, maxBytes: number = MAX_FILE_SIZE_BYTES): void {
    if (size > maxBytes) {
        const limitMb = Math.round(maxBytes / (1024 * 1024));
        throw new Error(`File size (${size} bytes) exceeds the ${limitMb}MB limit`);
    }
}

/**
 * 嗅探前 8KB 字节是否像二进制文件：
 * - 先识别 UTF-16 LE/BE BOM（FF FE / FE FF），避免把 UTF-16 文本里的 0x00 高字节误判为二进制；
 * - 其余内容若出现 NUL 字节（0x00）或控制字符占比 > 30% 则判定为二进制。
 */
export function isLikelyBinaryBytes(bytes: Uint8Array): boolean {
    if (bytes.length === 0) return false;

    // UTF-16 LE / UTF-16 BE BOM（含 UTF-32 LE 前缀 FF FE）
    if (
        bytes.length >= 2 &&
        ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))
    ) {
        return false;
    }

    const start =
        bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
            ? 3
            : 0;
    const end = Math.min(bytes.length, BINARY_SNIFF_BYTES);
    const sampleLength = end - start;
    if (sampleLength <= 0) return false;

    let suspiciousControlCount = 0;
    for (let i = start; i < end; i++) {
        const byte = bytes[i];
        if (byte === 0x00) {
            return true;
        }
        // 允许常规空白/转义控制符：\t(0x09) \n(0x0A) \v(0x0B) \f(0x0C) \r(0x0D) ESC(0x1B)
        if ((byte < 0x09) || (byte >= 0x0e && byte < 0x20 && byte !== 0x1b)) {
            suspiciousControlCount++;
        }
    }

    return suspiciousControlCount / sampleLength > 0.3;
}

export function truncateTextWithNotice(
    text: string,
    maxChars: number = MAX_DOCUMENT_CHARS,
    notice: string = `\n...[内容已截断：已达到最大提取上限（最多 ${maxChars} 字符）]`,
): string {
    if (text.length <= maxChars) return text;
    return text.slice(0, maxChars) + notice;
}

export interface PdfLikeDocument {
    numPages: number
    getPage(pageNumber: number): Promise<{
        getTextContent(): Promise<{ items: Array<{ str?: string }> }>
    }>
}

export async function extractPdfTextWithLimits(
    pdf: PdfLikeDocument,
    options?: { maxPages?: number; maxChars?: number },
): Promise<string> {
    const maxPages = options?.maxPages ?? MAX_PDF_PAGES;
    const maxChars = options?.maxChars ?? MAX_DOCUMENT_CHARS;
    const pageLimit = Math.min(pdf.numPages, maxPages);

    let text = '';
    let truncatedByChars = false;
    let processedPages = 0;

    for (let i = 1; i <= pageLimit; i++) {
        const page = await pdf.getPage(i);
        const content = await page.getTextContent();
        const pageText = content.items.map((item) => item.str ?? '').join(' ') + '\n';
        processedPages = i;

        if (text.length + pageText.length > maxChars) {
            text += pageText.slice(0, Math.max(0, maxChars - text.length));
            truncatedByChars = true;
            break;
        }
        text += pageText;
    }

    const truncatedByPages = pdf.numPages > pageLimit;
    if (truncatedByChars || truncatedByPages) {
        text += `\n...[内容已截断：已提取 ${processedPages}/${pdf.numPages} 页，最多 ${maxPages} 页 / ${maxChars} 字符]`;
    }

    return text;
}

export interface ExcelSheetData {
    name: string
    rows: unknown[][]
}

export function formatExcelSheetsWithLimits(
    sheets: ExcelSheetData[],
    options?: { maxRows?: number; maxChars?: number },
): string {
    const maxRows = options?.maxRows ?? MAX_EXCEL_ROWS;
    const maxChars = options?.maxChars ?? MAX_DOCUMENT_CHARS;

    let result = '';
    let totalRows = 0;
    let truncatedByRows = false;
    let truncatedByChars = false;

    const appendChunk = (chunk: string): boolean => {
        if (result.length + chunk.length > maxChars) {
            result += chunk.slice(0, Math.max(0, maxChars - result.length));
            truncatedByChars = true;
            return false;
        }
        result += chunk;
        return true;
    };

    for (const sheet of sheets) {
        if (totalRows >= maxRows) {
            if (sheet.rows.length > 0) {
                truncatedByRows = true;
                break;
            }
            continue;
        }

        if (!appendChunk(`Sheet: ${sheet.name}\n`)) {
            break;
        }

        for (const row of sheet.rows) {
            if (totalRows >= maxRows) {
                truncatedByRows = true;
                break;
            }
            if (!appendChunk(row.join(', ') + '\n')) {
                break;
            }
            totalRows++;
        }

        if (truncatedByChars || truncatedByRows) {
            break;
        }

        if (!appendChunk('\n')) {
            break;
        }
    }

    if (truncatedByRows || truncatedByChars) {
        result += `\n...[内容已截断：已提取 ${totalRows} 行，最多 ${maxRows} 行 / ${maxChars} 字符]`;
    }

    return result;
}

/**
 * 读取文件为ArrayBuffer
 */
export async function readFileBufferAsync(file: Blob): Promise<ArrayBuffer> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = (e) => resolve(e.target?.result as ArrayBuffer);
        reader.onerror = (e) => reject(e);
        reader.readAsArrayBuffer(file);
    });
}

/**
 * 读取文件为文本内容
 */
export async function readFileTextAsync(file: File): Promise<string> {
    assertFileSizeLimit(file.size);
    const headBuffer = await readFileBufferAsync(file.slice(0, BINARY_SNIFF_BYTES));
    if (isLikelyBinaryBytes(new Uint8Array(headBuffer))) {
        throw new Error(`Binary file cannot be read as text: ${file.name}`);
    }

    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = function (e) {
            const text = typeof e.target?.result === 'string' ? e.target.result : '';
            resolve(truncateTextWithNotice(text, MAX_DOCUMENT_CHARS));
        };
        reader.onerror = function (e) {
            reject(e);
        };
        reader.readAsText(file);
    });
}

/**
 * 读取文件为DataURL（用于图片）
 */
export async function readFileDataUrlAsync(file: File): Promise<string> {
    assertFileSizeLimit(file.size);
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.readAsDataURL(file);
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = error => reject(error);
    });
}

/**
 * 读取DOCX文件内容
 */
export async function readDocxFile(file: File): Promise<string> {
    assertFileSizeLimit(file.size);
    const [arrayBuffer, mammothMod] = await Promise.all([
        readFileBufferAsync(file),
        //@ts-ignore
        import('mammoth/mammoth.browser'),
    ]);
    const mammoth = (mammothMod as any).default ?? mammothMod;
    const result = await mammoth.extractRawText({ arrayBuffer });
    return truncateTextWithNotice(result.value, MAX_DOCUMENT_CHARS);
}

/**
 * 读取PDF文件内容
 */
export async function readPdfFile(file: File): Promise<string> {
    assertFileSizeLimit(file.size);
    const [arrayBuffer, pdfjsLib] = await Promise.all([
        readFileBufferAsync(file),
        loadPdfJs(),
    ]);
    const pdf = await pdfjsLib.getDocument(arrayBuffer).promise;
    try {
        return await extractPdfTextWithLimits(pdf);
    } finally {
        await pdf.destroy();
    }
}

/**
 * 读取Excel文件内容
 */
export async function readExcelFile(file: File): Promise<string> {
    assertFileSizeLimit(file.size);
    const [arrayBuffer, XLSX] = await Promise.all([
        readFileBufferAsync(file),
        import('xlsx'),
    ]);
    const workbook = XLSX.read(new Uint8Array(arrayBuffer), {
        type: 'array',
        sheetRows: MAX_EXCEL_ROWS + 1,
    });
    const sheets: ExcelSheetData[] = workbook.SheetNames.map((sheetName) => {
        const worksheet = workbook.Sheets[sheetName];
        const rows = XLSX.utils.sheet_to_json(worksheet, { header: 1 }) as unknown[][];
        return { name: sheetName, rows };
    });
    return formatExcelSheetsWithLimits(sheets);
}

/**
 * 根据文件类型自动选择合适的读取方法
 */
export async function readFile(file: File): Promise<string> {
    assertFileSizeLimit(file.size);
    if (file.type?.startsWith('image/')) {
        return await readFileDataUrlAsync(file);
    }
    const extension = file.name.split('.').pop()?.toLowerCase();

    switch (extension) {
        case 'docx':
            return await readDocxFile(file);
        case 'pdf':
            return await readPdfFile(file);
        case 'xlsx':
        case 'xls':
            return await readExcelFile(file);
        case 'png':
        case 'jpg':
        case 'jpeg':
        case 'gif':
        case 'bmp':
        case 'webp':
            return await readFileDataUrlAsync(file);
        default:
            return await readFileTextAsync(file);
    }
}
