import type MarkdownIt from 'markdown-it'
import type Token from 'markdown-it/lib/token.mjs'

const SLIDE_SEPARATOR_RE = /^\s*<!--\s*slide\s*-->\s*$/i
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})\s*$/

interface CarouselEnv {
  source?: string
  references?: Record<string, unknown>
  _carouselDepth?: number
  [key: string]: unknown
}

interface CarouselOpenMeta {
  carouselId: string
  slideCount: number
}

interface CarouselSlideMeta {
  index: number
  isMediaOnly: boolean
  caption: string
}

interface SlideChunk {
  content: string
  /** 0-based line offset of the slide's first non-blank line within token.content */
  lineOffset: number
}

function splitCarouselSlidesWithOffsets(raw: string): SlideChunk[] {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n')
  const chunks: SlideChunk[] = []
  let current: string[] = []
  let bufferStartLine = 0
  let fenceChar: '`' | '~' | null = null
  let fenceLen = 0

  const flush = () => {
    let firstNonBlank = 0
    while (firstNonBlank < current.length && current[firstNonBlank].trim() === '') {
      firstNonBlank++
    }
    let lastNonBlank = current.length - 1
    while (lastNonBlank >= firstNonBlank && current[lastNonBlank].trim() === '') {
      lastNonBlank--
    }
    if (firstNonBlank <= lastNonBlank) {
      chunks.push({
        content: current.slice(firstNonBlank, lastNonBlank + 1).join('\n'),
        lineOffset: bufferStartLine + firstNonBlank,
      })
    }
  }

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx]
    if (fenceChar === null) {
      if (SLIDE_SEPARATOR_RE.test(line)) {
        flush()
        current = []
        bufferStartLine = lineIdx + 1
        continue
      }

      const openMatch = FENCE_OPEN_RE.exec(line)
      if (openMatch) {
        const marker = openMatch[1]
        const info = openMatch[2]
        // CommonMark: backtick fence info strings cannot contain backticks
        if (marker[0] !== '`' || !info.includes('`')) {
          fenceChar = marker[0] as '`' | '~'
          fenceLen = marker.length
        }
      }
    } else {
      const closeMatch = FENCE_CLOSE_RE.exec(line)
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        fenceChar = null
        fenceLen = 0
      }
    }

    current.push(line)
  }

  flush()
  return chunks
}

/**
 * Split raw carousel fence body on standalone `<!-- slide -->` lines while
 * ignoring delimiters that appear inside nested fenced code blocks.
 */
export function splitCarouselSlides(raw: string): string[] {
  return splitCarouselSlidesWithOffsets(raw).map(chunk => chunk.content.trim())
}

function shiftTokenLineMaps(tokens: Token[], lineOffset: number): void {
  if (lineOffset === 0) return
  for (const token of tokens) {
    if (token.map) {
      token.map = [token.map[0] + lineOffset, token.map[1] + lineOffset]
    }
  }
}

function extractStandaloneImageInfo(
  md: MarkdownIt,
  slideTokens: Token[],
  env: CarouselEnv,
): { inlineToken: Token; caption: string } | null {
  if (
    slideTokens.length !== 3 ||
    slideTokens[0].type !== 'paragraph_open' ||
    slideTokens[1].type !== 'inline' ||
    slideTokens[2].type !== 'paragraph_close'
  ) {
    return null
  }

  const inlineToken = slideTokens[1]
  const children = inlineToken.children || []
  let imageToken: Token | null = null

  if (children.length === 1 && children[0].type === 'image') {
    imageToken = children[0]
  } else if (
    children.length === 3 &&
    children[0].type === 'link_open' &&
    children[1].type === 'image' &&
    children[2].type === 'link_close'
  ) {
    imageToken = children[1]
  }

  if (!imageToken) return null

  const altText = imageToken.children
    ? md.renderer.renderInlineAsText(imageToken.children, md.options, env).trim()
    : (imageToken.content || '').trim()
  const titleText = (imageToken.attrGet('title') || '').trim()

  return {
    inlineToken,
    caption: altText || titleText,
  }
}

/**
 * Markdown-it plugin for ````carousel ... ```` blocks with `<!-- slide -->` separators.
 *
 * Expands carousel fences in the core phase so inner tokens (images, code blocks,
 * mermaid diagrams, links, math) are first-class markdown-it tokens — allowing
 * downstream consumers like session-image-gallery, URL resolution, and lightbox
 * preview to work seamlessly across all slides.
 */
