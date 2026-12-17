import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createMarkdownItInstance } from '../src/utils/markdown/markdown-config.ts'
import { splitCarouselSlides } from '../src/utils/markdown/markdown-it-carousel.ts'
import {
  clampCarouselIndex,
  setCarouselIndex,
  captureCarouselState,
  enhanceRenderedCarousels,
  handleCarouselClick,
  handleCarouselKeydown,
} from '../src/utils/markdown/carousel-controller.ts'
import { resolveMarkdownResourceUrls } from '../src/utils/media-url.ts'
import { collectSessionImageSources } from '../src/utils/session-image-gallery.ts'
import enLocale from '../src/i18n/en.ts'
import zhLocale from '../src/i18n/zh.ts'

const testDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(testDir, '..')

const SAMPLE_IMAGE_CAROUSEL = [
  '````carousel',
  '![档位 1 — 实测 2.63 头身（超萌 Q 版二头半）](C:/Users/example/images/tier1_2head.png)',
  '<!-- slide -->',
  '![档位 2 — 实测 3.37 头身（经典横版小人）](C:/Users/example/images/tier2_3head.png)',
  '<!-- slide -->',
  '![档位 3 — 实测 4.09 头身（精准四头身，战斗+种田黄金档）](C:/Users/example/images/tier3_4head.png)',
  '<!-- slide -->',
  '![档位 4 — 实测 4.77 头身（舒展动作+种田进阶档）](C:/Users/example/images/tier4_true5head.png)',
  '<!-- slide -->',
  '![档位 5 — 实测 6.19 头身（利落青年武侠 ACT 档）](C:/Users/example/images/tier4_5head.png)',
  '<!-- slide -->',
  '![档位 6 — 实测 7.25 头身（写实成人国风连环画档）](C:/Users/example/images/tier5_7head.png)',
  '````',
].join('\n')

test('splitCarouselSlides splits on <!-- slide --> variants and drops empty slides', () => {
  const slides = splitCarouselSlides(
    '\r\n  slide 1  \r\n<!-- slide -->\r\n<!--SLIDE-->\r\n  slide 2\r\n  <!--  Slide  -->  \r\nslide 3\r\n<!-- slide -->\r\n',
  )
  assert.deepEqual(slides, ['slide 1', 'slide 2', 'slide 3'])
})

test('splitCarouselSlides ignores <!-- slide --> inside nested fenced code blocks', () => {
  const raw = [
    '```html',
    '<!-- slide -->',
    '<p>inside code block</p>',
    '```',
    '<!-- slide -->',
    'second slide',
  ].join('\n')

  const slides = splitCarouselSlides(raw)
  assert.equal(slides.length, 2)
  assert.match(slides[0], /<!-- slide -->/)
  assert.equal(slides[1], 'second slide')
})

test('splitCarouselSlides returns empty array for blank content', () => {
  assert.deepEqual(splitCarouselSlides('   \n<!-- slide -->\n  '), [])
})

test('renders 4-backtick image carousel with 6 slides, captions, and navigation controls', () => {
  const md = createMarkdownItInstance()
  const html = md.render(SAMPLE_IMAGE_CAROUSEL, { source: SAMPLE_IMAGE_CAROUSEL })

  assert.match(html, /class="md-carousel"/)
  assert.match(html, /data-carousel-id="carousel-0"/)
  assert.match(html, /data-carousel-count="6"/)
  assert.match(html, /data-carousel-action="prev" disabled/)
  assert.match(html, /data-carousel-action="next" aria-label="Next"/)

  const dots = html.match(/class="md-carousel-dot(?:\s+is-active)?"/g) || []
  assert.equal(dots.length, 6)

  const slides = html.match(/data-carousel-slide="\d+"/g) || []
  assert.equal(slides.length, 6)

  assert.match(html, /<figure class="md-carousel-figure">/)
  assert.match(html, /<figcaption class="md-carousel-caption">档位 1 — 实测 2\.63 头身（超萌 Q 版二头半）<\/figcaption>/)
  assert.match(html, /<figcaption class="md-carousel-caption">档位 6 — 实测 7\.25 头身（写实成人国风连环画档）<\/figcaption>/)
  assert.doesNotMatch(html, /\son(?:click|load)=/i)
})

test('renders Windows absolute image paths inside carousel slides via data-absolute-src', () => {
  const md = createMarkdownItInstance()
  const html = md.render(SAMPLE_IMAGE_CAROUSEL, { source: SAMPLE_IMAGE_CAROUSEL })
  const resolved = resolveMarkdownResourceUrls(html, 'http://tauri.localhost')

  assert.match(resolved, /data-absolute-src="C:\/Users\/example\/images\/tier1_2head\.png"/)
  assert.match(resolved, /data-absolute-src="C:\/Users\/example\/images\/tier5_7head\.png"/)
})

