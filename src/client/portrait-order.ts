const storageKey = 'wolfpack-v2-portrait-order'
const defaultOrder = ['squad', 'instruments', 'map', 'sightings']

// Only accept a permutation of the four known panels.
function loadOrder(): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? 'null')

    if (Array.isArray(saved) && saved.length === defaultOrder.length && defaultOrder.every(id => saved.includes(id))) {
      return saved
    }
  } catch { /* Preferences are optional. */ }

  return [...defaultOrder]
}

// Reorder existing elements so keyboard navigation follows the panels without recreating live content.
export function setupPortraitOrder(page: HTMLElement) {
  const portrait = matchMedia('(min-width: 701px) and (max-aspect-ratio: 4/5)')
  const panels = [...page.querySelectorAll<HTMLElement>(':scope > [data-panel]')]
  const template = document.querySelector<HTMLTemplateElement>('#panel-controls')!
  const status = document.querySelector<HTMLElement>('#order-status')!
  const order = loadOrder()
  let cancelDrag: (() => void) | undefined

  // Resolve a validated ID to its original section.
  function section(id: string) {
    return panels.find(panel => panel.dataset.panel === id)!
  }

  // CSS switches layouts before the media query event updates the reading order.
  // Keep the portrait grid ready so that the first frame already uses the right positions.
  function syncGrid() {
    page.style.setProperty('--portrait-order', order.map(id => `"${id}"`).join(' '))
  }

  // Restore the original DOM order when the side rail returns.
  function layout() {
    cancelDrag?.()
    const focused = document.activeElement

    for (const grip of page.querySelectorAll('.panel-grip')) grip.setAttribute('aria-expanded', 'false')
    page.append(...(portrait.matches ? order.map(section) : panels))
    if (focused instanceof HTMLElement && page.contains(focused)) focused.focus({ preventScroll: true })
  }

  for (const panel of panels) {
    const id = panel.dataset.panel!
    const name = panel.querySelector('h2')!.textContent
    const controls = template.content.firstElementChild!.cloneNode(true) as HTMLElement
    const grip = controls.querySelector('button')!
    const steps = controls.querySelectorAll<HTMLButtonElement>('[data-step]')
    let suppressClick = false

    // Position the panel once per completed move. Failure to save must not undo the visual change.
    function move(to: number) {
      const from = order.indexOf(id)

      grip.setAttribute('aria-expanded', 'false')
      if (to >= 0 && to < order.length && to !== from) {
        order.splice(from, 1)
        order.splice(to, 0, id)
        syncGrid()
        page.insertBefore(panel, order[to + 1] ? section(order[to + 1]) : null)
        status.textContent = `${name} moved to position ${to + 1} of ${order.length}.`

        try { localStorage.setItem(storageKey, JSON.stringify(order)) } catch { /* Use this session's order. */ }
      }
      grip.focus({ preventScroll: true })
      grip.scrollIntoView({ block: 'nearest', behavior: 'instant' })
    }

    grip.setAttribute('aria-label', `Move ${name}`)
    const header = panel.querySelector('.section-head') ?? panel

    header.prepend(controls)
    grip.addEventListener('click', event => {
      if (suppressClick && event.detail) return

      for (const step of steps) step.disabled = !order[order.indexOf(id) + Number(step.dataset.step)]
      grip.setAttribute('aria-expanded', String(grip.getAttribute('aria-expanded') === 'false'))
    })
    controls.addEventListener('focusout', event => {
      if (!controls.contains(event.relatedTarget as Node)) grip.setAttribute('aria-expanded', 'false')
    })
    controls.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        grip.setAttribute('aria-expanded', 'false')
        grip.focus()
      }
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        event.preventDefault()
        cancelDrag?.()
        move(order.indexOf(id) + (event.key === 'ArrowUp' ? -1 : 1))
      }
    })

    for (const step of steps) step.addEventListener('click', () => move(order.indexOf(id) + Number(step.dataset.step)))

    grip.addEventListener('pointerdown', start => {
      if (!start.isPrimary || start.button !== 0 || cancelDrag) return
      suppressClick = false
      const from = order.indexOf(id)
      let y = start.clientY
      let target = from
      let frame = 0

      // An insertion line marks the gap reached after crossing a neighbouring panel's centre.
      function preview() {
        const others = order.filter(other => other !== id)

        section(order[target]).classList.remove('drop-before', 'drop-after')
        target = others.filter(other => {
          const bounds = section(other).getBoundingClientRect()

          return y >= bounds.top + bounds.height / 2
        }).length
        if (target !== from) section(order[target]).classList.add(target < from ? 'drop-before' : 'drop-after')
      }

      // Keep scrolling when a stationary pointer rests against either viewport edge.
      function scroll() {
        const delta = y < 110 ? -12 : y > innerHeight - 48 ? 12 : 0

        if (delta) {
          window.scrollBy({ top: delta, behavior: 'instant' })
          preview()
        }
        frame = requestAnimationFrame(scroll)
      }

      const listeners = new AbortController()
      const options = { signal: listeners.signal }

      // Clear both the drag feedback and transient listeners, including on capture loss or rotation.
      function finish(commit = false) {
        listeners.abort()
        cancelAnimationFrame(frame)
        cancelDrag = undefined
        panel.classList.remove('moving')
        section(order[target]).classList.remove('drop-before', 'drop-after')
        if (grip.hasPointerCapture(start.pointerId)) grip.releasePointerCapture(start.pointerId)
        if (commit && suppressClick) move(target)
        if (!commit) suppressClick = true
      }

      // Keep cancellation events from being treated as a truthy commit flag.
      cancelDrag = () => finish()
      grip.setPointerCapture(start.pointerId)
      grip.addEventListener('pointermove', event => {
        if (event.pointerId !== start.pointerId) return
        y = event.clientY
        if (!frame) {
          if (Math.abs(y - start.clientY) < 6) return
          suppressClick = true
          grip.setAttribute('aria-expanded', 'false')
          panel.classList.add('moving')
          frame = requestAnimationFrame(scroll)
        }
        preview()
      }, options)
      grip.addEventListener('pointerup', event => {
        if (event.pointerId === start.pointerId) finish(true)
      }, options)
      grip.addEventListener('pointercancel', cancelDrag, options)
      grip.addEventListener('lostpointercapture', cancelDrag, options)
      window.addEventListener('blur', cancelDrag, options)
      document.addEventListener('keydown', event => {
        if (event.key === 'Escape') finish()
      }, options)
    })
  }

  syncGrid()
  portrait.addEventListener('change', layout)
  if (portrait.matches) layout()
}
