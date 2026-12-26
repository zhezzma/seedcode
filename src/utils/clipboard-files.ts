/** Normalize ClipboardItem files once for both inline edit and the main composer. */
export function extractClipboardFiles(data: DataTransfer | null | undefined): File[] {
    const files: File[] = []
    for (const item of Array.from(data?.items ?? [])) {
        if (item.kind !== 'file') continue
        const blob = item.getAsFile()
        if (!blob) continue
        const rawSubtype = (item.type.split(';')[0]?.split('/')[1] || 'bin').trim().toLowerCase()
        const ext = (rawSubtype === 'x-icon' ? 'ico' : rawSubtype.replace(/[^a-z0-9]/gi, '')) || 'bin'
        files.push(blob.name ? blob : new File([blob], `clipboard-${Date.now()}-${files.length}.${ext}`, {
            type: item.type || 'application/octet-stream',
        }))
    }
    return files
}