test('supports 3-backtick carousel, single-slide disabled next button, and nested code blocks', () => {
  const md = createMarkdownItInstance()

  const singleHtml = md.render('```carousel\n![](https://example.com/no-alt.png)\n```')
  assert.match(singleHtml, /data-carousel-count="1"/)
  assert.match(singleHtml, /data-carousel-action="prev" disabled/)
  assert.match(singleHtml, /data-carousel-action="next" disabled/)
  assert.doesNotMatch(singleHtml, /md-carousel-caption/)

  const mixedSource = [
    '````carousel',
    '![Preview](https://example.com/a.png)',
    '<!-- slide -->',
    '```python',
    'def example():',
    '    print("hello")',
    '```',
    '````',
  ].join('\n')
  const mixedHtml = md.render(mixedSource, { source: mixedSource })
  assert.match(mixedHtml, /md-carousel-figure/)
  assert.match(mixedHtml, /md-carousel-card/)
  assert.match(mixedHtml, /markdown-it-code-title/)
  assert.match(mixedHtml, /language-python/)
})

test('renders linked image slides, title-only captions, mixed slides, and empty carousel fallback', () => {
  const md = createMarkdownItInstance()

  const source = [
    '````carousel',
    '[![Linked caption](https://example.com/a.png)](https://example.com/detail)',
    '<!-- slide -->',
    '![](https://example.com/b.png "Title fallback")',
    '<!-- slide -->',
    '![Inline](https://example.com/c.png)',
    '',
    'Additional description text',
    '````',
  ].join('\n')
  const html = md.render(source, { source })

  assert.match(html, /<a href="https:\/\/example\.com\/detail"[^>]*><img src="https:\/\/example\.com\/a\.png"/)
  assert.match(html, /<figcaption class="md-carousel-caption">Linked caption<\/figcaption>/)
  assert.match(html, /<figcaption class="md-carousel-caption">Title fallback<\/figcaption>/)
  assert.match(html, /<div class="md-carousel-card"><p><img src="https:\/\/example\.com\/c\.png"/)

  const emptySource = '````carousel\n   \n````'
  const emptyHtml = md.render(emptySource, { source: emptySource })
  assert.doesNotMatch(emptyHtml, /class="md-carousel"/)
})

test('renders Mermaid diagrams inside carousel slides with accurate outer line maps (closed vs streaming)', () => {
  const md = createMarkdownItInstance()

  const closedSource = [
    'Intro paragraph',
    '',
    '````carousel',
    '![Overview](https://example.com/overview.png)',
    '<!-- slide -->',
    '',
    '```mermaid',
    'graph TD',
    '  A --> B',
    '```',
    '````',
  ].join('\n')

  const closedHtml = md.render(closedSource, { source: closedSource })
  assert.match(closedHtml, /class="mermaid-diagram-wrapper"/)
  assert.match(closedHtml, /class="mermaid-diagram"/)

  // Unclosed streaming Mermaid block inside unclosed carousel should stay as raw code fence
  const streamingSource = [
    '````carousel',
    '```mermaid',
    'graph TD',
    '  A --> B',
  ].join('\n')

  const streamingHtml = md.render(streamingSource, { source: streamingSource })
  assert.match(streamingHtml, /class="md-carousel"/)
  assert.doesNotMatch(streamingHtml, /class="mermaid-diagram-wrapper"/)
  assert.match(streamingHtml, /language-mermaid/)
})

test('isolates reference links per slide while keeping outer document references', () => {
  const md = createMarkdownItInstance()

  const source = [
    '[outer]: https://example.com/outer',
    '',
    '````carousel',
    '[ref][outer] and [local][x]',
    '',
    '[x]: https://example.com/slide1',
    '<!-- slide -->',
    '[leaked][x]',
    '````',
  ].join('\n')

  const html = md.render(source, { source })
  assert.match(html, /href="https:\/\/example\.com\/outer"/)
  assert.match(html, /href="https:\/\/example\.com\/slide1"/)
  assert.match(html, /\[leaked\]\[x\]/)
})