export default function markdownItCarousel(md: MarkdownIt): void {
  md.core.ruler.push('carousel', (state) => {
    const env = (state.env || {}) as CarouselEnv
    const depth = typeof env._carouselDepth === 'number' ? env._carouselDepth : 0
    // Guard against nested carousels causing unbounded recursion
    if (depth >= 1) return

    const tokens = state.tokens
    let hasCarousel = false
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]
      if (token.type === 'fence' && token.info.trim().toLowerCase() === 'carousel') {
        hasCarousel = true
        break
      }
    }
    if (!hasCarousel) return

    const expanded: Token[] = []
    let carouselOrdinal = 0

    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]
      if (token.type !== 'fence' || token.info.trim().toLowerCase() !== 'carousel') {
        expanded.push(token)
        continue
      }

      const slides = splitCarouselSlidesWithOffsets(token.content)
      if (slides.length === 0) {
        expanded.push(token)
        continue
      }

      const carouselId = `carousel-${carouselOrdinal++}`

      const openToken = new state.Token('carousel_open', 'div', 1)
      openToken.block = true
      openToken.map = token.map
      openToken.meta = {
        carouselId,
        slideCount: slides.length,
      } satisfies CarouselOpenMeta
      expanded.push(openToken)

      const outerContentStartLine = token.map ? token.map[0] + 1 : null

      for (let slideIdx = 0; slideIdx < slides.length; slideIdx++) {
        const slide = slides[slideIdx]
        const slideEnv: CarouselEnv = {
          ...env,
          source: slide.content,
          references: env.references ? { ...env.references } : undefined,
          _carouselDepth: depth + 1,
        }
        const slideTokens = md.parse(slide.content, slideEnv)
        // Rebase slide token line maps back to the outer document so downstream
        // renderers (e.g. markdown-it-mermaid closing-fence detection) read the
        // exact lines from outer env.source.
        if (outerContentStartLine !== null) {
          shiftTokenLineMaps(slideTokens, outerContentStartLine + slide.lineOffset)
        }

        const standaloneImage = extractStandaloneImageInfo(md, slideTokens, slideEnv)

        const slideMeta: CarouselSlideMeta = {
          index: slideIdx,
          isMediaOnly: standaloneImage !== null,
          caption: standaloneImage?.caption ?? '',
        }

        const slideOpen = new state.Token('carousel_slide_open', 'div', 1)
        slideOpen.block = true
        slideOpen.meta = slideMeta
        expanded.push(slideOpen)

        if (standaloneImage) {
          expanded.push(standaloneImage.inlineToken)
        } else {
          expanded.push(...slideTokens)
        }

        const slideClose = new state.Token('carousel_slide_close', 'div', -1)
        slideClose.block = true
        slideClose.meta = slideMeta
        expanded.push(slideClose)
      }

      const closeToken = new state.Token('carousel_close', 'div', -1)
      closeToken.block = true
      expanded.push(closeToken)
    }

    state.tokens = expanded
  })

  md.renderer.rules.carousel_open = (tokens, idx) => {
    const meta = tokens[idx].meta as CarouselOpenMeta
    const count = meta.slideCount
    const carouselId = md.utils.escapeHtml(meta.carouselId)
    const nextDisabled = count <= 1 ? ' disabled' : ''

    const dots: string[] = []
    for (let i = 0; i < count; i++) {
      const activeClass = i === 0 ? ' is-active' : ''
      const selected = i === 0 ? 'true' : 'false'
      dots.push(
        `<button type="button" class="md-carousel-dot${activeClass}" data-carousel-action="goto" data-carousel-index="${i}" role="tab" aria-selected="${selected}" aria-label="Slide ${i + 1}"></button>`,
      )
    }

    return (
      `<div class="md-carousel" data-carousel-id="${carouselId}" data-carousel-active="0" data-carousel-count="${count}" tabindex="0" role="region" aria-roledescription="carousel">` +
      `<div class="md-carousel-header">` +
      `<button type="button" class="md-carousel-nav md-carousel-prev" data-carousel-action="prev" disabled aria-label="Previous">Previous</button>` +
      `<div class="md-carousel-dots" role="tablist">${dots.join('')}</div>` +
      `<button type="button" class="md-carousel-nav md-carousel-next" data-carousel-action="next"${nextDisabled} aria-label="Next">Next</button>` +
      `</div>` +
      `<div class="md-carousel-viewport">`
    )
  }

  md.renderer.rules.carousel_close = () => `</div></div>`

  md.renderer.rules.carousel_slide_open = (tokens, idx) => {
    const meta = tokens[idx].meta as CarouselSlideMeta
    const isActive = meta.index === 0
    const activeClass = isActive ? ' is-active' : ''
    const ariaHidden = isActive ? 'false' : 'true'
    const innerOpen = meta.isMediaOnly
      ? `<figure class="md-carousel-figure"><div class="md-carousel-frame">`
      : `<div class="md-carousel-card">`

    return `<div class="md-carousel-slide${activeClass}" data-carousel-slide="${meta.index}" role="tabpanel" aria-hidden="${ariaHidden}">${innerOpen}`
  }

  md.renderer.rules.carousel_slide_close = (tokens, idx) => {
    const meta = tokens[idx].meta as CarouselSlideMeta
    if (meta.isMediaOnly) {
      const captionHtml = meta.caption
        ? `<figcaption class="md-carousel-caption">${md.utils.escapeHtml(meta.caption)}</figcaption>`
        : ''
      return `</div>${captionHtml}</figure></div>`
    }
    return `</div></div>`
  }
}
