import { extension, mime } from './formats.js'
import { renderMarkdown } from './markdown.js'
export { renderMarkdown }
export { acceptMedia, mediaFiles } from './formats.js'

function node(tag, cls, text) {
  const el = document.createElement(tag)
  if (cls) el.className = cls
  if (text !== undefined) el.textContent = text
  return el
}

function release(el) {
  if (!el) return
  if (el instanceof HTMLMediaElement) el.pause()
  el.removeAttribute('src')
  if (el instanceof HTMLMediaElement) el.load()
  el.remove()
}

function mediaElement(kind, title, controls) {
  if (kind === 'image') {
    const image = node('img')
    image.alt = title
    image.decoding = 'async'
    return image
  }
  const media = node(kind)
  media.playsInline = true
  media.controls = controls
  media.defaultMuted = media.muted = true
  media.preload = 'metadata'
  media.setAttribute('aria-label', title)
  return media
}

let closeCurrent
function enlarge(kind, src, title) {
  closeCurrent?.()
  const dialog = node('dialog', 'pk-view')
  dialog.setAttribute('aria-label', '预览 · ' + title)
  const box = node('div', 'pk-box')
  const bar = node('div', 'pk-bar')
  const close = node('button', 'pk-close', '关闭 ×')
  close.type = 'button'
  close.autofocus = true
  bar.append(node('b', '', title), close)
  const media = mediaElement(kind, title, true)
  const stage = node('div', 'pk-stage')
  const error = node('div', 'pk-error', '暂时无法预览。文件可能已移除，或当前浏览器不支持此格式。')
  error.hidden = true
  media.onerror = () => {
    media.hidden = true
    error.hidden = false
  }
  stage.append(media, error)
  box.append(bar, stage)
  dialog.append(box)
  document.body.append(dialog)
  function dispose() {
    if (!dialog.isConnected) return
    if (closeCurrent === dispose) closeCurrent = null
    media.onerror = null
    release(media)
    dialog.close()
    dialog.remove()
  }
  closeCurrent = dispose
  close.onclick = dispose
  dialog.onclose = dispose
  dialog.oncancel = e => { e.preventDefault(); dispose() }
  dialog.onclick = e => { if (e.target === dialog) dispose() }
  // Keep Playdesk shortcuts (including Cmd+Enter) out of this nested modal.
  dialog.onkeydown = e => e.stopPropagation()
  dialog.showModal()
  media.src = src
  return dispose
}

const labels = { video: '视频', image: '图片', audio: '音频' }

function gallery(host, items) {
  const grid = node('div', 'pk-grid')
  const cleanups = []
  const observer = typeof IntersectionObserver === 'function' && new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (entry.isIntersecting && entry.target.isConnected) {
        observer.unobserve(entry.target)
        entry.target.loadPreview?.()
      }
    }
  }, { rootMargin: '100px' })
  items.forEach(({ kind, ext, url, file }, i) => {
    let objectURL, thumb, dismiss
    const source = () => url || (objectURL ??= URL.createObjectURL(file.slice(0, file.size, mime(ext))))
    const title = file?.name || labels[kind] + ' ' + (i + 1) + ' · ' + ext.toUpperCase()
    const button = node('button', 'pk-card')
    button.type = 'button'
    button.title = title
    button.setAttribute('aria-label', '预览' + labels[kind] + ' · ' + title)
    const tile = node('span', 'pk-tile')
    const symbol = node('span', 'pk-symbol', kind === 'audio' ? '♫' : kind === 'video' ? '▶' : '＋')
    symbol.setAttribute('aria-hidden', 'true')
    tile.append(symbol)
    button.append(tile, node('span', 'pk-name', title))
    button.onclick = event => {
      event.stopPropagation()
      dismiss = enlarge(kind, source(), title)
    }
    grid.append(button)
    if (kind !== 'audio') {
      button.loadPreview = () => {
        thumb = mediaElement(kind, '', false)
        thumb.tabIndex = -1
        thumb.setAttribute('aria-hidden', 'true')
        thumb.onerror = () => thumb.hidden = true
        tile.prepend(thumb)
        thumb.src = source() + (kind === 'video' ? '#t=0.001' : '')
      }
      if (observer) observer.observe(button)
      else button.loadPreview()
    }
    cleanups.push(() => {
      dismiss?.()
      button.onclick = button.loadPreview = null
      if (thumb) thumb.onerror = null
      release(thumb)
      if (objectURL) URL.revokeObjectURL(objectURL)
    })
  })
  if (items.length) host.append(grid)
  return () => {
    observer?.disconnect()
    cleanups.splice(0).forEach(f => f())
    grid.remove()
  }
}