test('guards against nested carousel recursion and escapes XSS in captions and body', () => {
  const md = createMarkdownItInstance()

  const nested = [
    '`````carousel',
    '````carousel',
    'inner',
    '````',
    '`````',
  ].join('\n')
  const nestedHtml = md.render(nested, { source: nested })
  assert.equal((nestedHtml.match(/class="md-carousel"/g) || []).length, 1)

  const xss = [
    '````carousel',
    '![<img src=x onerror=alert(1)>](https://example.com/a.png)',
    '<!-- slide -->',
    '<script>alert(2)</script>',
    '````',
  ].join('\n')
  const xssHtml = md.render(xss, { source: xss })
  assert.doesNotMatch(xssHtml, /<script>/)
  assert.doesNotMatch(xssHtml, /<img\s+src=x/)
  assert.match(xssHtml, /&lt;img src=x onerror=alert\(1\)&gt;/)
})

test('assigns distinct sequential IDs to multiple carousels in one message', () => {
  const md = createMarkdownItInstance()
  const source = [
    '````carousel',
    'Slide A1',
    '<!-- slide -->',
    'Slide A2',
    '````',
    '',
    '````carousel',
    'Slide B1',
    '<!-- slide -->',
    'Slide B2',
    '````',
  ].join('\n')

  const html = md.render(source, { source })
  assert.match(html, /data-carousel-id="carousel-0"/)
  assert.match(html, /data-carousel-id="carousel-1"/)
})

test('session-image-gallery extracts image sources from inside carousel blocks', () => {
  const markdown = [
    '````carousel',
    '![one](/assets/images/s1.png)',
    '<!-- slide -->',
    '![two](https://cdn.example.com/s2.png)',
    '````',
  ].join('\n')

  const images = collectSessionImageSources(
    [{ id: 'm1', role: 'assistant', blocks: [{ type: 'text', text: markdown }] } as any],
    'http://tauri.localhost',
  )
  assert.deepEqual(images, [
    'http://tauri.localhost/assets/images/s1.png',
    'https://cdn.example.com/s2.png',
  ])
})

test('clampCarouselIndex clamps out-of-range and NaN values', () => {
  assert.equal(clampCarouselIndex(-2, 4), 0)
  assert.equal(clampCarouselIndex(10, 4), 3)
  assert.equal(clampCarouselIndex(Number.NaN, 4), 0)
  assert.equal(clampCarouselIndex(2, 0), 0)
  assert.equal(clampCarouselIndex(2.9, 4), 2)
})

/** Lightweight fake DOM to exercise carousel-controller without jsdom. */
class FakeClassList {
  private set = new Set<string>()
  constructor(initial: string[] = []) {
    initial.forEach(c => this.set.add(c))
  }
  add(c: string) { this.set.add(c) }
  remove(c: string) { this.set.delete(c) }
  contains(c: string) { return this.set.has(c) }
  toggle(c: string, force?: boolean) {
    const next = force ?? !this.set.has(c)
    if (next) this.set.add(c)
    else this.set.delete(c)
    return next
  }
}

class FakeElement {
  tagName: string
  classList: FakeClassList
  attrs = new Map<string, string>()
  children: FakeElement[] = []
  parentElement: FakeElement | null = null
  disabled = false
  textContent = ''
  paused = true
  pauseCount = 0
  focusCount = 0
  isContentEditable = false

  constructor(tagName: string, classes: string[] = [], attrs: Record<string, string> = {}) {
    this.tagName = tagName.toUpperCase()
    this.classList = new FakeClassList(classes)
    for (const [k, v] of Object.entries(attrs)) this.attrs.set(k, v)
  }

  append(...nodes: FakeElement[]) {
    for (const node of nodes) {
      node.parentElement = this
      this.children.push(node)
    }
  }

  getAttribute(name: string) { return this.attrs.get(name) ?? null }
  setAttribute(name: string, value: string) { this.attrs.set(name, value) }
  pause() { this.paused = true; this.pauseCount++ }
  focus() { this.focusCount++ }

  matches(selector: string): boolean {
    if (selector === '.md-carousel') return this.classList.contains('md-carousel')
    if (selector === '.md-carousel[data-carousel-id]') {
      return this.classList.contains('md-carousel') && this.attrs.has('data-carousel-id')
    }
    if (selector === '.md-carousel-slide') return this.classList.contains('md-carousel-slide')
    if (selector === '.md-carousel-dot') return this.classList.contains('md-carousel-dot')
    if (selector === '[data-carousel-action]') return this.attrs.has('data-carousel-action')
    if (selector === '[data-carousel-action="prev"]') return this.attrs.get('data-carousel-action') === 'prev'
    if (selector === '[data-carousel-action="next"]') return this.attrs.get('data-carousel-action') === 'next'
    if (selector === 'audio, video') return this.tagName === 'AUDIO' || this.tagName === 'VIDEO'
    if (selector === '.code-preview-frame') return this.classList.contains('code-preview-frame')
    return false
  }

