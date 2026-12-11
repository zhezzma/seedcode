export interface CarouselLabels {
  previous: string
  next: string
  slideLabel: (oneBasedIndex: number) => string
}

export interface SetCarouselIndexOptions {
  animate?: boolean
}

export interface KeyModifiers {
  altKey?: boolean
  ctrlKey?: boolean
  metaKey?: boolean
  shiftKey?: boolean
}

const EXCLUDED_KEY_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT', 'AUDIO', 'VIDEO'])

export function clampCarouselIndex(index: number, count: number): number {
  if (count <= 0 || !Number.isFinite(index)) return 0
  return Math.max(0, Math.min(Math.trunc(index), count - 1))
}

function getOwnElements<T extends Element>(carouselEl: HTMLElement, selector: string): T[] {
  return Array.from(carouselEl.querySelectorAll<T>(selector)).filter(
    el => el.closest('.md-carousel') === carouselEl,
  )
}

export function getCarouselIndex(carouselEl: HTMLElement): number {
  const raw = Number(carouselEl.getAttribute('data-carousel-active'))
  return Number.isFinite(raw) ? Math.trunc(raw) : 0
}

export function setCarouselIndex(
  carouselEl: HTMLElement,
  targetIndex: number,
  options: SetCarouselIndexOptions = {},
): number {
  const slides = getOwnElements<HTMLElement>(carouselEl, '.md-carousel-slide')
  if (slides.length === 0) return 0

  const prevIndex = getCarouselIndex(carouselEl)
  const nextIndex = clampCarouselIndex(targetIndex, slides.length)
  const shouldAnimate = Boolean(options.animate) && nextIndex !== prevIndex
  carouselEl.setAttribute('data-carousel-active', String(nextIndex))

  slides.forEach((slide, idx) => {
    const isActive = idx === nextIndex
    slide.classList.toggle('is-active', isActive)
    slide.classList.toggle('is-entering', isActive && shouldAnimate)
    slide.setAttribute('aria-hidden', isActive ? 'false' : 'true')

    if (!isActive) {
      slide.querySelectorAll<HTMLMediaElement>('audio, video').forEach(media => {
        if (!media.paused) media.pause()
      })
    } else if (typeof window !== 'undefined') {
      const resizePreview = (window as unknown as { resizeCodePreview?: (el: HTMLIFrameElement) => void }).resizeCodePreview
      if (typeof resizePreview === 'function') {
        slide.querySelectorAll<HTMLIFrameElement>('.code-preview-frame').forEach(frame => {
          resizePreview(frame)
        })
      }
    }
  })

  const dots = getOwnElements<HTMLButtonElement>(carouselEl, '.md-carousel-dot')
  dots.forEach((dot, idx) => {
    const isActive = idx === nextIndex
    dot.classList.toggle('is-active', isActive)
    dot.setAttribute('aria-selected', isActive ? 'true' : 'false')
  })

  const activeEl = typeof document !== 'undefined' ? document.activeElement : null
  const prevBtn = getOwnElements<HTMLButtonElement>(carouselEl, '[data-carousel-action="prev"]')[0]
  if (prevBtn) {
    const willDisable = nextIndex <= 0
    prevBtn.disabled = willDisable
    if (willDisable && activeEl === prevBtn && typeof carouselEl.focus === 'function') {
      carouselEl.focus({ preventScroll: true })
    }
  }

  const nextBtn = getOwnElements<HTMLButtonElement>(carouselEl, '[data-carousel-action="next"]')[0]
  if (nextBtn) {
    const willDisable = nextIndex >= slides.length - 1
    nextBtn.disabled = willDisable
    if (willDisable && activeEl === nextBtn && typeof carouselEl.focus === 'function') {
      carouselEl.focus({ preventScroll: true })
    }
  }

  return nextIndex
}

export function captureCarouselState(container: ParentNode | null): Map<string, number> {
  const state = new Map<string, number>()
  if (!container) return state

  container.querySelectorAll<HTMLElement>('.md-carousel[data-carousel-id]').forEach(carousel => {
    const id = carousel.getAttribute('data-carousel-id')
    if (!id) return
    state.set(id, getCarouselIndex(carousel))
  })
  return state
}

export function applyCarouselLabels(container: ParentNode | null, labels: CarouselLabels): void {
  if (!container) return

  container.querySelectorAll<HTMLElement>('.md-carousel').forEach(carousel => {
    const prevBtn = getOwnElements<HTMLButtonElement>(carousel, '[data-carousel-action="prev"]')[0]
    if (prevBtn) {
      prevBtn.textContent = labels.previous
      prevBtn.setAttribute('aria-label', labels.previous)
    }

    const nextBtn = getOwnElements<HTMLButtonElement>(carousel, '[data-carousel-action="next"]')[0]
    if (nextBtn) {
      nextBtn.textContent = labels.next
      nextBtn.setAttribute('aria-label', labels.next)
    }

    const dots = getOwnElements<HTMLButtonElement>(carousel, '.md-carousel-dot')
    dots.forEach((dot, idx) => {
      dot.setAttribute('aria-label', labels.slideLabel(idx + 1))
    })
  })
}

export function enhanceRenderedCarousels(
  container: ParentNode | null,
  savedState: Map<string, number>,
  labels?: CarouselLabels,
): void {
  if (!container) return

  if (labels) {
    applyCarouselLabels(container, labels)
  }

  container.querySelectorAll<HTMLElement>('.md-carousel').forEach(carousel => {
    const id = carousel.getAttribute('data-carousel-id')
    const savedIndex = id && savedState.has(id) ? savedState.get(id)! : getCarouselIndex(carousel)
    setCarouselIndex(carousel, savedIndex, { animate: false })
  })
}

export function handleCarouselClick(target: Element): boolean {
  const actionButton = target.closest('[data-carousel-action]')
  if (!actionButton) return false
  if ((actionButton as HTMLButtonElement).disabled) return false

  const carousel = actionButton.closest<HTMLElement>('.md-carousel')
  if (!carousel) return false

  const action = actionButton.getAttribute('data-carousel-action')
  const current = getCarouselIndex(carousel)

  if (action === 'prev') {
    setCarouselIndex(carousel, current - 1, { animate: true })
    return true
  }
  if (action === 'next') {
    setCarouselIndex(carousel, current + 1, { animate: true })
    return true
  }
  if (action === 'goto') {
    const index = Number(actionButton.getAttribute('data-carousel-index'))
    if (Number.isFinite(index)) {
      setCarouselIndex(carousel, index, { animate: true })
    }
    return true
  }
  return false
}

export function handleCarouselKeydown(
  target: Element,
  key: string,
  modifiers: KeyModifiers = {},
): boolean {
  if (key !== 'ArrowLeft' && key !== 'ArrowRight') return false
  if (modifiers.altKey || modifiers.ctrlKey || modifiers.metaKey || modifiers.shiftKey) return false

  const tagName = target.tagName?.toUpperCase()
  if (
    EXCLUDED_KEY_TAGS.has(tagName) ||
    Boolean((target as { isContentEditable?: boolean }).isContentEditable)
  ) {
    return false
  }

  const carousel = target.closest<HTMLElement>('.md-carousel')
  if (!carousel) return false

  const current = getCarouselIndex(carousel)
  setCarouselIndex(carousel, current + (key === 'ArrowLeft' ? -1 : 1), { animate: true })
  return true
}