export function mountFiles(container, files) {
  const items = Array.from(files).flatMap(file => {
    const ext = extension(file?.name)
    return ext && file.size ? [{ ext, file, kind: mime(ext).split('/')[0] }] : []
  })
  return gallery(container, items)
}

function remote(game, show, failed, desk) {
  const controller = new AbortController()
  const { signal } = controller
  let cleanup
  async function load() {
    if (!/^\d{4,12}$/.test(game.id) || !Number.isSafeInteger(game.version) || game.version < 0) throw Error()
    const base = (desk ? '/api/materials/' : '/materials/') + game.id + '/' + game.version + '/'
    const response = await fetch(base + 'manifest', { signal, mode: 'same-origin', redirect: 'error' })
    if (!response.ok) throw Error()
    const { items } = await response.json()
    if (signal.aborted) return
    const safe = items.filter(({ slot, ext, kind, rev }) =>
      /^[a-f0-9]{16}$/.test(rev) && /^(main|m\d+-[1-9]\d*)$/.test(slot) && mime(ext)?.split('/')[0] === kind && !!mime(ext))
    cleanup = show(safe.map(item => ({ ...item, url: base + item.slot + '/r' + item.rev })))
  }
  load().catch(() => { if (!signal.aborted) failed() })
  return () => {
    controller.abort()
    cleanup?.()
  }
}

export function mountMaterials(container, game, { mainOnly = false, message } = {}) {
  const host = node('div', 'pk-materials')
  container.append(host)
  const failed = () => host.replaceChildren(node('small', 'pk-note', '素材暂不可用'))
  const dispose = remote(game, items => {
    const selected = mainOnly ? items.filter(item => item.slot === 'main') :
      Number.isSafeInteger(message) ? items.filter(item => item.slot !== 'main' && item.message === message) : items
    if (!selected.length && (game.asset || game.filename)) failed()
    return gallery(host, selected)
  }, failed, mainOnly || Number.isSafeInteger(message))
  return () => { dispose(); host.remove() }
}

// Retain the gallery and open player while streaming replies update the same thread.
const feeds = new WeakMap()
export function mountMessages(container, game, messages = game.messages, labelFor = m => m.role) {
  const key = JSON.stringify([game.id, game.version, game.asset, game.filename,
    messages.flatMap((m, i) => m.file ? [[i, m.file]] : [])])
  let state = feeds.get(container)
  if (state?.key !== key) {
    state?.dispose()
    container.replaceChildren()
    const extra = node('div', 'pk-materials')
    const rows = []
    container.append(extra)
    const clear = remote(game, items => {
      const follow = container.scrollHeight - container.scrollTop - container.clientHeight < 60
      const groups = new Map()
      for (const item of items) {
        const host = rows[item.message]?.files || extra
        if (!groups.has(host)) groups.set(host, [])
        groups.get(host).push(item)
      }
      const cleanups = Array.from(groups, ([host, list]) => gallery(host, list))
      if (follow) container.scrollTop = container.scrollHeight
      return () => cleanups.forEach(f => f())
    }, () => {}, true)
    state = { key, rows, dispose() {
      if (feeds.get(container) !== state) return
      feeds.delete(container)
      clear()
      container.replaceChildren()
    } }
    feeds.set(container, state)
  }
  const { rows } = state
  while (rows.length > messages.length) rows.pop().el.remove()
  messages.forEach((m, i) => {
    if (!rows[i]) {
      const el = node('div')
      const meta = node('div', 'meta')
      const body = node('div', 'pk-body')
      const files = node('div', 'pk-materials')
      el.append(meta, body, files)
      container.append(el)
      rows.push({ el, meta, body, files })
    }
    const row = rows[i]
    const role = ['assistant','user','system'].includes(m.role) ? m.role : 'system'
    row.el.className = 'message ' + role
    row.meta.textContent = labelFor(m)
    if (row.text !== m.text) {
      row.text = m.text
      renderMarkdown(row.body, m.text)
    }
    if (m.file && !row.files.firstChild) {
      const names = String(m.file).split('\n').map(name => name.split(/[\\/]/).pop())
      row.files.append(node('small', 'pk-note', names.join(' · ')))
    }
  })
  return state.dispose
}