  closest(selector: string): FakeElement | null {
    let cur: FakeElement | null = this
    while (cur) {
      if (cur.matches(selector)) return cur
      cur = cur.parentElement
    }
    return null
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = []
    const walk = (node: FakeElement) => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child)
        walk(child)
      }
    }
    walk(this)
    return out
  }
}

function createFakeCarousel(slideCount: number, id = 'carousel-0') {
  const root = new FakeElement('div')
  const carousel = new FakeElement('div', ['md-carousel'], {
    'data-carousel-id': id,
    'data-carousel-active': '0',
    'data-carousel-count': String(slideCount),
  })
  const prevBtn = new FakeElement('button', ['md-carousel-nav', 'md-carousel-prev'], {
    'data-carousel-action': 'prev',
  })
  prevBtn.disabled = true
  const nextBtn = new FakeElement('button', ['md-carousel-nav', 'md-carousel-next'], {
    'data-carousel-action': 'next',
  })
  nextBtn.disabled = slideCount <= 1

  const dots: FakeElement[] = []
  const slides: FakeElement[] = []
  for (let i = 0; i < slideCount; i++) {
    const dot = new FakeElement('button', i === 0 ? ['md-carousel-dot', 'is-active'] : ['md-carousel-dot'], {
      'data-carousel-action': 'goto',
      'data-carousel-index': String(i),
      'aria-selected': i === 0 ? 'true' : 'false',
    })
    dots.push(dot)

    const slide = new FakeElement('div', i === 0 ? ['md-carousel-slide', 'is-active'] : ['md-carousel-slide'], {
      'data-carousel-slide': String(i),
      'aria-hidden': i === 0 ? 'false' : 'true',
    })
    slides.push(slide)
  }

  carousel.append(prevBtn, nextBtn, ...dots, ...slides)
  root.append(carousel)
  return { root, carousel, prevBtn, nextBtn, dots, slides }
}

test('carousel controller handles clicks, keyboard arrows, media pause, animation flag, and multi-carousel restore', () => {
  const c0 = createFakeCarousel(3, 'carousel-0')
  const c1 = createFakeCarousel(3, 'carousel-1')
  const container = new FakeElement('div')
  container.append(c0.carousel, c1.carousel)

  const audio = new FakeElement('audio')
  audio.paused = false
  c0.slides[0].append(audio)

  // Disabled prev button click is ignored
  assert.equal(handleCarouselClick(c0.prevBtn as unknown as Element), false)

  // Click Next -> index 1 with is-entering animation, pauses playing audio in slide 0
  assert.equal(handleCarouselClick(c0.nextBtn as unknown as Element), true)
  assert.equal(c0.carousel.getAttribute('data-carousel-active'), '1')
  assert.equal(c0.slides[0].classList.contains('is-active'), false)
  assert.equal(c0.slides[1].classList.contains('is-active'), true)
  assert.equal(c0.slides[1].classList.contains('is-entering'), true)
  assert.equal(c0.dots[1].classList.contains('is-active'), true)
  assert.equal(c0.prevBtn.disabled, false)
  assert.equal(c0.nextBtn.disabled, false)
  assert.equal(audio.pauseCount, 1)

  // Click dot 2 on second carousel -> index 2, disables Next
  assert.equal(handleCarouselClick(c1.dots[2] as unknown as Element), true)
  assert.equal(c1.carousel.getAttribute('data-carousel-active'), '2')
  assert.equal(c1.nextBtn.disabled, true)

  // Keyboard ArrowLeft on c1 -> index 1
  assert.equal(handleCarouselKeydown(c1.carousel as unknown as Element, 'ArrowLeft'), true)
  assert.equal(c1.carousel.getAttribute('data-carousel-active'), '1')

  // Capture both carousels' states before re-render and restore WITHOUT flicker animation
  const saved = captureCarouselState(container as unknown as ParentNode)
  const freshContainer = new FakeElement('div')
  const f0 = createFakeCarousel(3, 'carousel-0')
  const f1 = createFakeCarousel(3, 'carousel-1')
  freshContainer.append(f0.carousel, f1.carousel)

  enhanceRenderedCarousels(freshContainer as unknown as ParentNode, saved, {
    previous: '上一页',
    next: '下一页',
    slideLabel: n => `第 ${n} 项`,
  })
  assert.equal(f0.carousel.getAttribute('data-carousel-active'), '1')
  assert.equal(f0.slides[1].classList.contains('is-active'), true)
  assert.equal(f0.slides[1].classList.contains('is-entering'), false)
  assert.equal(f1.carousel.getAttribute('data-carousel-active'), '1')
  assert.equal(f0.prevBtn.textContent, '上一页')
  assert.equal(f0.nextBtn.textContent, '下一页')
  assert.equal(f0.dots[0].getAttribute('aria-label'), '第 1 项')

  // setCarouselIndex clamps cleanly
  assert.equal(setCarouselIndex(f0.carousel as unknown as HTMLElement, 99), 2)
})

test('handleCarouselKeydown ignores modifier shortcuts and form/media elements', () => {
  const { carousel, slides } = createFakeCarousel(3)
  const input = new FakeElement('input')
  const textarea = new FakeElement('textarea')
  const audio = new FakeElement('audio')
  const video = new FakeElement('video')
  const editable = new FakeElement('div')
  editable.isContentEditable = true
  slides[0].append(input, textarea, audio, video, editable)

  for (const el of [input, textarea, audio, video, editable]) {
    assert.equal(handleCarouselKeydown(el as unknown as Element, 'ArrowRight'), false)
  }

  // Browser navigation shortcuts (Alt+ArrowLeft, Meta+ArrowLeft, Ctrl+ArrowRight, Shift+ArrowRight)
  assert.equal(handleCarouselKeydown(carousel as unknown as Element, 'ArrowRight', { altKey: true }), false)
  assert.equal(handleCarouselKeydown(carousel as unknown as Element, 'ArrowRight', { metaKey: true }), false)
  assert.equal(handleCarouselKeydown(carousel as unknown as Element, 'ArrowRight', { ctrlKey: true }), false)
  assert.equal(handleCarouselKeydown(carousel as unknown as Element, 'ArrowRight', { shiftKey: true }), false)
  assert.equal(carousel.getAttribute('data-carousel-active'), '0')
})

test('i18n and MarkdownRenderer wiring are complete for carousel controls', () => {
  assert.equal(enLocale.chat.carouselPrevious, 'Previous')
  assert.equal(enLocale.chat.carouselNext, 'Next')
  assert.equal(enLocale.chat.carouselSlide, 'Slide {n}')
  assert.equal(zhLocale.chat.carouselPrevious, '上一页')
  assert.equal(zhLocale.chat.carouselNext, '下一页')
  assert.equal(zhLocale.chat.carouselSlide, '第 {n} 项')

  const rendererSource = readFileSync(
    path.join(repoRoot, 'src/components/chat/MarkdownRenderer.vue'),
    'utf8',
  )
  assert.match(rendererSource, /handleCarouselClick/)
  assert.match(rendererSource, /handleCarouselKeydown/)
  assert.match(rendererSource, /enhanceRenderedCarousels/)
  assert.match(rendererSource, /\.md-carousel-dot\.is-active/)
  assert.match(rendererSource, /\.md-carousel-slide\.is-active\.is-entering/)
})

test('hljs uses highlight.js/lib/common without dead codebase-retrieval/stylus and disables auto-detection', async () => {
  const { default: hljs } = await import('../src/utils/markdown/hljs.ts')
  const hljsSource = readFileSync(path.join(repoRoot, 'src/utils/markdown/hljs.ts'), 'utf8')
  assert.ok(hljs.getLanguage('typescript'))
  assert.ok(hljs.getLanguage('python'))
  assert.ok(hljs.getLanguage('vue'))
  assert.equal(hljs.getLanguage('codebase-retrieval'), undefined)
  assert.equal(hljs.getLanguage('stylus'), undefined)
  assert.equal(hljs.getLanguage('1c'), undefined)
  assert.doesNotMatch(hljsSource, /stylus/)

  // Vue SFC highlighting works without throwing on unregistered subLanguage
  const vueHtml = hljs.highlight(
    '<template><div class="a">hi</div></template>\n<script lang="ts">const n: number = 1</script>\n<style lang="scss">.a { color: red; }</style>',
    { language: 'vue' },
  ).value
  assert.match(vueHtml, /hljs-keyword/)

  const md = createMarkdownItInstance()
  // Unlabelled fenced block must not run highlightAuto across all languages
  const plainHtml = md.render('```\nconst answer = 42\n```')
  assert.doesNotMatch(plainHtml, /hljs-keyword/)
  assert.match(plainHtml, /const answer = 42/)

  // Explicitly labelled fenced block still highlights normally
  const tsHtml = md.render('```ts\nconst answer: number = 42\n```')
  assert.match(tsHtml, /hljs-keyword/)
})
