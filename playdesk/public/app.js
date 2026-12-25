'use strict'
let media
async function enableMaterials() {
  try {
    if (state.reviewAPI && !state.materialAPI) {
      const { companionOrigin } = await import('/reviews.js')
      media = legacyMaterials(companionOrigin('media'))
      $('.section-head .hint').textContent='视频可提交，图片与音频仅本地预览'
      $('#files').title = $('#addmedia').title = '视频可提交，图片和音频仅在本地预览'
    } else {
      media = await import('/materials/index.js')
      $('#mediaStyle').disabled = false
    }
    $('#file').accept = $('#chatfile').accept = media.acceptMedia
    $('#addmedia').hidden = false
  } catch { toast('素材预览暂不可用') }
}
// The old desk allows same-host frames but cannot fetch modules or play blob: videos.
// Only transfer a selected File to a browser frame. The frame service has no upload route.
function legacyMaterials(origin) {
  const kit = legacyTextKit()
  const feeds = new WeakMap()
  function gallery(container, payload) {
    const host = document.createElement('div'), frame = document.createElement('iframe')
    host.className = 'materialHost'
    const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('')
    frame.title = '预览素材'
    frame.referrerPolicy = 'no-referrer'
    frame.sandbox = 'allow-scripts allow-same-origin'
    frame.src = origin+'/gallery#'+nonce
    let port
    const timer = setTimeout(()=>{
      if (!port) {
        frame.hidden = true
        host.append('素材预览暂不可用，请检查局域网 4319 端口。')
      }
    },7000)
    function ready(e) {
      if (e.origin!==origin || e.source!==frame.contentWindow || e.data?.preview!==nonce || !e.ports[0]) return
      clearTimeout(timer)
      window.removeEventListener('message',ready)
      frame.hidden = false
      if (host.lastChild!==frame) host.lastChild?.remove()
      port = e.ports[0]
      port.onmessage = ({data})=>{
        if (!frame.isConnected) return
        const follow = container.closest('#messages')
        const atBottom = follow && follow.scrollHeight-follow.scrollTop-follow.clientHeight<60
        if (!data.open && Number.isFinite(data.height)) host.style.height = Math.min(600,Math.max(32,data.height))+'px'
        frame.classList.toggle('expanded',data.open===true)
        if (atBottom) follow.scrollTop=follow.scrollHeight
      }
      port.postMessage(payload)
    }
    window.addEventListener('message',ready)
    host.append(frame)
    container.append(host)
    return ()=>{
      clearTimeout(timer)
      window.removeEventListener('message',ready)
      port?.close()
      host.remove()
    }
  }
  function mountFiles(container,files) {
    const clear = files.map(file=>gallery(container,{file,compact:container.classList.contains('pk-compact')}))
    return ()=>clear.forEach(f=>f())
  }
  function mountMaterials(container,{id,version}) {
    return gallery(container,{id,version,slot:'main'})
  }
  function mountMessages(container,game,messages,labelFor) {
    const {id,version}=game
    const key=JSON.stringify([id,version,game.asset,game.filename,messages.flatMap((m,i)=>m.file?[[i,m.file]]:[])])
    let feed=feeds.get(container)
    if (feed?.key!==key) {
      feed?.dispose()
      container.replaceChildren()
      const clean=[]
      if ((game.filename || game.asset) && !messages[0]?.file) clean.push(mountMaterials(container,game))
      feed={key,rows:[],clean,dispose(){
        if (feeds.get(container)!==feed) return
        clean.forEach(f=>f())
        feeds.delete(container)
        container.replaceChildren()
      }}
      feeds.set(container,feed)
    }
    while (feed.rows.length>messages.length) feed.rows.pop().el.remove()
    messages.forEach((m,i)=>{
      if (!feed.rows[i]) {
        const el=document.createElement('div'), meta=document.createElement('div'), body=document.createElement('div')
        meta.className='meta'
        body.className='pk-body'
        el.append(meta,body)
        container.append(el)
        if (m.role==='user' && m.file) {
          const note=document.createElement('small')
          note.textContent=String(m.file).split('\n').map(f=>f.split(/[\\/]/).pop()).join(' · ')
          el.append(note)
          feed.clean.push(gallery(el,{id,version,slot:i===0?'main':i}))
        }
        feed.rows.push({el,meta,body})
      }
      const row=feed.rows[i]
      row.el.className='message '+(['assistant','user','system'].includes(m.role)?m.role:'system')
      row.meta.textContent=labelFor(m)
      if (row.text!==m.text) {
        row.text=m.text
        kit.renderMarkdown(row.body,m.text)
      }
    })
    return feed.dispose
  }
  return {...kit,mountMessages,mountMaterials,mountFiles}
}

const videoOnly = file => /\.(mp4|mov|webm|m4v|mkv|avi)$/i.test(file.name) && !/^(image|audio)\//i.test(file.type)
function previewOnly(files) {
  if (state.materialAPI || !files.some(f=>f && !videoOnly(f))) return false
  toast('当前主站仅能提交视频。图片、音频可本地预览，请移除后再提交。')
  return true
}

function previewNotice(host) {
  const note=document.createElement('small')
  note.className='previewOnly'
  note.textContent='仅本地预览 · 当前主站只接受视频提交'
  host.append(note)
}

function draftMarkdown(host,input) {
  const details = document.createElement('details'), summary = document.createElement('summary')
  const content = document.createElement('div')
  details.className = 'promptMarkdown'
  summary.textContent = '预览 Markdown'
  details.append(summary,content)
  host.append(details)
  function update() {
    details.hidden = !input.value.trim()
    if (details.open && media) media.renderMarkdown(content,input.value)
  }
  input.addEventListener('input',update)
  details.ontoggle=update
  update()
}

function inspectPrompt(p) {
  const dialog = document.createElement('dialog')
  dialog.className = 'promptSheet'
  const head = document.createElement('div')
  head.className = 'promptSheet-head'
  const title = document.createElement('strong')
  const gTitle = gameTitle(p)
  title.textContent = '#' + p.id + (gTitle && gTitle !== '游戏 ' + p.id ? ' · ' + gTitle : '') + ' · 提示词与素材'
  const headActions = document.createElement('div')
  headActions.className = 'promptSheet-head-actions'
  const close = document.createElement('button')
  close.type = 'button'
  close.className = 'outline promptCloseBtn'
  close.textContent = '关闭 ×'
  close.onclick = () => dialog.close()
  headActions.append(close)
  if (playable(p)) {
    const playBtn = document.createElement('button')
    playBtn.type = 'button'
    playBtn.className = 'primary'
    playBtn.innerHTML = icon('play') + '立即试玩'
    playBtn.onclick = () => {
      dialog.close()
      openPlayer(p.id, false, !p.played ? p.version : null)
    }
    headActions.append(playBtn)
  }
  const pKey = promptKey(p)
  const samePromptCount = pKey ? state.projects.filter((x) => promptKey(x) === pKey).length : 0
  if (samePromptCount > 1) {
    const sameBtn = document.createElement('button')
    sameBtn.type = 'button'
    sameBtn.className = 'outline'
    sameBtn.textContent = '同词 (' + samePromptCount + ')'
    sameBtn.onclick = () => {
      dialog.close()
      filterByPrompt(p)
    }
    headActions.append(sameBtn)
  }
  head.append(title, headActions)
  dialog.append(head)

  const body = document.createElement('div')
  const isEn = isEnglishPrompt(p.text)
  const pHash = promptHashOf(p)
  let zhText = promptZh(p)
  let viewMode = zhText ? 'dual' : isEn ? 'dual' : 'raw'
  let editingZh = false

  function renderPromptBody() {
    body.replaceChildren()
    if (!isEn && !zhText) {
      const pane = document.createElement('div')
      pane.className = 'promptPane'
      if (media) media.renderMarkdown(pane, p.text || '（无文字提示词）')
      else pane.textContent = p.text || '（无文字提示词）'
      body.append(pane)
      return
    }
    const bar = document.createElement('div')
    bar.className = 'promptLangBar'
    const seg = document.createElement('div')
    seg.className = 'segGroup'
    for (const [mode, text] of [
      ['dual', '双语对照'],
      ['zh', '中文翻译'],
      ['en', '英文原文'],
    ]) {
      const b = document.createElement('button')
      b.type = 'button'
      b.textContent = text
      if (viewMode === mode) b.className = 'active'
      b.onclick = () => {
        viewMode = mode
        renderPromptBody()
      }
      seg.append(b)
    }
    bar.append(seg)
    if (pHash && homeMetaAvailable()) {
      const reBtn = document.createElement('button')
      reBtn.type = 'button'
      reBtn.className = 'bare'
      const isTranslatingNow = (homeMeta.translating || []).includes(pHash)
      reBtn.textContent = isTranslatingNow ? '自动翻译中…' : zhText ? '重新翻译' : '自动翻译'
      reBtn.disabled = isTranslatingNow
      reBtn.onclick = async () => {
        reBtn.disabled = true
        reBtn.textContent = '自动翻译中…'
        try {
          const res = await requestAutoTranslate(p, !!zhText)
          if (res?.zh) {
            zhText = res.zh
            renderPromptBody()
            renderGames()
            toast('已完成中文翻译')
          } else {
            renderPromptBody()
            toast('已提交 Mac agy 自动翻译，片刻后自动刷新')
          }
        } catch (err) {
          toast(err.message || '自动翻译请求失败')
          renderPromptBody()
        }
      }
      bar.append(reBtn)

      const editBtn = document.createElement('button')
      editBtn.type = 'button'
      editBtn.className = 'bare'
      editBtn.textContent = editingZh ? '取消编辑' : zhText ? '润色译文' : '手动填写'
      editBtn.onclick = () => {
        editingZh = !editingZh
        renderPromptBody()
      }
      bar.append(editBtn)
    }
    body.append(bar)

    if (editingZh) {
      const wrap = document.createElement('div')
      wrap.className = 'zhEditWrap'
      const ta = document.createElement('textarea')
      ta.value = zhText
      ta.placeholder = '输入这段英文提示词的中文翻译（支持 Markdown）…'
      const foot = document.createElement('div')
      foot.className = 'zhEditFoot'
      const saveBtn = document.createElement('button')
      saveBtn.type = 'button'
      saveBtn.className = 'primary'
      saveBtn.textContent = '保存中文译文'
      saveBtn.onclick = async () => {
        saveBtn.disabled = true
        try {
          const res = await saveTranslation(pHash, ta.value)
          zhText = res.zh || ''
          editingZh = false
          renderPromptBody()
          renderGames()
          toast(zhText ? '中文译文已保存' : '已清空译文')
        } catch (err) {
          toast(err.message || '保存译文失败')
        } finally {
          saveBtn.disabled = false
        }
      }
      foot.append(saveBtn)
      wrap.append(ta, foot)
      body.append(wrap)
    }

    const blocks = document.createElement('div')
    blocks.className = 'promptBlocks' + (viewMode === 'dual' ? ' dual' : '')
    if (viewMode === 'dual' || viewMode === 'zh') {
      const zhPane = document.createElement('div')
      zhPane.className = 'promptPane zhPane'
      const lbl = document.createElement('div')
      lbl.className = 'promptPaneLabel'
      lbl.textContent = '中文翻译版'
      const zhContent = document.createElement('div')
      if (zhText) {
        if (media) media.renderMarkdown(zhContent, zhText)
        else zhContent.textContent = zhText
      } else if (pHash && homeMetaAvailable()) {
        zhContent.className = 'info'
        zhContent.textContent = '正在调用 Mac agy 自动翻译为中文，请稍候…'
      } else {
        zhContent.className = 'info'
        zhContent.textContent = '这条英文提示词暂未收录中文译文。'
      }
      zhPane.append(lbl, zhContent)
      blocks.append(zhPane)
    }
    if (viewMode === 'dual' || viewMode === 'en') {
      const enPane = document.createElement('div')
      enPane.className = 'promptPane enPane'
      const lbl = document.createElement('div')
      lbl.className = 'promptPaneLabel'
      lbl.textContent = '英文原文'
      const enContent = document.createElement('div')
      if (media) media.renderMarkdown(enContent, p.text)
      else enContent.textContent = p.text
      enPane.append(lbl, enContent)
      blocks.append(enPane)
    }
    body.append(blocks)
  }

  renderPromptBody()
  let transWatcher = null
  if (isEn && !zhText && pHash && homeMetaAvailable()) {
    requestAutoTranslate(p, false).then((res) => {
      if (res?.zh && dialog.open) {
        zhText = res.zh
        renderPromptBody()
      }
    }).catch(() => {})
    transWatcher = setInterval(() => {
      if (!dialog.open) return clearInterval(transWatcher)
      const latest = promptZh(p)
      if (latest && latest !== zhText) {
        zhText = latest
        renderPromptBody()
        clearInterval(transWatcher)
      }
    }, 1500)
  }
  dialog.append(body)
  let dispose
  document.body.append(dialog)
  if (media && (p.asset || p.filename)) dispose = media.mountMaterials(dialog, p, { mainOnly: true })
  dialog.onclick = (e) => {
    if (e.target === dialog) dialog.close()
  }
  dialog.onclose = () => {
    if (transWatcher) clearInterval(transWatcher)
    dispose?.()
    dialog.remove()
  }
  dialog.showModal()
}
function mediaFiles(input) {
  if (media) {
    // The old video endpoint must never receive a renamed non-video attachment.
    const files = Array.from(input)
    return media.mediaFiles(state.materialAPI ? files : files.filter(file=>
      !/\.[^.]+$/.test(file.name) || /\.(mp4|mov|webm|m4v|mkv|avi|png|jpe?g|webp|gif|avif|mp3|wav|m4a|aac|flac|ogg)$/i.test(file.name)))
  }
  const files = Array.from(input)
  const ext = {
    'video/mp4': 'mp4',
    'video/quicktime': 'mov',
    'video/webm': 'webm',
    'video/x-m4v': 'm4v',
    'video/x-matroska': 'mkv',
    'video/x-msvideo': 'avi',
  }
  return files.flatMap((f, i) => {
    if (!f.size) return []
    if (/\.(mp4|mov|webm|m4v|mkv|avi)$/i.test(f.name)) return [f]
    const suffix = ext[f.type.split(';')[0]]
    if (!suffix) return []
    return [new File([f], (f.name || '视频-' + (i + 1)) + '.' + suffix, { type: f.type })]
  })
}
const rowMedia = [], chatMedia = []
let releaseFeed
function clearMedia(list) {
  list.splice(0).forEach(dispose => dispose())
}
const $ = (selector) => document.querySelector(selector)
const esc = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (s) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[s],
  )
const symbols = {
  folder: 'M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z M3 10h18',
  settings:
    'M10 3h4l.7 2.3 1.8 1 2.4-.5 2 3.5-1.6 1.8v2l1.6 1.8-2 3.5-2.4-.5-1.8 1-.7 2.1h-4l-.7-2.1-1.8-1-2.4.5-2-3.5 1.6-1.8v-2L3.1 9.3l2-3.5 2.4.5 1.8-1z M15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0z',
  close: 'M6 6l12 12M18 6 6 18',
  plus: 'M5 12h14M12 5v14',
  up: 'M12 20V4m-7 7 7-7 7 7',
  arrow: 'M4 12h16m-7-7 7 7-7 7',
  left: 'M15 5l-7 7 7 7',
  right: 'M9 5l7 7-7 7',
  down: 'M6 9l6 6 6-6',
  play: 'M6 4a1 1 0 0 1 1.5-.8l13 8a1 1 0 0 1 0 1.6l-13 8A1 1 0 0 1 6 20z',
  upload: 'M4 14v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4M12 15V3M7 8l5-5 5 5',
  film: 'M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zM7 4v16m10-16v16M3 9h4m10 0h4M3 15h4m10 0h4M7 12h10',
  link: 'M10 13a5 5 0 0 0 7.5.5l3-3A5 5 0 0 0 13.4 3.4l-1.7 1.7M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7.1 7.1l1.7-1.7',
  star: 'm12 3 2.9 5.9 6.6 1-4.8 4.6 1.2 6.5-5.9-3.1L6.1 21l1.2-6.5-4.8-4.6 6.6-1z',
  chat: 'M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-9l-6 3v-3a2 2 0 0 1-1-2V6a2 2 0 0 1 2-2z M8 9h8m-8 4h5',
  copy: 'M9 9h12v12H9zM5 15H3V3h12v2',
  fork: 'M5 7a2.5 2.5 0 1 0 0-5 2.5 2.5 0 1 0 0 5zm14 0a2.5 2.5 0 1 0 0-5 2.5 2.5 0 1 0 0 5zM5 7v2a3 3 0 0 0 3 3h8a3 3 0 0 0 3-3V7m-7 5v5m0 5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 1 0 0 5z',
  monitor: 'M4 4h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z M12 17v4M8 21h8',
  reload: 'M4 10a8 8 0 1 1 1 7M4 4v6h6',
  expand: 'M9 4H4v5M15 4h5v5M4 15v5h5m6 0h5v-5',
  level: 'M4 19v-3m5 3v-7m5 7V8m5 11V4',
  claude: 'M12 2v20M2 12h20M7 3.34l10 17.32M3.34 7l17.32 10M3.34 17 20.66 7M7 20.66l10-17.32',
  codex: 'M3 5h18v14H3zM7 9l3 3-3 3m6 0h4',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zm10 17-4.35-4.35',
  doc: 'M6 3h8l4 4v14H6z M14 3v4h4 M9 12h6 M9 16h6',
  edit: 'M12 20h9 M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z',
  comment: 'M21 12a8 8 0 0 1-11.9 7L4 20l1.2-4.6A8 8 0 1 1 21 12z M8 11h8 M8 14.5h5',
  users: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2 M9 7a4 4 0 1 0 0-8 4 4 0 0 0 0 8 M22 21v-2a4 4 0 0 0-3-3.87 M16 3.13a4 4 0 0 1 0 7.75',
  user: 'M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2 M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8',
  tag: 'M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z M7 7h.01',
  history: 'M3 12a9 9 0 1 0 3-6.7L3 8 M3 3v5h5 M12 7v5l3 2',
}
const icon = (name) =>
  '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="' +
  (name === 'claude' ? 2.7 : name === 'level' ? 2.5 : 1.75) +
  '" stroke-linejoin="round" stroke-linecap="round"><path d="' +
  symbols[name] +
  '"/></svg>'
const btn = (name, title, action, extra = '') =>
  '<button class="iconbtn ' +
  extra +
  '" title="' +
  title +
  '" aria-label="' +
  title +
  '" data-act="' +
  action +
  '">' +
  icon(name) +
  '</button>'
document.querySelectorAll('[data-icon]').forEach((el) => (el.innerHTML = icon(el.dataset.icon)))
let state,
  defaults,
  drafts = [],
  tab = 'all',
  uploading = false,
  toastTimer,
  issued = 0
let current,
  playlist = [],
  turn,
  preview,
  chatOptions,
  submitting = false
const chatDrafts = new Map()
const chatFiles = new Map()
// A batch ID only prevents duplicate clicks. HTTP on a LAN does not provide randomUUID().
function batchId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(18)), (b) => b.toString(16).padStart(2, '0')).join('')
}
let batchToken = batchId()
const active = (p) => ['working', 'queued', 'stopping'].includes(p?.status)
const model = (id) => state.models.find((m) => m.id === id)
const cap = (level) => (level === 'xhigh' ? 'XHigh' : level[0].toUpperCase() + level.slice(1))
const label = (id) => esc(model(id)?.name || id)
const provider = (name) => '<i class="provider ' + name + '">' + icon(name) + '</i>'
const prefsKey = 'playdesk.defaults'
const option = (id, effort) => ({ model: id, effort: effort || model(id)?.default })
function toast(text) {
  const el = $('#toast')
  ;(document.querySelector('dialog[open]') || document.body).append(el)
  el.textContent = text
  el.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => (el.hidden = true), 3500)
}
async function api(route, data, file) {
  const response = await fetch(
    '/api/' + route,
    data === undefined
      ? {}
      : {
          method: 'POST',
          body: file || JSON.stringify(data),
          headers: {
            'X-Playdesk': '1',
            ...(file
              ? { 'X-Extension': file.name.split('.').pop().toLowerCase() }
              : { 'Content-Type': 'application/json' }),
          },
        },
  )
  const json = await response.json()
  if (!response.ok) throw Error(json.error || '操作未完成')
  return json
}
window.addEventListener('unhandledrejection', (e) => toast(e.reason?.message || '请检查本机连接。'))
function picker(node, prefs, changed = () => {}, only) {
  let m = model(prefs.model)
  if (!m) {
    Object.assign(prefs, defaults)
    m = model(prefs.model)
  }
  if (!m.levels.includes(prefs.effort)) prefs.effort = m.default
  const opts = (val, text, selected) =>
    '<option value="' + esc(val) + '"' + (val === selected ? ' selected' : '') + '>' + esc(text) + '</option>'
  node.classList.add('picker')
  node.innerHTML =
    '<label class="dropdown">' +
    provider(m.provider) +
    label(m.id) +
    '<i class="down">' +
    icon('down') +
    '</i><select aria-label="模型">' +
    (only ? [only] : ['claude', 'codex'])
      .map(
        (key) =>
          '<optgroup label="' +
          (key === 'claude' ? 'Claude' : 'Codex') +
          '">' +
          state.models
            .filter((x) => x.provider === key)
            .map((x) => opts(x.id, x.name, m.id))
            .join('') +
          '</optgroup>',
      )
      .join('') +
    '</select></label><label class="dropdown"><i class="level">' +
    icon('level') +
    '</i>' +
    esc(cap(prefs.effort)) +
    '<i class="down">' +
    icon('down') +
    '</i><select aria-label="推理强度">' +
    m.levels.map((x) => opts(x, cap(x), prefs.effort)).join('') +
    '</select></label>'
  const [a, b] = node.querySelectorAll('select')
  a.onchange = () => {
    Object.assign(prefs, option(a.value))
    picker(node, prefs, changed, only)
    changed()
  }
  b.onchange = () => {
    prefs.effort = b.value
    picker(node, prefs, changed, only)
    changed()
  }
}
function row(data = {}) {
  return { ...defaults, text: '', link: '', ...data }
}
const filled = (d) => d.text.trim() || d.link.trim() || d.file || d.libraryId || d.source || d.missingVideo
function modify() {
  batchToken = batchId()
  const n = drafts.filter(filled).length
  $('#submit').innerHTML = '开始制作' + (n ? ' (' + n + ')' : '') + icon('arrow')
  const badgeEl = $('#composerDraftBadge')
  if (badgeEl) {
    badgeEl.hidden = !n || !composerCollapsed
    badgeEl.textContent = n ? '待提交草稿 ' + n + ' 条' : ''
  }
  localStorage.setItem(
    'playdesk.drafts',
    JSON.stringify(
      drafts.map(({ file, clip, ...d }) => (file ? { ...d, filename: file.name, missingVideo: true } : d)),
    ),
  )
}
let composerCollapsed = localStorage.getItem('playdesk.composerCollapsed') === '1'
function applyComposerCollapse() {
  const c = $('#composer')
  const btnEl = $('#toggleComposer')
  if (!c || !btnEl) return
  c.hidden = composerCollapsed
  document.body.classList.toggle('composer-collapsed', composerCollapsed)
  btnEl.setAttribute('aria-expanded', String(!composerCollapsed))
  btnEl.textContent = composerCollapsed ? '新建游戏 ▾' : '收起 ▴'
  const n = drafts.filter(filled).length
  const badgeEl = $('#composerDraftBadge')
  if (badgeEl) {
    badgeEl.hidden = !n || !composerCollapsed
    badgeEl.textContent = n ? '待提交草稿 ' + n + ' 条' : ''
  }
}
$('#toggleComposer').onclick = () => {
  composerCollapsed = !composerCollapsed
  localStorage.setItem('playdesk.composerCollapsed', composerCollapsed ? '1' : '0')
  applyComposerCollapse()
}
applyComposerCollapse()
function grow(input) {
  input.style.height = '0px'
  input.style.height = input.scrollHeight + 'px'
}
function renderRows(focus) {
  clearMedia(rowMedia)
  const rows = $('#rows')
  rows.replaceChildren()
  drafts.forEach((d, i) => {
    const node = document.createElement('div')
    node.className = 'task'
    const file = d.file?.name || d.filename
    node.innerHTML =
      '<span class="task-index">' +
      String(i + 1).padStart(2, '0') +
      '</span>' +
      '<div class="row-input"><textarea rows="1" aria-label="游戏想法 ' +
      (i + 1) +
      '" placeholder="写下游戏想法，或粘贴链接、素材…"></textarea>' +
      '<input type="url" placeholder="粘贴参考链接" aria-label="参考链接" ' +
      (d.link ? '' : 'hidden') +
      '>' +
      (file
        ? '<div class="attachment">' +
          icon('film') +
          '<span class="nowrap">' +
          (d.missingVideo ? '需重新添加 · ' : '') +
          esc(file) +
          '</span><button aria-label="移除素材" data-act="unclip">' +
          icon('close') +
          '</button></div>'
        : '') +
      '</div><div class="controls">' +
      btn('link', '添加参考链接', 'link', d.link ? 'selected' : '') +
      btn('film', '选择参考素材', 'film', file ? 'selected' : '') +
      '<span class="divider"></span><div class="taskpick"></div>' +
      btn('close', '移除这一行', 'close', 'close') +
      '</div>'
    rows.append(node)
    const host = node.querySelector('.row-input')
    const source = d.source && state.projects.find(p => p.id === d.source)
    if (media && d.file) {
      rowMedia.push(media.mountFiles(host,[d.file]))
      if (!state.materialAPI && !videoOnly(d.file)) previewNotice(host)
    }
    else if (d.libraryId) mountLibraryRowPreview(host, d)
    else if (media && source) rowMedia.push(media.mountMaterials(host, source, { mainOnly: true }))
    picker(node.querySelector('.taskpick'), d, modify)
    const input = node.querySelector('textarea'),
      url = node.querySelector('input')
    input.value = d.text
    if (media) draftMarkdown(host,input)
    url.value = d.link
    grow(input)
    input.oninput = () => {
      d.text = input.value
      grow(input)
      modify()
    }
    url.oninput = () => {
      d.link = url.value
      modify()
    }
    url.onpaste = (e) => pasteVideo(e, (files) => attach(files, i, true))
    input.onpaste = (e) => {
      if (pasteVideo(e, (files) => attach(files, i, true))) return
      const lines = e.clipboardData
        .getData('text')
        .split(/\r?\n/)
        .map((x) => x.trim())
        .filter(Boolean)
      if (lines.length < 2) return
      e.preventDefault()
      const offset = d.text && input.selectionStart === input.selectionEnd ? i + 1 : i
      lines.forEach((text, k) => {
        const at = offset + k
        if (at === i || (drafts[at] && !drafts[at].text)) drafts[at].text = text
        else drafts.splice(at, 0, row({ text }))
      })
      renderRows(offset + lines.length - 1)
    }
    node.onclick = (e) => {
      const action = e.target.closest('[data-act]')?.dataset.act
      if (!action) return
      if (action === 'link') {
        if (url.hidden) {
          url.hidden = false
          url.focus()
        } else if (!d.link) url.hidden = true
        else url.select()
      }
      if (action === 'film') openFilmMenu(i, e.target.closest('[data-act="film"]'))
      if (action === 'unclip') {
        delete d.file
        delete d.libraryId
        delete d.libraryTitle
        delete d.libraryThumb
        delete d.missingVideo
        delete d.clip
        delete d.source
        delete d.filename
        renderRows(i)
      }
      if (action === 'close') {
        drafts.splice(i, 1)
        if (!drafts.length) drafts.push(row())
        renderRows(Math.min(i, drafts.length - 1))
      }
    }
  })
  if (focus != null) rows.children[focus]?.querySelector('textarea').focus()
  modify()
}
let fileAt
function choose(i) {
  fileAt = i
  $('#file').value = ''
  $('#file').click()
}
function pasteVideo(event, receive) {
  const data = event.clipboardData
  if (!data) return false
  const files = Array.from(data.files || [])
  if (!files.length) {
    for (const item of data.items || []) {
      if (item.kind !== 'file') continue
      const file = item.getAsFile()
      if (file) files.push(file)
    }
  }
  if (!files.length) {
    const text = data.getData('text/plain').trim()
    if (!/^(?:file:\/\/|\/Users\/|[A-Za-z]:\\).+\.(?:mp4|mov|webm|m4v|mkv|avi|png|jpe?g|webp|gif|avif|mp3|wav|m4a|aac|flac|ogg)$/i.test(text)) return false
    event.preventDefault()
    toast('剪贴板中只有文件路径，请复制素材文件或直接拖进页面')
    return true
  }
  event.preventDefault()
  const videos = mediaFiles(files)
  if (videos.length) receive(videos)
  else toast('未读到素材文件，请复制原始素材，或使用文件选择按钮')
  return true
}
function attach(files, at, pasted = false) {
  const list = mediaFiles(files)
  if (list.length !== files.length) return toast('请选择支持的图片、视频或音频文件')
  if (!list.length) return
  let n = at ?? 0
  for (const f of list) {
    while ((pasted || n !== at) && (drafts[n]?.file || drafts[n]?.source)) n++
    const d = (drafts[n] ||= row())
    delete d.source
    delete d.libraryId
    delete d.libraryTitle
    delete d.libraryThumb
    delete d.missingVideo
    delete d.clip
    delete d.filename
    d.file = f
    n++
  }
  renderRows(pasted ? at : undefined)
  if (pasted && !previewOnly(list)) toast('已添加 ' + list.length + ' 个素材，提交时上传')
}
$('#file').onchange = (e) => attach(e.target.files, fileAt)
$('#files').onclick = () => choose(null)
$('#add').onclick = () => {
  drafts.push(row())
  renderRows(drafts.length - 1)
}
$('#batchTags').oninput = modify
window.ondragover = (e) => {
  if (!e.dataTransfer.types.includes('Files')) return
  e.preventDefault()
  if (!document.querySelector('dialog[open]') && !uploading) $('#drop').hidden = false
}
window.ondragleave = (e) => {
  if (!e.relatedTarget) $('#drop').hidden = true
}
window.ondrop = (e) => {
  if (!e.dataTransfer.files.length) return
  e.preventDefault()
  if ($('#player').open && e.target.closest('.chatbox'))
    attachChat(mediaFiles(e.dataTransfer.files))
  else if (!$('#drop').hidden) attach(e.dataTransfer.files)
  $('#drop').hidden = true
}
async function submit() {
  if (uploading) return
  const chosen = drafts.filter(filled)
  if (!chosen.length) {
    $('#rows textarea').focus()
    return toast('写下一句想法，或添加链接、素材')
  }
  if (previewOnly(chosen.map(d=>d.file))) return
  for (const d of chosen) {
    if (d.missingVideo) return toast('请重新添加素材，或点文件名旁的叉号移除')
    if (d.link.trim() && !/^https?:\/\/\S+$/i.test(d.link.trim()))
      return toast('请检查参考链接，使用 http 或 https 地址')
  }
  uploading = true
  $('#composer').inert = true
  const token = batchToken
  try {
    const rows = []
    for (const d of chosen) {
      if (d.libraryId && !d.clip) {
        $('#submit').textContent = '引用库素材 ' + (rows.length + 1) + ' / ' + chosen.length
        const used = await api('library/use', { id: d.libraryId })
        d.clip = used.clip
        d.filename = used.filename
      } else if (d.file && !d.clip) {
        $('#submit').textContent = '导入素材 ' + (rows.length + 1) + ' / ' + chosen.length
        d.clip = (await api('clip', {}, d.file)).clip
      }
      rows.push({
        ...option(d.model, d.effort),
        text: [d.text.trim(), d.link.trim()].filter(Boolean).join('\n'),
        clip: d.clip,
        ...(d.libraryId ? { libraryId: d.libraryId } : {}),
        filename: d.file?.name || d.filename,
        source: d.source,
      })
    }
    $('#submit').textContent = '正在提交…'
    const tags = $('#batchTags').value.split(/[,，]/).map((s) => s.trim()).filter(Boolean)
    const { ids } = await api('batch', { token, rows, tags })
    $('#batchTags').value = ''
    filters.clear()
    drafts = [row()]
    tab = 'all'
    renderRows()
    const waiting = rows.filter((r) => !r.text).length
    toast(waiting ? '已保存 ' + waiting + ' 份素材，补充文字后开始制作' : '已提交 ' + ids.length + ' 款游戏')
    await refresh()
  } catch (e) {
    $('#submit').textContent = '重试提交'
    toast(e.message)
  } finally {
    uploading = false
    $('#composer').inert = false
  }
}
$('#submit').onclick = submit
$('#root').onclick = $('#location').onclick = () => api('folder', {})
$('#share').onclick = $('#lanCopy').onclick = async () => {
  if (!state?.lanUrl) return toast('当前没有可用的局域网地址')
  try {
    await navigator.clipboard.writeText(state.lanUrl)
    toast('局域网地址已复制 · ' + state.lanUrl)
  } catch {
    window.prompt('复制局域网地址', state.lanUrl)
  }
}
function showNetwork() {
  const { local, lanUrl } = state
  for (const key of ['#root', '#pfolder', '#localFolder']) $(key).hidden = !local
  $('#lanSetting').hidden = !lanUrl
  $('#addr').textContent = lanUrl || ''
  $('#share').title = lanUrl ? '复制局域网地址 ' + lanUrl : '本地工作台'
  $('#share').innerHTML = lanUrl ? '局域网共享 ' + icon('copy') : '本地工作台'
}
$('#settings').onclick = () => {
  const edit = { ...defaults }
  picker($('#defaults'), edit)
  $('#prefs').showModal()
  $('#apply').onclick = () => {
    defaults = edit
    localStorage.setItem(prefsKey, JSON.stringify(edit))
    drafts.forEach((d) => Object.assign(d, defaults))
    renderRows()
    $('#prefs').close()
  }
}
$('[data-close]').onclick = () => $('#prefs').close()

const playable = p => p.ready && p.status==='ready' && p.version>0
const tests = { all: () => true, working: active, new: (p) => playable(p) && !p.played, star: (p) => isFavoritedAny(p) }
const tabs = { all: '全部', working: '制作中', new: '待试玩', star: '收藏' }
const statuses = {
  working: '制作中',
  queued: '等待空闲',
  ready: '可试玩',
  answered: '待回复',
  error: '需处理',
  halted: '已停止',
  stopping: '停止中',
}
function formatElapsed(started) {
  if (!started) return ''
  const sec = Math.max(0, Math.floor((Date.now() - started) / 1000))
  if (sec < 60) return sec + 's'
  const min = Math.floor(sec / 60)
  if (min < 60) return min + 'm'
  const hr = Math.floor(min / 60)
  return hr + 'h' + (min % 60 ? (min % 60) + 'm' : '')
}
let describeRecovery = () => null
function recoveryInfo(p) {
  return describeRecovery(p, state?.recoveryAPI === true)
}
function badge(p, guidance = recoveryInfo(p)) {
  const elapsed = p.status === 'working' && p.started
    ? ' · <span class="elapsed" data-started="' + p.started + '">' + formatElapsed(p.started) + '</span>'
    : ''
  return (
    '<span class="status ' +
    p.status +
    '"><i></i>' +
    (guidance?.label || (p.status === 'ready' && !p.played ? '待试玩' : statuses[p.status])) +
    elapsed +
    '</span>'
  )
}
setInterval(() => {
  for (const el of document.querySelectorAll('.elapsed[data-started]')) {
    el.textContent = formatElapsed(Number(el.dataset.started))
  }
}, 30000)
const filters = new Map()
const quickFilters = { multiplayer: false, singleplayer: false, video: false, comments: false, myStar: false }
let searchQuery = ''
let sortBy = 'newest'
let viewMode = localStorage.getItem('playdesk.viewMode') === 'list' ? 'list' : 'grid'
let commentSortAsc = true
let asideTab = 'chat'
const defaultMembers = { jieyu: '杰宇', tanhui: '坛辉', member3: '庆彬' }
let homeMeta = { members: { ...defaultMembers }, items: {}, translations: {}, videoNames: {}, translating: [] }
let homeMetaReady = false
let homeMetaBridgePromise = null
let homeMetaBridgeFailedAt = 0
let transPollTimer = null
let transPollLeft = 0
let reviewsByGame = new Map()
let reviewsMembers = { ...defaultMembers }
let homeGuestId = null
let activeCommentGameId = null
let activeRenameGameId = null
let activeLineageId = null
const detailCache = new Map()
const expandedComments = new Set()
const commentDrafts = new Map()

function getGuestId() {
  if (homeGuestId) return homeGuestId
  const cookie = document.cookie.match(/(?:^|; )playdesk_guest=(guest-[a-f0-9]{32})(?:;|$)/)?.[1]
  const saved = localStorage.getItem('playdesk.review.guest')
  const id = cookie || (saved && /^guest-[a-f0-9]{32}$/.test(saved) ? saved : 'guest-' + batchId().slice(0, 32))
  localStorage.setItem('playdesk.review.guest', id)
  homeGuestId = id
  return id
}
function allMembers() {
  return { ...defaultMembers, ...reviewsMembers, ...(homeMeta.members || {}) }
}
function savedDisplayName() {
  const explicit = localStorage.getItem('playdesk.review.displayName')
  if (explicit !== null) return explicit.trim()
  const members = allMembers()
  const savedWho = localStorage.getItem('playdesk.review.who')
  if (savedWho && Object.hasOwn(members, savedWho)) return members[savedWho]
  const savedNick = (localStorage.getItem('playdesk.review.nick') || '').trim()
  return savedNick
}
function resolveIdentityByName(rawName) {
  const members = allMembers()
  const guest = getGuestId()
  const trimmed = String(rawName ?? '').trim().slice(0, 24)
  if (trimmed) {
    for (const [id, mName] of Object.entries(members)) {
      if (trimmed === mName || trimmed.toLowerCase() === id.toLowerCase()) {
        return { reviewer: id, nickname: '', name: mName, internal: true, filled: true }
      }
    }
    return { reviewer: guest, nickname: trimmed, name: trimmed, internal: false, filled: true }
  }
  return { reviewer: guest, nickname: '', name: '访客', internal: false, filled: false }
}
function setSavedIdentityName(rawName, rememberPreset = false) {
  const trimmed = String(rawName ?? '').trim().slice(0, 24)
  const info = resolveIdentityByName(trimmed)
  localStorage.setItem('playdesk.review.displayName', trimmed)
  localStorage.setItem('playdesk.review.who', info.reviewer)
  localStorage.setItem('playdesk.review.nick', info.internal ? '' : info.nickname)
  if (rememberPreset && trimmed) {
    try {
      const prev = JSON.parse(localStorage.getItem('playdesk.review.recentNames') || '[]')
      const next = [trimmed, ...prev.filter((x) => x !== trimmed)].slice(0, 8)
      localStorage.setItem('playdesk.review.recentNames', JSON.stringify(next))
    } catch {}
  }
  syncWhoSelectors()
  if (trialWho) {
    const guest = getGuestId()
    const opt = [...trialWho.options].find((o) => o.value === guest)
    if (opt) opt.textContent = info.internal ? '其他试玩' : info.name
    trialWho.value = info.reviewer
  }
  return info
}
function syncWhoSelectors() {
  const members = allMembers()
  const dl = $('#whoPresets')
  if (dl) {
    let recent = []
    try { recent = JSON.parse(localStorage.getItem('playdesk.review.recentNames') || '[]') } catch {}
    const names = [...new Set([...Object.values(members), ...recent].filter(Boolean))]
    const sig = names.join('|')
    if (dl.dataset.sig !== sig) {
      dl.dataset.sig = sig
      dl.innerHTML = names.map((n) => '<option value="' + esc(n) + '"></option>').join('')
    }
  }
  const curName = savedDisplayName()
  for (const inp of [$('#homeWhoInput'), $('#prWhoInput'), $('#cmWhoInput')]) {
    if (inp && document.activeElement !== inp && inp.value !== curName) inp.value = curName
  }
}
function currentIdentity() {
  const activeVal = $('#homeWhoInput') ? $('#homeWhoInput').value : savedDisplayName()
  return resolveIdentityByName(activeVal || savedDisplayName())
}
function homeMetaAvailable() {
  return !!(state?.homeMetaAPI || homeMetaReady)
}
async function connectHomeMetaBridge() {
  if (location.port !== '4317') return Promise.reject(Error('非主站端口不连接伴生桥'))
  if (homeMetaBridgeFailedAt && Date.now() - homeMetaBridgeFailedAt < 15000)
    return Promise.reject(Error('元信息服务暂不可用'))
  const { companionOrigin } = await import('/reviews.js')
  if (homeMetaBridgePromise) return homeMetaBridgePromise
  const helper = companionOrigin('meta')
  homeMetaBridgePromise = new Promise((resolve, reject) => {
    const frame = document.createElement('iframe')
    const channel = batchId().slice(0, 32)
    const pending = new Map()
    const fail = setTimeout(() => {
      removeEventListener('message', receive)
      frame.remove()
      homeMetaBridgePromise = null
      homeMetaBridgeFailedAt = Date.now()
      reject(Error('元信息伴生服务暂不可用'))
    }, 3500)
    function receive(e) {
      if (e.source !== frame.contentWindow || e.origin !== helper || e.data?.channel !== channel) return
      if (e.data.ready) {
        clearTimeout(fail)
        homeMetaReady = true
        resolve((method, path, body) => new Promise((done, failed) => {
          const request = batchId().slice(0, 32)
          const timer = setTimeout(() => {
            pending.delete(request)
            failed(Error('元信息请求超时'))
          }, 8000)
          pending.set(request, (msg) => {
            clearTimeout(timer)
            pending.delete(request)
            if (msg.error) failed(Error(msg.error))
            else done(msg.result)
          })
          frame.contentWindow.postMessage({ channel, request, method, path, body }, helper)
        }))
      } else pending.get(e.data.request)?.(e.data)
    }
    addEventListener('message', receive)
    frame.hidden = true
    frame.sandbox = 'allow-scripts allow-same-origin'
    frame.src = helper + '/meta/bridge.html#' + channel
    document.body.append(frame)
  })
  return homeMetaBridgePromise
}
async function callHomeMeta(method, path, body) {
  if (state?.homeMetaAPI) {
    const res = await fetch(path, method === 'GET' ? {} : {
      method,
      headers: { 'X-Playdesk': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    })
    const json = await res.json()
    if (!res.ok) throw Error(json.error || '操作未完成')
    homeMetaReady = true
    return json
  }
  const sendBridge = await connectHomeMetaBridge()
  return await sendBridge(method, path, body)
}
async function loadHomeMeta(rerender = true) {
  try {
    const data = await callHomeMeta('GET', '/api/home-meta')
    if (data && typeof data === 'object') {
      const next = {
        members: data.members || { ...defaultMembers },
        items: data.items || {},
        translations: data.translations || {},
        videoNames: data.videoNames || {},
        translating: Array.isArray(data.translating) ? data.translating : [],
      }
      const changed = JSON.stringify(homeMeta) !== JSON.stringify(next)
      homeMeta = next
      homeMetaReady = true
      syncWhoSelectors()
      if (next.translating.length) scheduleTranslationPoll()
      if (rerender && changed) {
        if (!current) renderGames()
        else if (turn) {
          $('#ptitle').textContent = gameTitle(turn)
          showStar()
          updatePlayerLineageBtn(turn)
        }
      }
    }
  } catch { /* Graceful fallback when companion/native metaAPI is not running */ }
}
function scheduleTranslationPoll(rounds = 12) {
  transPollLeft = Math.max(transPollLeft, rounds)
  if (transPollTimer) return
  transPollTimer = setTimeout(async () => {
    transPollTimer = null
    if (document.hidden || transPollLeft <= 0) {
      transPollLeft = 0
      return
    }
    transPollLeft--
    await loadHomeMeta(true)
    if (homeMeta.translating?.length && transPollLeft > 0) scheduleTranslationPoll(transPollLeft)
  }, 4000)
}
async function requestAutoTranslate(p, force = false) {
  const promptHash = promptHashOf(p)
  if (!promptHash || !p?.text) return null
  const res = await callHomeMeta('POST', '/api/home-meta/translate', { promptHash, text: p.text, force })
  if (res?.zh) {
    homeMeta.translations[promptHash] = res.zh
    homeMeta.translating = (homeMeta.translating || []).filter((h) => h !== promptHash)
  } else if (res?.status === 'pending') {
    if (!homeMeta.translating.includes(promptHash)) homeMeta.translating.push(promptHash)
    scheduleTranslationPoll(14)
  }
  return res
}
async function loadReviewsData(rerender = true) {
  if (!state?.reviewAPI) return
  try {
    const res = await fetch('/api/reviews', { signal: AbortSignal.timeout(7000) })
    if (!res.ok) return
    const data = await res.json()
    const nextMembers = data.members ? { ...defaultMembers, ...data.members } : reviewsMembers
    const map = new Map()
    for (const g of data.games || []) {
      const allRows = [...(g.reviews || []), ...(g.history || [])]
      const comments = allRows
        .filter((r) => r && typeof r.comment === 'string' && r.comment.trim())
        .sort((a, b) => (a.updated || 0) - (b.updated || 0))
      const playByReviewer = new Map()
      let totalMs = 0
      let longestMs = 0
      const players = new Set()
      for (const r of allRows) {
        if (!r || r.kind !== 'play') continue
        const ms = Number(r.durationMs) || 0
        players.add(r.reviewer)
        totalMs += ms
        if (ms > longestMs) longestMs = ms
        playByReviewer.set(r.reviewer, (playByReviewer.get(r.reviewer) || 0) + ms)
      }
      for (const person of g.stats?.people || []) {
        if (!person?.reviewer) continue
        if (person.durationMs > (playByReviewer.get(person.reviewer) || 0))
          playByReviewer.set(person.reviewer, person.durationMs)
        if (person.segments > 0 || person.durationMs > 0) players.add(person.reviewer)
      }
      if ((g.stats?.durationMs || 0) > totalMs) totalMs = g.stats.durationMs
      if ((g.stats?.longestMs || 0) > longestMs) longestMs = g.stats.longestMs
      map.set(g.id, {
        comments,
        stats: g.stats || null,
        version: g.version,
        playByReviewer: Object.fromEntries(playByReviewer),
        playersCount: players.size,
        totalDurationMs: totalMs,
        longestMs,
      })
    }
    const prevSig = JSON.stringify([reviewsMembers, [...reviewsByGame]])
    const nextSig = JSON.stringify([nextMembers, [...map]])
    reviewsMembers = nextMembers
    reviewsByGame = map
    syncWhoSelectors()
    if (rerender && prevSig !== nextSig && !current) renderGames()
    if (current && turn) renderPlayerReviews(turn)
    if ($('#commentsDialog')?.open && activeCommentGameId) {
      const target = state.projects.find((x) => x.id === activeCommentGameId)
      if (target) renderCommentsDialog(target)
    }
  } catch {}
}
async function saveTranslation(promptHash, zh) {
  const res = await callHomeMeta('POST', '/api/home-meta/translation', { promptHash, zh })
  if (res.zh) homeMeta.translations[promptHash] = res.zh
  else delete homeMeta.translations[promptHash]
  return res
}
function metaOf(p) {
  return (p && homeMeta.items?.[p.id]) || null
}
function gameMode(p) {
  const m = metaOf(p)
  if (m?.mode === 'multiplayer' || m?.mode === 'singleplayer') return m.mode
  if (/改成联机|联机游戏|多人联机|同一个世界里/.test(p?.text || '')) return 'multiplayer'
  return 'singleplayer'
}
function isMultiplayer(p) {
  return gameMode(p) === 'multiplayer'
}
// One-time snapshot of verified services. Ports are assigned by each game.
const cardLanPorts = {
  '0042': 8042, '0043': 4343, '0044': 4400, '0047': 8047, '0048': 8048, '0049': 8049,
  '0052': 8052, '0053': 5300, '0054': 8054, '0055': 5055, '0056': 8056, '0057': 5757,
  '0058': 5858, '0059': 8059, '0071': 8071, '0072': 7272, '0073': 8073, '0074': 8074,
  '0082': 8082, '0084': 8084, '0086': 8686,
}
function cardLanLink(p) {
  const port = cardLanPorts[p.id]
  if (!port || !state.lanUrl) return ''
  const url = new URL(state.lanUrl)
  url.port = port
  const address = esc(url.origin)
  return '<div class="cardLan"><a href="' + address + '/" target="_blank" rel="noopener noreferrer" title="打开联机游戏">' +
    address + '</a>' + btn('copy', '复制联机网址', 'copyLan') + '</div>'
}
function gameTitle(p) {
  const m = metaOf(p)
  if (m?.title) return m.title
  if (p?.forkedFrom && state?.projects) {
    const parent = state.projects.find((x) => x.id === p.forkedFrom)
    const pTitle = parent && metaOf(parent)?.title
    if (pTitle) return isMultiplayer(p) && !isMultiplayer(parent) && !pTitle.includes('联机') ? pTitle + '（联机版）' : pTitle
  }
  if (active(p)) return '新作 #' + p.id
  if (p?.status === 'error') return '待处理作品 #' + p.id
  return '游戏 #' + p.id
}
function hasRefVideo(p) {
  return !!(p?.asset || p?.filename)
}
function videoKey(p) {
  if (!hasRefVideo(p)) return ''
  const m = metaOf(p)
  if (m?.videoHash) return 'h:' + m.videoHash
  if (p.filename) return 'f:' + p.filename
  return 'p:' + p.id
}
function promptHashOf(p) {
  return metaOf(p)?.promptHash || ''
}
function promptKey(p) {
  const h = promptHashOf(p)
  if (h) return 'h:' + h
  const norm = (p.text || '').replace(/\s+/g, ' ').trim()
  return norm ? 't:' + norm : ''
}
function promptZh(p) {
  const h = promptHashOf(p)
  return (h && homeMeta.translations?.[h]) || ''
}
function isEnglishPrompt(text) {
  const s = String(text || '').trim()
  if (s.length < 40) return false
  const latin = (s.match(/[A-Za-z]/g) || []).length
  const cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length
  return latin > 40 && cjk < latin * 0.15
}
function favoritesFor(p) {
  const m = metaOf(p)
  if (m && Array.isArray(m.favorites)) {
    if (m.favorites.length) return m.favorites
    if (m.legacyFavorite || p.favorite) return [{ reviewer: '__legacy__', name: '已收藏', legacy: true }]
    return []
  }
  return p?.favorite ? [{ reviewer: '__legacy__', name: '已收藏', legacy: true }] : []
}
function isFavoritedAny(p) {
  return favoritesFor(p).length > 0
}
function isFavoritedByMe(p) {
  const favs = favoritesFor(p)
  if (!favs.length) return false
  if (!homeMetaAvailable()) return !!p?.favorite
  const me = currentIdentity().reviewer
  return favs.some((f) => f.reviewer === me)
}
function cleanVideoFilename(name) {
  const base = String(name || '').replace(/\.[^.]+$/, '').trim()
  if (!base || /^(?:\d{1,5}|reference|file_v\d+.*|飞书\d+.*|\d{8}[-_]\d+.*)$/i.test(base)) return ''
  return base.length > 22 ? base.slice(0, 22) + '…' : base
}
function videoHashOf(p) {
  return metaOf(p)?.videoHash || ''
}
function videoDisplayName(p) {
  const m = metaOf(p)
  const h = m?.videoHash || ''
  if (h && homeMeta.videoNames?.[h]) return homeMeta.videoNames[h]
  if (m?.videoName) return m.videoName
  return cleanVideoFilename(p?.filename) || '参考视频'
}
function videoShortName(p) {
  const full = videoDisplayName(p)
  if (!full || full === '参考视频') return ''
  const main = full.split(/[\/（(]/)[0].trim()
  return main.length > 7 ? main.slice(0, 7) + '…' : main
}
function liveProgressOf(p) {
  return (metaOf(p)?.liveProgress || '').trim()
}
function turnCountOf(p) {
  const n = Number(metaOf(p)?.turnCount) || 0
  return n || (p?.version > 1 ? p.version : 1)
}
function forkPromptOf(p) {
  return (metaOf(p)?.forkPrompt || '').trim()
}
function forkSplitIndexOf(p) {
  return Number(metaOf(p)?.forkSplitIndex) || 0
}
function lineageRootId(id) {
  if (!state?.projects) return id
  const byId = new Map(state.projects.map((x) => [x.id, x]))
  let cur = id
  const seen = new Set()
  while (cur && !seen.has(cur)) {
    seen.add(cur)
    const node = byId.get(cur)
    if (!node?.forkedFrom || !byId.has(node.forkedFrom)) break
    cur = node.forkedFrom
  }
  return cur
}
function lineageFamilyIds(id) {
  if (!state?.projects) return [id]
  const root = lineageRootId(id)
  const childrenMap = new Map()
  for (const p of state.projects) {
    if (!p.forkedFrom) continue
    if (!childrenMap.has(p.forkedFrom)) childrenMap.set(p.forkedFrom, [])
    childrenMap.get(p.forkedFrom).push(p.id)
  }
  const out = []
  const seen = new Set()
  function walk(cur) {
    if (!cur || seen.has(cur)) return
    seen.add(cur)
    out.push(cur)
    const kids = (childrenMap.get(cur) || []).slice().sort((a, b) => Number(a) - Number(b))
    for (const k of kids) walk(k)
  }
  walk(root)
  return out
}
function branchCountOf(id) {
  if (!state?.projects) return 0
  return state.projects.filter((x) => x.forkedFrom === id).length
}
function hasLineageOrVersions(p) {
  if (!p) return false
  return !!(p.forkedFrom || branchCountOf(p.id) > 0 || p.version > 1 || turnCountOf(p) > 1)
}
function formatPlayDuration(ms) {
  const sec = Math.round((Number(ms) || 0) / 1000)
  if (sec <= 0) return ''
  if (sec < 60) return sec + ' 秒'
  const min = sec / 60
  if (min < 60) return (min >= 10 ? Math.round(min) : min.toFixed(1).replace(/\.0$/, '')) + ' 分钟'
  return (min / 60).toFixed(1).replace(/\.0$/, '') + ' 小时'
}
function formatCompactPlay(ms) {
  const sec = Math.round((Number(ms) || 0) / 1000)
  if (sec <= 0) return ''
  if (sec < 60) return sec + 's'
  const min = sec / 60
  if (min < 60) return (min >= 10 ? Math.round(min) : min.toFixed(1).replace(/\.0$/, '')) + 'm'
  return (min / 60).toFixed(1).replace(/\.0$/, '') + 'h'
}
function reviewInfoFor(p) {
  return reviewsByGame.get(p?.id) || { comments: [], stats: null, playByReviewer: {}, playersCount: 0, totalDurationMs: 0, longestMs: 0 }
}
function commentsFor(p) {
  const list = reviewInfoFor(p).comments || []
  return commentSortAsc ? list : [...list].reverse()
}
function playTimeOfReviewer(p, reviewer) {
  return reviewInfoFor(p).playByReviewer?.[reviewer] || 0
}
function renderSteamCommentItem(c, p) {
  const cname = c.name || '试玩者'
  const initial = [...cname][0] || '评'
  const isTeam = c.internal === true || Object.hasOwn(allMembers(), c.reviewer)
  const playedMs = playTimeOfReviewer(p, c.reviewer)
  const playedText = formatPlayDuration(playedMs)
  return (
    '<div class="sc-item">' +
    '<span class="sc-avatar' + (isTeam ? '' : ' guest') + '">' + esc(initial) + '</span>' +
    '<div class="sc-item-main">' +
    '<div class="sc-item-head">' +
    '<strong>' + esc(cname) + '</strong>' +
    '<span class="sc-role ' + (isTeam ? 'team' : 'guest') + '">' + (isTeam ? '核心团队' : '外部试玩') + '</span>' +
    (playedText
      ? '<span class="sc-playtime" title="该评论者在本作的累计试玩时长">⏱ 已玩 ' + esc(playedText) + '</span>'
      : '<span class="sc-playtime none">⏱ 未计入时长</span>') +
    '<span>v' + esc(c.version || p.version) + '</span>' +
    '<span>' + esc(formatTime(c.updated)) + '</span>' +
    '</div>' +
    '<div class="sc-item-text">' + esc(c.comment) + '</div>' +
    '</div></div>'
  )
}
function renderSteamStatsBar(p) {
  const info = reviewInfoFor(p)
  if (!info.playersCount && !info.totalDurationMs) return ''
  const parts = []
  if (info.playersCount) parts.push('🎮 ' + info.playersCount + ' 人试玩')
  if (info.totalDurationMs) parts.push('累计 ' + formatPlayDuration(info.totalDurationMs))
  if (info.longestMs) parts.push('最长单次 ' + formatPlayDuration(info.longestMs))
  return '<div class="sc-statsBar">' + parts.map((s) => '<span>' + esc(s) + '</span>').join('<span>·</span>') + '</div>'
}
function videoGroupStats(projects) {
  const groups = new Map()
  for (const p of projects) {
    const key = videoKey(p)
    if (!key) continue
    if (!groups.has(key)) groups.set(key, { key, hash: videoHashOf(p), ids: [], names: new Set(), sample: p })
    const g = groups.get(key)
    g.ids.push(p.id)
    if (p.filename) g.names.add(p.filename)
    if (!g.hash && videoHashOf(p)) g.hash = videoHashOf(p)
  }
  for (const g of groups.values()) {
    const vName = videoDisplayName(g.sample)
    if (vName && vName !== '参考视频') {
      g.label = vName
    } else {
      const names = [...g.names].filter(Boolean)
      const shortNames = names.map((n) => (n.length > 24 ? n.slice(0, 12) + '…' + n.slice(-8) : n))
      g.label = shortNames.slice(0, 2).join(' / ') || '参考视频 #' + g.sample.id
    }
  }
  return groups
}
function promptGroupStats(projects) {
  const groups = new Map()
  for (const p of projects) {
    const key = promptKey(p)
    if (!key) continue
    if (!groups.has(key)) groups.set(key, { key, ids: [], sample: p })
    groups.get(key).ids.push(p.id)
  }
  for (const g of groups.values()) {
    const zh = promptZh(g.sample)
    const src = (zh || g.sample.text || '').replace(/\s+/g, ' ').trim()
    g.label = src.length > 42 ? src.slice(0, 42) + '…' : src || '相同提示词'
  }
  return groups
}
function filterByVideo(p) {
  const k = videoKey(p)
  if (!k) return
  for (const [fkey, f] of [...filters]) if (f.type === 'video') filters.delete(fkey)
  addFilter('video', k)
}
function filterByPrompt(p) {
  const k = promptKey(p)
  if (!k) return
  for (const [fkey, f] of [...filters]) if (f.type === 'prompt') filters.delete(fkey)
  addFilter('prompt', k)
}
// Old services serve fresh static files but have no tag endpoint yet.
function legacyLabels(p) {
  const labels = []
  if (p.model) labels.push('模型:' + p.model)
  if (p.effort) labels.push('推理:' + p.effort)
  if (p.device) labels.push('来源:' + p.device)
  if (p.created) labels.push('日期:' + new Date(p.created).toLocaleDateString('sv-SE'))
  return labels
}
function batchLabel(p) {
  return p.batchFirst ? '批次 #' + p.batchFirst : ''
}
function labelsFor(p, type) {
  if (type === 'batch') return [batchLabel(p)].filter(Boolean)
  if (type === 'video') return [videoKey(p)].filter(Boolean)
  if (type === 'prompt') return [promptKey(p)].filter(Boolean)
  if (type === 'lineage') return [lineageRootId(p.id)]
  return p[type] || []
}
function addFilter(type, value) {
  filters.set(JSON.stringify([type, value]), { type, value })
  renderGames()
}
function hasActiveFilters() {
  return !!(
    filters.size ||
    searchQuery.trim() ||
    quickFilters.multiplayer ||
    quickFilters.singleplayer ||
    quickFilters.video ||
    quickFilters.comments ||
    quickFilters.myStar
  )
}
function matchesSearch(p) {
  const q = searchQuery.trim().toLowerCase()
  if (!q) return true
  const tokens = q.split(/\s+/).filter(Boolean)
  const hay = [
    p.id,
    String(Number(p.id)),
    gameTitle(p),
    videoDisplayName(p),
    isMultiplayer(p) ? '联机 多人 multiplayer' : '单人 单机 singleplayer',
    p.text || '',
    promptZh(p),
    p.filename || '',
    ...(p.tags || []),
    ...(p.autoTags || []),
    ...commentsFor(p).map((c) => (c.name || '') + ' ' + (c.comment || '')),
    ...favoritesFor(p).map((f) => f.name || ''),
  ]
    .join('\n')
    .toLowerCase()
  return tokens.every((tk) => hay.includes(tk))
}
function matchesLabels(p) {
  if (quickFilters.multiplayer && !isMultiplayer(p)) return false
  if (quickFilters.singleplayer && isMultiplayer(p)) return false
  if (quickFilters.video && !hasRefVideo(p)) return false
  if (quickFilters.comments && !commentsFor(p).length) return false
  if (quickFilters.myStar && !isFavoritedByMe(p)) return false
  if (!matchesSearch(p)) return false
  for (const { type, value } of filters.values())
    if (!labelsFor(p, type).includes(value)) return false
  return true
}
function renderFilters() {
  $('#tagTools').hidden = !state.projects.length
  $('#byBatch').disabled = $('#byCustom').disabled = !state.tagAPI
  syncWhoSelectors()
  const vStats = videoGroupStats(state.projects)
  const pStats = promptGroupStats(state.projects)

  // Quick pills state
  for (const btnEl of document.querySelectorAll('#quickPills [data-quick]')) {
    btnEl.classList.toggle('active', !!quickFilters[btnEl.dataset.quick])
  }
  $('#clearSearch').hidden = !searchQuery

  // Video group quick filter selector
  const vSel = $('#videoFilter')
  if (vSel) {
    const vList = [...vStats.values()].sort((a, b) => b.ids.length - a.ids.length || Number(b.sample.id) - Number(a.sample.id))
    vSel.hidden = !vList.length
    const vOpts = ['<option value="">按参考视频筛选</option>']
    for (const g of vList) {
      const key = JSON.stringify(['video', g.key])
      vOpts.push(
        '<option value="' + esc(g.key) + '"' + (filters.has(key) ? ' disabled' : '') + '>' +
        esc(g.label) + ' (' + g.ids.length + ' 款)</option>',
      )
    }
    const vHtml = vOpts.join('')
    if (vSel.lastOptions !== vHtml) {
      vSel.innerHTML = vHtml
      vSel.lastOptions = vHtml
    }
  }

  const selector = $('#tagFilter')
  const options = ['<option value="">按标签筛选</option>']
  for (const [type, name] of [['tags', '自定义标签'], ['autoTags', '自动标签'], ['batch', '提交批次']]) {
    const counts = new Map()
    for (const p of state.projects)
      for (const value of labelsFor(p, type)) counts.set(value, (counts.get(value) || 0) + 1)
    if (!counts.size) continue
    options.push('<optgroup label="' + name + '">')
    for (const [value, n] of counts) {
      const key = JSON.stringify([type, value])
      options.push('<option value="' + esc(key) + '"' + (filters.has(key) ? ' disabled' : '') +
        '>' + esc(value) + ' (' + n + ')</option>')
    }
    options.push('</optgroup>')
  }
  const html = options.join('')
  if (selector.lastOptions !== html) {
    selector.innerHTML = html
    selector.lastOptions = html
  }
  $('#activeTags').replaceChildren()
  for (const [key, { type, value }] of filters) {
    const chip = document.createElement('button')
    chip.className = 'tagChip ' + type
    let text = value
    if (type === 'video') text = '参考视频: ' + (vStats.get(value)?.label || value)
    else if (type === 'prompt') text = '同提示词: ' + (pStats.get(value)?.label || value)
    else if (type === 'lineage') {
      const rootP = state.projects.find((x) => x.id === value)
      text = '血缘对照: #' + value + (rootP ? ' ' + gameTitle(rootP) : '')
    }
    chip.title = '移除筛选 ' + text
    chip.textContent = text + ' ×'
    chip.onclick = () => {
      filters.delete(key)
      renderGames()
    }
    $('#activeTags').append(chip)
    if (type === 'autoTags' && value.startsWith('分支来源:')) {
      const rootId = value.slice('分支来源:'.length)
      const rootP = state.projects.find((x) => x.id === rootId)
      const addRoot = document.createElement('button')
      addRoot.className = 'tagChip lineageChip'
      addRoot.textContent = '+ 加入原版 #' + rootId + (rootP ? ' ' + gameTitle(rootP) : '') + ' 一起对照'
      addRoot.onclick = () => {
        filters.delete(key)
        addFilter('lineage', lineageRootId(rootId))
      }
      $('#activeTags').append(addRoot)
      const treeBtn = document.createElement('button')
      treeBtn.className = 'tagChip lineageChip'
      treeBtn.textContent = '查看血缘树 ↗'
      treeBtn.onclick = () => {
        const target = rootP || state.projects.find((x) => x.forkedFrom === rootId)
        if (target) openLineage(target)
      }
      $('#activeTags').append(treeBtn)
    }
  }
  $('#clearTags').hidden = !hasActiveFilters()
  for (const b of document.querySelectorAll('#viewToggle [data-view]')) {
    b.classList.toggle('active', b.dataset.view === viewMode)
  }
}
$('#gameSearch').oninput = (e) => {
  searchQuery = e.target.value
  renderGames()
}
$('#clearSearch').onclick = () => {
  searchQuery = ''
  $('#gameSearch').value = ''
  $('#gameSearch').focus()
  renderGames()
}
$('#quickPills').onclick = (e) => {
  const b = e.target.closest('[data-quick]')
  if (!b) return
  const key = b.dataset.quick
  quickFilters[key] = !quickFilters[key]
  if (key === 'multiplayer' && quickFilters.multiplayer) quickFilters.singleplayer = false
  if (key === 'singleplayer' && quickFilters.singleplayer) quickFilters.multiplayer = false
  renderGames()
}
function bindWhoInput(el) {
  if (!el) return
  el.oninput = () => {
    setSavedIdentityName(el.value, false)
  }
  el.onchange = () => {
    setSavedIdentityName(el.value, true)
    if (!current) renderGames()
    if (current && turn) {
      showStar()
      renderPlayerReviews(turn)
    }
  }
}
bindWhoInput($('#homeWhoInput'))
bindWhoInput($('#prWhoInput'))
bindWhoInput($('#cmWhoInput'))
$('#sortBy').onchange = (e) => {
  sortBy = e.target.value || 'newest'
  renderGames()
}
$('#viewToggle').onclick = (e) => {
  const b = e.target.closest('[data-view]')
  if (!b) return
  viewMode = b.dataset.view
  localStorage.setItem('playdesk.viewMode', viewMode)
  renderGames()
}
$('#videoFilter').onchange = (e) => {
  if (!e.target.value) return
  const val = e.target.value
  e.target.value = ''
  for (const [fkey, f] of [...filters]) if (f.type === 'video') filters.delete(fkey)
  addFilter('video', val)
}
$('#tagFilter').onchange = (e) => {
  if (!e.target.value) return
  const [type, value] = JSON.parse(e.target.value)
  e.target.value = ''
  addFilter(type, value)
}
$('#clearTags').onclick = () => {
  filters.clear()
  quickFilters.multiplayer = quickFilters.singleplayer = quickFilters.video = quickFilters.comments = quickFilters.myStar = false
  searchQuery = ''
  $('#gameSearch').value = ''
  renderGames()
}
$('#groupBy').onchange = () => renderGames()

function groupsOf(games) {
  const by = $('#groupBy').value
  if (by === 'mode') {
    const mp = games.filter(isMultiplayer)
    const sp = games.filter((p) => !isMultiplayer(p))
    const map = new Map()
    if (mp.length) map.set('联机作品', { key: 'multiplayer', kind: '', rawKey: '', label: '联机作品', sample: mp[0], items: mp })
    if (sp.length) map.set('单人作品', { key: 'singleplayer', kind: '', rawKey: '', label: '单人作品', sample: sp[0], items: sp })
    return map
  }
  if (by === 'video') {
    const vStats = videoGroupStats(state.projects)
    const buckets = new Map()
    for (const p of games) {
      const k = videoKey(p)
      const label = k ? '参考视频 · ' + (vStats.get(k)?.label || p.filename || '#' + p.id) : '无参考视频'
      const bKey = k || '__none__'
      if (!buckets.has(bKey)) buckets.set(bKey, { key: bKey, kind: k ? 'video' : '', rawKey: k, label, sample: p, items: [] })
      buckets.get(bKey).items.push(p)
    }
    const sorted = [...buckets.values()].sort((a, b) => {
      if (a.key === '__none__') return 1
      if (b.key === '__none__') return -1
      return b.items.length - a.items.length || Number(b.sample.id) - Number(a.sample.id)
    })
    return new Map(sorted.map((g) => [g.label, g]))
  }
  if (by === 'prompt') {
    const pStats = promptGroupStats(state.projects)
    const buckets = new Map()
    for (const p of games) {
      const k = promptKey(p)
      const label = k ? (pStats.get(k)?.label || '相同提示词') : '无文字提示词'
      const bKey = k || '__none__'
      if (!buckets.has(bKey)) buckets.set(bKey, { key: bKey, kind: k ? 'prompt' : '', rawKey: k, label, sample: p, items: [] })
      buckets.get(bKey).items.push(p)
    }
    const sorted = [...buckets.values()].sort((a, b) => {
      if (a.key === '__none__') return 1
      if (b.key === '__none__') return -1
      return b.items.length - a.items.length || Number(b.sample.id) - Number(a.sample.id)
    })
    return new Map(sorted.map((g) => [g.label, g]))
  }
  const groups = new Map()
  for (const p of games) {
    let name = ''
    if (by === 'batch') name = batchLabel(p) || '无批次记录'
    else if (by === 'custom') name = [...p.tags].sort().join(' · ') || '无自定义标签'
    else if (by) name = p.autoTags.find((tag) => tag.startsWith(by + ':')) || '无记录'
    if (!groups.has(name)) groups.set(name, { key: name, kind: '', rawKey: '', label: name, sample: p, items: [] })
    groups.get(name).items.push(p)
  }
  return groups
}
function sortProjects(list) {
  if (sortBy === 'newest') return list
  const copy = [...list]
  if (sortBy === 'stars')
    return copy.sort((a, b) => favoritesFor(b).length - favoritesFor(a).length || Number(b.id) - Number(a.id))
  if (sortBy === 'comments')
    return copy.sort((a, b) => reviewInfoFor(b).comments.length - reviewInfoFor(a).comments.length || Number(b.id) - Number(a.id))
  if (sortBy === 'playtime')
    return copy.sort((a, b) => reviewInfoFor(b).totalDurationMs - reviewInfoFor(a).totalDurationMs || Number(b.id) - Number(a.id))
  if (sortBy === 'players')
    return copy.sort((a, b) => reviewInfoFor(b).playersCount - reviewInfoFor(a).playersCount || reviewInfoFor(b).totalDurationMs - reviewInfoFor(a).totalDurationMs || Number(b.id) - Number(a.id))
  return copy
}
function visible() {
  const games = sortProjects(state.projects.filter((p) => tests[tab](p) && matchesLabels(p)))
  return [...groupsOf(games).values()].flatMap((g) => g.items)
}
function cardTags(p) {
  if (!p.tags?.length) return ''
  const shown = p.tags.slice(0, 2)
  const chips = shown.map((value) =>
    '<button class="tagChip tags" data-act="filter" data-type="tags" title="筛选标签：' +
    esc(value) + '">' + esc(value) + '</button>').join('')
  const extra = p.tags.length > 2 ? '<button class="tagChip moreTag" data-act="tags" title="查看全部 ' + p.tags.length + ' 个标签">+' + (p.tags.length - 2) + '</button>' : ''
  return '<div class="card-tags compact">' + chips + extra + '</div>'
}
$('#closeTags').onclick = () => $('#tagEditor').close()
function editTags(p) {
  const dialog = $('#tagEditor'), save = $('#saveTags')
  $('#tagTitle').textContent = p.id + ' · 标签'
  const labels = [...p.autoTags, batchLabel(p)].filter(Boolean)
  $('#autoLabels').innerHTML = labels.map((value) => '<span class="tagChip">' + esc(value) + '</span>').join('')
  $('#tagText').value = p.tags.join('\n')
  $('#tagText').hidden = $('label[for=tagText]').hidden = save.hidden = !state.tagAPI
  $('#tagHint').textContent = state.tagAPI
    ? '每行一个，最多 32 个。清空后保存即可删除全部自定义标签。'
    : '当前服务仅展示自动标签，日期按浏览器时区显示。自定义标签请使用 Mac CLI 管理。'
  save.onclick = async () => {
    const tags = $('#tagText').value.split('\n').map((s) => s.trim()).filter(Boolean)
    save.disabled = true
    try {
      await api(p.id + '/tags', { tags, expected: p.tags })
      dialog.close()
      await refresh()
    } catch (error) {
      toast(error.message)
    } finally {
      save.disabled = false
    }
  }
  dialog.showModal()
}
let picking = false,
  forkBusy = false,
  forkParents = [],
  forkRows = [],
  forkToken
const picked = new Set()
const forkDialog = $('#forkDialog')
function selectForks(on) {
  picking = on
  picked.clear()
  renderGames()
}
$('#forkMany').onclick = () => selectForks(!picking)
$('#cancelPick').onclick = () => selectForks(false)
$('#pickVisible').onclick = () => {
  const ids = visible()
    .filter((p) => p.canFork)
    .map((p) => p.id)
  const clear = ids.every((id) => picked.has(id))
  for (const id of ids) clear ? picked.delete(id) : picked.add(id)
  renderGames()
}
$('#forkPicked').onclick = () => openFork(state.projects.filter((p) => picked.has(p.id)))
function openFork(parents) {
  if (!parents.length || parents.some((p) => !p.canFork)) return toast('请选择已完成且有原会话的游戏')
  forkParents = parents
  const models = {}
  for (const p of parents) {
    if (models[p.provider]) continue
    const m = model(p.model) || state.models.find((x) => x.provider === p.provider)
    if (!m) return toast('当前无法使用原版的模型服务')
    models[p.provider] = option(m.id, p.effort)
  }
  forkRows = [{ text: '', models }]
  $('#forkSources').innerHTML = parents
    .map((p) => '<span title="' + esc(p.text.split('\n')[0]) + '">' + provider(p.provider) + p.id + '</span>')
    .join('')
  $('#forkTitle').textContent = 'Fork · ' + parents.length + ' 款原版'
  forkDialog.showModal()
  renderForkRows(0)
}
function updateForkCount() {
  forkToken = batchId()
  const n = forkRows.filter((row) => row.text.trim()).length
  $('#forkMath').textContent = forkParents.length + ' × ' + n
  $('#forkSubmit').textContent = n ? '生成 ' + n * forkParents.length + ' 个分支' : '生成分支'
  $('#forkSubmit').disabled = !n || forkBusy
}
function renderForkRows(focus) {
  const box = $('#forkRows')
  box.replaceChildren()
  forkRows.forEach((row, i) => {
    const el = document.createElement('div')
    el.className = 'forkRow'
    el.innerHTML =
      '<span class="task-index">' +
      String(i + 1).padStart(2, '0') +
      '</span><textarea rows="1" aria-label="分支消息 ' +
      (i + 1) +
      '" placeholder="填写第二轮消息…"></textarea>' +
      '<div class="forkModels"></div>' +
      btn('close', '移除此行', 'remove')
    box.append(el)
    const input = el.querySelector('textarea')
    input.value = row.text
    input.oninput = () => {
      row.text = input.value
      grow(input)
      updateForkCount()
    }
    input.onpaste = (e) => {
      const lines = e.clipboardData
        .getData('text/plain')
        .split(/\r\n?|\n/)
        .filter((s) => s.trim())
      if (lines.length < 2) return
      e.preventDefault()
      lines[0] = input.value.slice(0, input.selectionStart) + lines[0]
      lines[lines.length - 1] += input.value.slice(input.selectionEnd)
      forkRows.splice(i, 1, ...lines.map((text) => ({ text, models: structuredClone(row.models) })))
      renderForkRows(i + lines.length - 1)
    }
    input.onkeydown = (e) => {
      if (e.key !== 'Enter' || e.isComposing || e.metaKey || e.ctrlKey || e.shiftKey) return
      e.preventDefault()
      forkRows.splice(i + 1, 0, { text: '', models: structuredClone(row.models) })
      renderForkRows(i + 1)
    }
    for (const [kind, opts] of Object.entries(row.models)) {
      const node = document.createElement('div')
      el.querySelector('.forkModels').append(node)
      picker(node, opts, updateForkCount, kind)
    }
    const remove = el.querySelector('[data-act="remove"]')
    remove.disabled = forkRows.length === 1
    remove.onclick = () => {
      forkRows.splice(i, 1)
      renderForkRows(Math.min(i, forkRows.length - 1))
    }
    grow(input)
  })
  updateForkCount()
  box.children[focus]?.querySelector('textarea').focus()
}
$('#forkAdd').onclick = () => {
  forkRows.push({ text: '', models: structuredClone(forkRows.at(-1).models) })
  renderForkRows(forkRows.length - 1)
}
$('#forkClose').onclick = () => forkDialog.close()
forkDialog.oncancel = (e) => {
  if (forkBusy) e.preventDefault()
}
$('#forkSubmit').onclick = async () => {
  const rows = forkRows.filter((r) => r.text.trim())
  if (forkBusy || !rows.length) return
  const parents = forkParents.map(({ id, version }) => ({ id, version }))
  forkBusy = forkDialog.inert = true
  const label = $('#forkSubmit').textContent
  $('#forkSubmit').textContent = '正在创建…'
  try {
    const { ids } = await api('fork', { token: forkToken, parents, rows })
    forkDialog.close()
    picking = false
    picked.clear()
    tab = 'all'
    filters.clear()
    toast('已创建 ' + ids.length + ' 个分支')
    await refresh()
  } catch (e) {
    toast(e.message)
  } finally {
    forkBusy = forkDialog.inert = false
    $('#forkSubmit').textContent = label
  }
}
function renderGames() {
  renderFilters()
  const filtered = state.projects.filter(matchesLabels)
  const games = sortProjects(filtered.filter(tests[tab]))
  const vStats = videoGroupStats(state.projects)
  const pStats = promptGroupStats(state.projects)
  $('#count').textContent = hasActiveFilters() ? filtered.length + ' / ' + state.projects.length : state.projects.length
  $('#tabs').innerHTML = Object.entries(tabs)
    .map(([id, name]) => {
      const n = filtered.filter(tests[id]).length
      return (
        '<button class="' +
        (tab === id ? 'selected' : '') +
        '" data-tab="' +
        id +
        '">' +
        (id === 'star' ? icon('star') : '') +
        name +
        (id !== 'all' && n ? ' <small>' + n + '</small>' : '') +
        '</button>'
      )
    })
    .join('')
  $('#playall').disabled = !games.some(playable)
  $('#forkMany').hidden = picking || !state.projects.some(p => p.canFork)
  $('#forkBar').hidden = !picking
  $('#games').classList.toggle('picking', picking)
  if (picking) {
    for (const id of picked) if (!state.projects.some(p => p.id === id && p.canFork)) picked.delete(id)
    $('#pickedTotal').textContent = '已选 ' + picked.size + ' 款'
    $('#forkPicked').disabled = !picked.size
    const selectable = games.filter(p => p.canFork)
    $('#pickVisible').disabled = !selectable.length
    $('#pickVisible').textContent = selectable.length && selectable.every(p => picked.has(p.id)) ? '取消全选' : '全选当前'
  }
  const reviewLink = $('#reviewLink')
  if (reviewLink && state.reviewAPI) {
    const ids = games.map(p => p.id)
    reviewLink.hidden = !state.projects.length
    $('#findReview').hidden = false
    reviewLink.href = '/reviews' + (ids.length && (hasActiveFilters() || tab !== 'all') ? '?ids=' + ids.join(',') : '')
  }
  const list = $('#games')
  if (!games.length) {
    const tips = {
      all: ['还没有游戏', '写下第一个想法，或拖入参考素材'],
      new: ['没有待试玩的游戏', '新游戏做好后会出现在这里'],
      working: ['没有正在制作的游戏', '在上方添加新任务'],
      star: ['还没有收藏', '点击游戏旁边的星标，留住喜欢的作品'],
    }
    if (hasActiveFilters()) tips[tab] = ['没有匹配的游戏', '试试清空搜索关键词或移除筛选条件']
    list.innerHTML =
      '<div class="empty"><img alt="" src="/scene.svg"><b>' +
      tips[tab][0] +
      '</b><p>' +
      tips[tab][1] +
      '</p></div>'
    return
  }
  list.innerHTML = [...groupsOf(games)].map(([, grp]) => {
    const { label: group, items, kind, sample } = grp
    let headHtml = ''
    if (group) {
      headHtml = '<div class="groupHeader"><h3 class="groupTitle">' + esc(group) + ' · ' + items.length + '</h3>'
      if (kind === 'video' && sample) {
        headHtml +=
          '<button type="button" class="groupBtn" data-group-act="video" data-sample="' + sample.id + '">' +
          icon('film') + '查看参考视频</button>' +
          '<button type="button" class="groupBtn" data-group-act="sameVideo" data-sample="' + sample.id + '">只看这组</button>' +
          (homeMetaAvailable() && videoHashOf(sample)
            ? '<button type="button" class="groupBtn" data-group-act="renameVideo" data-sample="' + sample.id + '">' +
              icon('edit') + '重命名视频</button>'
            : '')
      } else if (kind === 'prompt' && sample) {
        headHtml +=
          '<button type="button" class="groupBtn" data-group-act="inspect" data-sample="' + sample.id + '">' +
          icon('doc') + '查看提示词</button>' +
          '<button type="button" class="groupBtn" data-group-act="samePrompt" data-sample="' + sample.id + '">只看这组</button>'
      }
      headHtml += '</div>'
    }
    return (
      headHtml +
      '<div class="grid' + (viewMode === 'list' ? ' list-view' : '') + '">' + items
        .map((p) => {
          const gTitle = gameTitle(p)
          const firstPrompt = (p.text || '').split('\n').map((s) => s.trim()).find(Boolean) || ''
          const zh = promptZh(p)
          const isEn = isEnglishPrompt(p.text)
          const pHash = promptHashOf(p)
          const isTranslating = !!(pHash && (homeMeta.translating || []).includes(pHash))
          const hue = (Number(p.id) * 47) % 360
          const favs = favoritesFor(p)
          const hasAnyFav = favs.length > 0
          const myFav = isFavoritedByMe(p)
          const favNames = favs.map((f) => f.name).join('、')
          const hasLegacyOnly = favs.length === 1 && favs[0].legacy
          const favCoverText = hasLegacyOnly ? '已收藏' : favs.length === 1 ? favs[0].name : favs.length + '人收藏'
          const mp = isMultiplayer(p)
          const revInfo = reviewInfoFor(p)
          const comments = commentsFor(p)
          const isExpanded = expandedComments.has(p.id)
          const draftComment = commentDrafts.get(p.id) || ''
          const idInfo = currentIdentity()
          const hasVid = hasRefVideo(p)
          const vName = hasVid ? videoDisplayName(p) : ''
          const vShort = hasVid ? videoShortName(p) : ''
          const vKey = videoKey(p)
          const vCount = vKey ? (vStats.get(vKey)?.ids.length || 0) : 0
          const pKey = promptKey(p)
          const pCount = pKey ? (pStats.get(pKey)?.ids.length || 0) : 0
          const parentObj = p.forkedFrom ? state.projects.find((x) => x.id === p.forkedFrom) : null
          const parentName = parentObj ? gameTitle(parentObj) : ''
          const childCount = branchCountOf(p.id)
          const turns = turnCountOf(p)
          const showLineage = hasLineageOrVersions(p)
          const lineageText = childCount
            ? '⑂' + childCount + (p.version > 1 ? '·v' + p.version : '')
            : p.version > 1
              ? 'v' + p.version
              : turns > 1
                ? turns + '轮'
                : p.forkedFrom
                  ? '血缘'
                  : ''
          const guidance = recoveryInfo(p)
          // A delayed home-meta snapshot must not override a current recovery or queue phase.
          const liveText = active(p) ? guidance?.progress || guidance?.label || liveProgressOf(p) ||
            (p.status === 'working' ? '正在生成中…' : statuses[p.status]) : ''
          const liveStripHtml = active(p)
            ? '<button type="button" class="liveProgressBar" data-act="play" title="' +
              esc(liveText || '点击查看详细制作对话') + '">' +
              '<span class="liveDot"></span><span class="liveText nowrap">' +
              esc(liveText) +
              '</span></button>'
            : p.problem
              ? '<div class="liveProgressBar error" title="' + esc(p.problem) + '"><span class="liveText nowrap">' + esc(p.problem) + '</span></div>'
              : ''
          const heatText = revInfo.playersCount
            ? revInfo.playersCount + '人' + (revInfo.totalDurationMs ? '·' + formatCompactPlay(revInfo.totalDurationMs) : '')
            : ''
          const dateLabel = p.created ? new Date(p.created).toLocaleDateString('sv-SE') : ''
          let socialCommentsHtml = ''
          if (state.reviewAPI) {
            if (isExpanded) {
              const threadHtml = comments.length
                ? comments.map((c) => renderSteamCommentItem(c, p)).join('')
                : '<div class="sc-empty">还没有试玩评论，玩完后欢迎来写第一条</div>'
              const composerHtml = playable(p)
                ? '<div class="sc-composer-role">当前署名：' + esc(idInfo.filled ? idInfo.name : '未填名字（可在上方输入）') + '</div>' +
                  '<div class="sc-composer">' +
                  '<input type="text" class="sc-input" data-comment-input="' + p.id + '" value="' + esc(draftComment) +
                  '" placeholder="写下试玩感受或建议（回车发送）…" maxlength="4000" />' +
                  '<button type="button" class="sc-send" data-act="sendComment">发送</button>' +
                  '</div>'
                : '<div class="sc-hint">作品制作完成后即可发表评论</div>'
              socialCommentsHtml =
                '<div class="socialComments expanded">' +
                '<div class="sc-bar">' +
                '<div class="sc-bar-left">' +
                '<button type="button" class="sc-toggle hasComments" data-act="toggleComments">' +
                icon('comment') + '收起 (' + comments.length + ') ▴</button>' +
                (comments.length > 1
                  ? '<button type="button" class="sc-sortBtn" data-act="toggleCommentOrder" title="切换评论时间顺序">' +
                    (commentSortAsc ? '正序 ↕' : '最新 ↕') + '</button>'
                  : '') +
                '</div>' +
                '<div class="sc-bar-right">' +
                '<a class="sc-extLink sc-open" href="/reviews?id=' + p.id + '" target="_blank" rel="noopener noreferrer">对比 ↗</a>' +
                '</div></div>' +
                renderSteamStatsBar(p) +
                '<div class="sc-feed">' + threadHtml + '</div>' +
                composerHtml +
                '</div>'
            } else if (comments.length) {
              const previewRows = comments.slice(0, 2)
              socialCommentsHtml =
                '<div class="socialComments">' +
                '<button type="button" class="sc-preview" data-act="toggleComments" title="按时间顺序展开全部评论、游玩时长并回复">' +
                previewRows
                  .map((c) => {
                    const pt = formatCompactPlay(playTimeOfReviewer(p, c.reviewer))
                    return (
                      '<div class="card-comment-row"><strong>' + esc(c.name || '试玩者') + '</strong>' +
                      (pt ? '<span class="sc-preview-meta">玩' + esc(pt) + '</span>' : '') +
                      esc(c.comment) + '</div>'
                    )
                  })
                  .join('') +
                '<span class="card-comment-more">' +
                (comments.length > 2 ? '展开 ' + comments.length + ' 条评论 ▾' : '展开 / 回复 ▾') +
                '</span></button></div>'
            } else {
              socialCommentsHtml =
                '<div class="socialComments">' +
                '<div class="sc-bar">' +
                '<button type="button" class="sc-toggle" data-act="toggleComments">' +
                icon('comment') + '写评论</button>' +
                '</div></div>'
            }
          }
          const promptTitle = '查看提示词' + (zh ? '（附自动中文译文）' : isTranslating ? '（正在自动翻译）' : '') +
            (pCount > 1 ? ' · 同提示词共 ' + pCount + ' 款' : '') + (firstPrompt ? '\n' + firstPrompt.slice(0, 140) : '')
          const videoTitle = '查看参考视频：' + vName + (vCount > 1 ? '（同视频共 ' + vCount + ' 款）' : '') +
            (p.filename ? '\n原文件：' + p.filename : '')
          const tagTip = (p.tags?.length ? '标签：' + p.tags.join('、') : '管理标签') +
            (dateLabel ? ' · 创建于 ' + dateLabel : '') + (p.device ? ' · 设备 ' + p.device : '')
          return (
            '<article class="card' + (picked.has(p.id) ? ' picked' : '') + (hasAnyFav ? ' isFavorited' : '') + '" data-id="' +
            p.id +
            '">' +
            (p.forkedFrom ? '<button class="forkSource" data-act="branches" title="Fork 自 #' + p.forkedFrom +
              (parentName ? ' ' + esc(parentName) : '') + ' · 点击查看同源分支">' + icon('fork') + p.forkedFrom +
              (parentName ? ' ' + esc(parentName.slice(0, 7)) : '') + '</button>' : '') +
            '<button class="cover" ' + (picking ? 'data-act="pick" aria-pressed="' + picked.has(p.id) + '" ' +
              (p.canFork ? '' : 'disabled ') + 'aria-label="选择 ' : 'data-act="play" aria-label="试玩 ') +
            p.id +
            '" style="--tile:hsl(' +
            hue +
            ' 56% 94%);--hue:' +
            hue +
            'deg">' +
            (p.screenshot
              ? '<img class="shot" alt="" src="/api/' + p.id + '/cover?v=' + p.screenshot + '" loading="lazy">'
              : '<img class="ghost" alt="" src="/mark.svg">') +
            '<span class="serial">' +
            p.id +
            '</span>' +
            (p.device
              ? '<span class="device subtleDevice" title="提交设备 ' + esc(p.device) + '">' + icon('monitor') + esc(p.device) + '</span>'
              : '') +
            badge(p, guidance) +
            (hasAnyFav && !picking
              ? '<span class="favCoverBadge" title="已收藏：' + esc(favNames) + '">' + icon('star') + esc(favCoverText) + '</span>'
              : '') +
            (picking && p.canFork ? '<span class="pickMark">' + (picked.has(p.id) ? '✓' : '') + '</span>' : '') +
            '<span class="overlay">' +
            icon(playable(p) ? 'play' : 'chat') +
            '<span class="overlayLabel">' + (playable(p) ? '试玩' : '详情') + '</span>' +
            '</span></button>' +
            '<div class="card-body">' +
            '<div class="summary">' +
            '<div class="titleWrap">' +
            '<button class="cardTitle nowrap" data-act="play" title="#' + p.id + ' ' + esc(gTitle) +
            (dateLabel ? ' · ' + dateLabel : '') + '">' +
            esc(gTitle) +
            '</button>' +
            (homeMetaAvailable() ? btn('edit', '修改作品名称', 'rename', 'renameBtn hoverReveal') : '') +
            '</div>' +
            '<button type="button" class="starBtn' + (myFav ? ' liked' : hasAnyFav ? ' hasAny' : '') +
            '" data-act="star" aria-label="收藏" title="' +
            (hasAnyFav ? '已收藏：' + esc(favNames) + '（点击切换「' + esc(idInfo.name) + '」收藏）' : '以「' + esc(idInfo.name) + '」收藏') + '">' +
            icon('star') + (hasAnyFav ? '<span>' + favs.length + '</span>' : '') +
            '</button>' +
            '</div>' +
            '<div class="meta">' +
            '<span class="modeBadge ' + (mp ? 'multiplayer' : 'singleplayer') + '" title="' + (mp ? '多人联机作品' : '单人作品') + '">' +
            icon(mp ? 'users' : 'user') + (mp ? '联机' : '单人') + '</span>' +
            (heatText ? '<span class="heatPill" title="累计试玩人数与总时长">▶ ' + esc(heatText) + '</span>' : '') +
            (showLineage
              ? '<button type="button" class="lineageMiniBtn" data-act="lineage" title="查看 Fork 血缘树与连续对话版本线">' +
                esc(lineageText) + '</button>'
              : '') +
            '<span class="modelLite" title="' + esc(label(p.model) + ' · ' + cap(p.effort)) + '">' +
            provider(p.provider) + label(p.model) + '</span>' +
            '</div>' +
            cardLanLink(p) +
            liveStripHtml +
            cardTags(p) +
            (guidance?.hint ? '<small class="recoveryHint">' + esc(guidance.hint) + '</small>' : '') +
            '<div class="actions">' +
            (playable(p)
              ? '<button data-act="play" class="outline playCta">' + icon('play') + '试玩</button>'
              : '') +
            '<button type="button" data-act="inspect" class="iconPill inspectPrompt" aria-label="查看提示词" title="' +
            esc(promptTitle) + '">' + icon('doc') +
            (zh ? '<i class="miniTag zh">译</i>' : isTranslating ? '<i class="miniTag pending">…</i>' : isEn ? '<i class="miniTag en">EN</i>' : '') +
            (pCount > 1 ? '<span class="miniCount">' + pCount + '</span>' : '') +
            '</button>' +
            (hasVid
              ? '<button type="button" data-act="video" class="iconPill videoIconBtn" aria-label="查看参考视频" title="' +
                esc(videoTitle) + '">' + icon('film') +
                (vShort ? '<span class="vidShort">' + esc(vShort) + '</span>' : '') +
                (vCount > 1 ? '<span class="miniCount">' + vCount + '</span>' : '') +
                '</button>'
              : '') +
            '<span class="spacer"></span>' +
            '<span class="microTools">' +
            (showLineage ? '' : btn('history', '查看对话版本记录', 'lineage', 'microBtn')) +
            (p.canFork ? btn('fork', 'Fork 分支', 'fork', 'microBtn') : '') +
            btn('copy', '再做一版', 'copy', 'microBtn') +
            btn('tag', esc(tagTip), 'tags', 'microBtn') +
            (state.local ? btn('folder', '打开目录', 'folder', 'microBtn') : '') +
            '</span>' +
            '</div>' +
            socialCommentsHtml +
            '</div></article>'
          )
        })
        .join('') +
      '</div>'
    )
  }).join('')
}
function remake(p) {
  if (current) $('#player').close()
  if (composerCollapsed) {
    composerCollapsed = false
    localStorage.setItem('playdesk.composerCollapsed', '0')
    applyComposerCollapse()
  }
  const d = row({
    ...option(p.model, p.effort),
    text: p.text,
    ...(p.filename ? { source: p.id, filename: p.filename } : {}),
  })
  if (drafts.length === 1 && !filled(drafts[0])) drafts[0] = d
  else drafts.push(d)
  renderRows(drafts.length - 1)
  $('#composer').scrollIntoView({ block: 'center', behavior: 'smooth' })
  toast('已复制原始想法和素材，提交时会新建独立游戏')
}
async function star(p) {
  if (homeMetaAvailable()) {
    const idInfo = currentIdentity()
    const nextFav = !isFavoritedByMe(p)
    const res = await callHomeMeta('POST', '/api/home-meta/favorite', {
      id: p.id,
      favorite: nextFav,
      reviewer: idInfo.reviewer,
      nickname: idInfo.nickname,
    })
    const prev = homeMeta.items[p.id] || { title: gameTitle(p), customTitle: '', videoHash: '', promptHash: '' }
    homeMeta.items[p.id] = { ...prev, favorites: res.favorites || [], legacyFavorite: !!res.legacyFavorite }
    if (current === p.id) {
      turn.favorite = isFavoritedAny(turn)
      showStar()
    }
    renderGames()
    return
  }
  const next = await api(p.id + '/star', { favorite: !p.favorite })
  if (current === p.id) {
    turn = next
    showStar()
  }
  await refresh()
}
async function renameVideoPrompt(p) {
  const hash = videoHashOf(p)
  if (!hash || !homeMetaAvailable()) return toast('视频命名服务暂不可用')
  const currentName = videoDisplayName(p)
  const next = window.prompt('给该参考视频起一个清晰名称（清空则恢复默认）：', currentName === '参考视频' ? '' : currentName)
  if (next === null) return
  try {
    const res = await callHomeMeta('POST', '/api/home-meta/video-name', { videoHash: hash, name: next.trim() })
    homeMeta.videoNames ??= {}
    if (res.name) homeMeta.videoNames[hash] = res.name
    else delete homeMeta.videoNames[hash]
    for (const item of Object.values(homeMeta.items || {})) {
      if (item.videoHash === hash) item.videoName = res.name || ''
    }
    renderGames()
    if ($('#videoPreviewDialog')?.open) {
      $('#vpTitle').textContent = '参考视频 · ' + videoDisplayName(p)
    }
    toast('参考视频名称已更新')
  } catch (err) {
    toast(err.message || '保存视频名称失败')
  }
}
async function previewRefVideo(p) {
  const dlg = $('#videoPreviewDialog')
  const stage = $('#vpStage')
  const foot = $('#vpFoot')
  const peersEl = $('#vpPeers')
  const filterBtn = $('#vpFilterSame')
  const renameBtn = $('#vpRename')
  const gTitle = gameTitle(p)
  const vName = videoDisplayName(p)
  const hash = videoHashOf(p)
  $('#vpTitle').textContent = '参考视频 · ' + vName
  $('#vpSub').textContent = '#' + p.id + ' ' + gTitle + (p.filename ? ' · 原文件 ' + p.filename : '')
  if (renameBtn) {
    renameBtn.hidden = !(hash && homeMetaAvailable())
    renameBtn.onclick = () => renameVideoPrompt(p)
  }
  stage.innerHTML = '<div class="vp-msg">正在加载参考视频…</div>'

  const vKey = videoKey(p)
  const peers = vKey ? state.projects.filter((x) => videoKey(x) === vKey) : [p]
  if (peers.length > 1) {
    foot.hidden = false
    peersEl.textContent =
      '共 ' + peers.length + ' 款作品使用同一参考视频：' +
      peers.slice(0, 6).map((x) => '#' + x.id + ' ' + gameTitle(x)).join(' · ') +
      (peers.length > 6 ? ' 等' : '')
    filterBtn.textContent = '筛选这 ' + peers.length + ' 款同视频作品'
    filterBtn.onclick = () => {
      dlg.close()
      filterByVideo(p)
    }
  } else {
    foot.hidden = true
  }

  dlg.showModal()
  try {
    const base = '/api/materials/' + p.id + '/' + p.version + '/'
    const resp = await fetch(base + 'manifest', { mode: 'same-origin', redirect: 'error' })
    if (!resp.ok) throw Error('manifest failed')
    const { items = [] } = await resp.json()
    const main = items.find((it) => it.slot === 'main') || items[0]
    if (!main) throw Error('empty')
    const url = base + main.slot + '/r' + main.rev
    if (!dlg.open) return
    stage.replaceChildren()
    if (main.kind === 'image') {
      const img = document.createElement('img')
      img.src = url
      img.alt = p.filename || '参考图'
      img.style.maxWidth = '100%'
      img.style.maxHeight = '64dvh'
      stage.append(img)
    } else {
      const v = document.createElement('video')
      v.controls = true
      v.playsInline = true
      v.muted = true
      v.autoplay = true
      v.preload = 'auto'
      v.src = url
      v.onerror = () => {
        stage.innerHTML = '<div class="vp-msg">视频播放失败，可能是浏览器不支持此编码格式。</div>'
      }
      stage.append(v)
      v.play().catch(() => {})
    }
  } catch {
    if (!dlg.open) return
    stage.replaceChildren()
    if (media && (p.asset || p.filename)) {
      const clean = media.mountMaterials(stage, p, { mainOnly: true })
      dlg.addEventListener('close', () => clean?.(), { once: true })
    } else {
      stage.innerHTML = '<div class="vp-msg">暂无法读取该参考视频。</div>'
    }
  }
}
function closeVideoPreview() {
  const dlg = $('#videoPreviewDialog')
  const v = dlg?.querySelector('video')
  if (v) {
    v.pause()
    v.removeAttribute('src')
    v.load()
  }
  $('#vpStage').replaceChildren()
}
$('#vpClose').onclick = () => $('#videoPreviewDialog').close()
$('#videoPreviewDialog').addEventListener('close', closeVideoPreview)
$('#videoPreviewDialog').onclick = (e) => {
  if (e.target === $('#videoPreviewDialog')) $('#videoPreviewDialog').close()
}

function formatTime(ms) {
  if (!ms) return ''
  const d = new Date(ms)
  const now = new Date()
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  }
  return d.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' })
}
function renderCommentsDialog(p) {
  const gTitle = gameTitle(p)
  const comments = commentsFor(p)
  $('#cmTitle').textContent = '#' + p.id + ' · ' + gTitle
  $('#cmMeta').textContent = comments.length ? '共 ' + comments.length + ' 条评论' : '暂无评论，欢迎写下第一条试玩感受'
  $('#cmFullLink').href = '/reviews?id=' + p.id
  $('#cmFullLink').hidden = !state.reviewAPI
  const listEl = $('#cmList')
  if (!comments.length) {
    listEl.innerHTML = '<div class="cm-empty">还没有评论，可以在下方直接补充体验反馈。</div>'
  } else {
    listEl.innerHTML = comments
      .map(
        (c) =>
          '<div class="cm-item"><div class="cm-item-meta"><strong>' +
          esc(c.name || '试玩者') +
          '</strong><span>v' +
          esc(c.version || p.version) +
          '</span><span>' +
          esc(formatTime(c.updated)) +
          '</span></div><div class="cm-item-body">' +
          esc(c.comment) +
          '</div></div>',
      )
      .join('')
  }
  const canPost = playable(p) && state.reviewAPI
  $('#cmForm').hidden = !canPost
  $('#cmNotice').textContent = canPost ? '' : '作品就绪后即可发表评论'
  syncWhoSelectors()
}
function openComments(p) {
  activeCommentGameId = p.id
  $('#cmInput').value = ''
  $('#cmNotice').textContent = ''
  renderCommentsDialog(p)
  $('#commentsDialog').showModal()
  loadReviewsData()
}
$('#cmClose').onclick = () => $('#commentsDialog').close()
$('#commentsDialog').onclick = (e) => {
  if (e.target === $('#commentsDialog')) $('#commentsDialog').close()
}
$('#commentsDialog').addEventListener('close', () => {
  activeCommentGameId = null
})
$('#cmForm').onsubmit = async (e) => {
  e.preventDefault()
  const p = state.projects.find((x) => x.id === activeCommentGameId)
  const text = $('#cmInput').value.trim()
  if (!p || !text) {
    $('#cmNotice').textContent = '请先输入评论内容'
    $('#cmInput').focus()
    return
  }
  const idInfo = setSavedIdentityName($('#cmWhoInput')?.value || savedDisplayName(), true)
  if (!idInfo.filled) {
    $('#cmNotice').textContent = '先填一下你的名字吧，浏览器会自动记住'
    $('#cmWhoInput')?.focus()
    return
  }
  const submitBtn = $('#cmSubmit')
  submitBtn.disabled = true
  $('#cmNotice').textContent = '正在发布…'
  try {
    const resp = await fetch('/api/reviews', {
      method: 'POST',
      headers: { 'X-Playdesk': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: batchId().slice(0, 32),
        id: p.id,
        version: p.version,
        reviewer: idInfo.reviewer,
        nickname: idInfo.nickname,
        kind: 'comment',
        comment: text,
      }),
    })
    const json = await resp.json()
    if (!resp.ok) throw Error(json.error || '发布评论失败')
    $('#cmInput').value = ''
    $('#cmNotice').textContent = '已发布'
    await loadReviewsData()
    renderCommentsDialog(p)
    toast('评论已发布')
  } catch (err) {
    $('#cmNotice').textContent = err.message || '发布失败'
  } finally {
    submitBtn.disabled = false
  }
}

function openRename(p) {
  if (!homeMetaAvailable()) return toast('命名服务暂未连接')
  activeRenameGameId = p.id
  $('#rnTitle').textContent = '修改 #' + p.id + ' 作品名称'
  $('#rnInput').value = metaOf(p)?.customTitle || gameTitle(p)
  $('#renameDialog').showModal()
  $('#rnInput').select()
}
$('#rnClose').onclick = () => $('#renameDialog').close()
$('#renameDialog').onclick = (e) => {
  if (e.target === $('#renameDialog')) $('#renameDialog').close()
}
$('#rnReset').onclick = async () => {
  const p = state.projects.find((x) => x.id === activeRenameGameId)
  if (!p) return
  try {
    const res = await callHomeMeta('POST', '/api/home-meta/title', { id: p.id, title: '' })
    const prev = homeMeta.items[p.id] || {}
    homeMeta.items[p.id] = { ...prev, title: res.title, customTitle: '' }
    $('#renameDialog').close()
    renderGames()
    toast('已恢复自动标题：' + res.title)
  } catch (err) {
    toast(err.message || '恢复失败')
  }
}
$('#rnForm').onsubmit = async (e) => {
  e.preventDefault()
  const p = state.projects.find((x) => x.id === activeRenameGameId)
  if (!p) return
  const saveBtn = $('#rnSave')
  saveBtn.disabled = true
  try {
    const res = await callHomeMeta('POST', '/api/home-meta/title', { id: p.id, title: $('#rnInput').value.trim() })
    const prev = homeMeta.items[p.id] || {}
    homeMeta.items[p.id] = { ...prev, title: res.title, customTitle: res.customTitle || '' }
    $('#renameDialog').close()
    renderGames()
    if (current === p.id) $('#ptitle').textContent = gameTitle(p)
    toast('名称已更新')
  } catch (err) {
    toast(err.message || '保存失败')
  } finally {
    saveBtn.disabled = false
  }
}

$('#tabs').onclick = (e) => {
  const button = e.target.closest('[data-tab]')
  if (!button) return
  tab = button.dataset.tab
  renderGames()
}
$('#games').onclick = (e) => {
  const gBtn = e.target.closest('[data-group-act]')
  if (gBtn) {
    const sample = state.projects.find((x) => x.id === gBtn.dataset.sample)
    if (!sample) return
    const gAct = gBtn.dataset.groupAct
    if (gAct === 'video') return previewRefVideo(sample)
    if (gAct === 'sameVideo') return filterByVideo(sample)
    if (gAct === 'renameVideo') return renameVideoPrompt(sample)
    if (gAct === 'inspect') return inspectPrompt(sample)
    if (gAct === 'samePrompt') return filterByPrompt(sample)
    return
  }
  const button = e.target.closest('[data-act]')
  if (!button) return
  const id = button.closest('article').dataset.id,
    p = state.projects.find((x) => x.id === id)
  const action = button.dataset.act
  if (action === 'copyLan') {
    const link = button.closest('.cardLan').querySelector('a')
    const address = link.textContent
    if (navigator.clipboard?.writeText)
      return navigator.clipboard.writeText(address).then(() => toast('联机网址已复制'), () => window.prompt('复制联机网址', address))
    // LAN HTTP pages may not expose the async clipboard API.
    const selection = window.getSelection()
    selection.selectAllChildren(link)
    try {
      if (document.execCommand('copy')) return toast('联机网址已复制')
    } catch {} finally { selection.removeAllRanges() }
    return window.prompt('复制联机网址', address)
  }
  if (action === 'inspect') return inspectPrompt(p)
  if (action === 'video') return previewRefVideo(p)
  if (action === 'sameVideo') return filterByVideo(p)
  if (action === 'samePrompt') return filterByPrompt(p)
  if (action === 'toggleCommentOrder') {
    commentSortAsc = !commentSortAsc
    return renderGames()
  }
  if (action === 'toggleComments') {
    if (expandedComments.has(p.id)) expandedComments.delete(p.id)
    else {
      expandedComments.add(p.id)
      loadReviewsData()
    }
    renderGames()
    if (expandedComments.has(p.id)) {
      const inp = $('#games article[data-id="' + p.id + '"] .sc-input')
      if (inp) inp.focus({ preventScroll: true })
    }
    return
  }
  if (action === 'sendComment') return submitInlineComment(p, button)
  if (action === 'comments') return openComments(p)
  if (action === 'lineage') return openLineage(p)
  if (action === 'rename') return openRename(p)
  if (action === 'pick') {
    if (!p.canFork) return
    picked.has(id) ? picked.delete(id) : picked.add(id)
    return renderGames()
  }
  if (action === 'fork') return openFork([p])
  if (action === 'branches') {
    tab = 'all'
    filters.clear()
    return addFilter('autoTags', '分支来源:' + p.forkedFrom)
  }
  if (action === 'filter') return addFilter(button.dataset.type, button.textContent)
  if (action === 'tags') return editTags(p)
  if (action === 'folder') return api(id + '/folder', {})
  if (action === 'star') return star(p)
  if (action === 'copy') return remake(p)
  const requested = e.isTrusted && action==='play' && playable(p) && !p.played
  openPlayer(id, action === 'chat' || !playable(p), requested ? p.version : null)
}
$('#games').oninput = (e) => {
  const inp = e.target.closest?.('[data-comment-input]')
  if (inp) commentDrafts.set(inp.dataset.commentInput, inp.value)
}
$('#games').onkeydown = (e) => {
  const inp = e.target.closest?.('[data-comment-input]')
  if (!inp || e.key !== 'Enter' || e.isComposing || e.shiftKey) return
  e.preventDefault()
  const card = inp.closest('article')
  const p = state.projects.find((x) => x.id === card?.dataset.id)
  const sendBtn = card?.querySelector('[data-act="sendComment"]')
  if (p) submitInlineComment(p, sendBtn)
}
async function submitInlineComment(p, btnEl) {
  const text = (commentDrafts.get(p.id) || '').trim()
  const card = $('#games article[data-id="' + p.id + '"]')
  const inp = card?.querySelector('.sc-input')
  if (!text) {
    inp?.focus()
    return toast('请先输入评论内容')
  }
  if (!playable(p)) return toast('作品制作完成后即可发表评论')
  const idInfo = setSavedIdentityName($('#homeWhoInput')?.value || savedDisplayName(), true)
  if (!idInfo.filled) {
    $('#homeWhoInput')?.focus()
    return toast('先在顶部填一下你的名字吧，浏览器会自动记住')
  }
  if (btnEl) btnEl.disabled = true
  try {
    const resp = await fetch('/api/reviews', {
      method: 'POST',
      headers: { 'X-Playdesk': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: batchId().slice(0, 32),
        id: p.id,
        version: p.version,
        reviewer: idInfo.reviewer,
        nickname: idInfo.nickname,
        kind: 'comment',
        comment: text,
      }),
    })
    const json = await resp.json()
    if (!resp.ok) throw Error(json.error || '发布评论失败')
    commentDrafts.delete(p.id)
    expandedComments.add(p.id)
    await loadReviewsData(false)
    renderGames()
    toast('评论已发布')
  } catch (err) {
    toast(err.message || '发布评论失败')
  } finally {
    if (btnEl) btnEl.disabled = false
  }
}
$('#playall').onclick = () => openPlayer(visible().find(playable).id, false)
function showStar() {
  const favs = favoritesFor(turn)
  const myFav = isFavoritedByMe(turn)
  const el = $('#pstar')
  el.classList.toggle('liked', myFav)
  el.innerHTML = icon('star') + (favs.length ? '<span>' + favs.length + '</span>' : '')
  el.title = favs.length ? '已收藏：' + favs.map((f) => f.name).join('、') + '  ⌥ S' : '收藏  ⌥ S'
}
function switchAsideTab(next) {
  asideTab = next === 'reviews' ? 'reviews' : 'chat'
  for (const b of document.querySelectorAll('#asideTabs [data-aside-tab]')) {
    const on = b.dataset.asideTab === asideTab
    b.classList.toggle('active', on)
    b.setAttribute('aria-selected', String(on))
  }
  $('#chatPane').hidden = asideTab !== 'chat'
  $('#reviewsPane').hidden = asideTab !== 'reviews'
  if (asideTab === 'reviews' && turn) {
    renderPlayerReviews(turn)
    loadReviewsData()
  }
}
$('#asideTabs').onclick = (e) => {
  const b = e.target.closest('[data-aside-tab]')
  if (b) switchAsideTab(b.dataset.asideTab)
}
function renderPlayerReviews(p) {
  if (!p) return
  const comments = commentsFor(p)
  const countEl = $('#asideRevCount')
  if (countEl) countEl.textContent = comments.length ? '(' + comments.length + ')' : ''
  const link = $('#asideFullReview')
  if (link) {
    link.href = '/reviews?id=' + p.id
    link.hidden = !state?.reviewAPI
  }
  const statsEl = $('#playerReviewStats')
  if (statsEl) statsEl.innerHTML = renderSteamStatsBar(p)
  const listEl = $('#playerReviewList')
  if (listEl) {
    listEl.innerHTML = comments.length
      ? comments.map((c) => renderSteamCommentItem(c, p)).join('')
      : '<div class="cm-empty">还没有试玩评论，体验完欢迎在下方写下第一条感受。</div>'
  }
  const canPost = playable(p) && state?.reviewAPI
  $('#playerReviewForm').hidden = !canPost
  syncWhoSelectors()
}
$('#playerReviewForm').onsubmit = async (e) => {
  e.preventDefault()
  if (!turn || !playable(turn)) return
  const text = $('#prInput').value.trim()
  if (!text) {
    $('#prNotice').textContent = '请先输入评论内容'
    $('#prInput').focus()
    return
  }
  const idInfo = setSavedIdentityName($('#prWhoInput')?.value || savedDisplayName(), true)
  if (!idInfo.filled) {
    $('#prNotice').textContent = '先填一下你的名字吧，浏览器会自动记住'
    $('#prWhoInput')?.focus()
    return
  }
  const btnEl = $('#prSubmit')
  btnEl.disabled = true
  $('#prNotice').textContent = '正在发布…'
  try {
    const resp = await fetch('/api/reviews', {
      method: 'POST',
      headers: { 'X-Playdesk': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: batchId().slice(0, 32),
        id: turn.id,
        version: turn.version,
        reviewer: idInfo.reviewer,
        nickname: idInfo.nickname,
        kind: 'comment',
        comment: text,
      }),
    })
    const json = await resp.json()
    if (!resp.ok) throw Error(json.error || '发布评论失败')
    $('#prInput').value = ''
    $('#prNotice').textContent = '已发布'
    await loadReviewsData(false)
    renderPlayerReviews(turn)
    toast('试玩评论已发布')
  } catch (err) {
    $('#prNotice').textContent = err.message || '发布失败'
  } finally {
    btnEl.disabled = false
  }
}
function updatePlayerLineageBtn(p) {
  const b = $('#plineage')
  if (!b || !p) return
  const fam = lineageFamilyIds(p.id)
  const v = p.version || 0
  const turns = turnCountOf(p)
  const parts = []
  if (v > 0) parts.push('v' + v)
  if (turns > 1) parts.push(turns + '轮对话')
  if (fam.length > 1) parts.push('⑂ ' + fam.length + '作血缘')
  b.hidden = false
  b.textContent = parts.length ? parts.join(' · ') : '版本记录'
  b.onclick = () => openLineage(p)
}
async function fetchProjectDetail(id) {
  const cached = detailCache.get(id)
  const liveItem = state?.projects?.find((x) => x.id === id)
  if (cached && cached.version === liveItem?.version && cached.status === liveItem?.status) return cached
  const data = await api(id)
  detailCache.set(id, data)
  return data
}
function renderLineageTree(rootId, selectedId) {
  const byId = new Map(state.projects.map((x) => [x.id, x]))
  const childrenMap = new Map()
  for (const p of state.projects) {
    if (!p.forkedFrom) continue
    if (!childrenMap.has(p.forkedFrom)) childrenMap.set(p.forkedFrom, [])
    childrenMap.get(p.forkedFrom).push(p.id)
  }
  const rows = []
  const seen = new Set()
  function walk(id, depth) {
    if (!id || seen.has(id) || !byId.has(id)) return
    seen.add(id)
    const p = byId.get(id)
    const fp = forkPromptOf(p)
    const favCount = favoritesFor(p).length
    const cmtCount = commentsFor(p).length
    const turns = turnCountOf(p)
    rows.push(
      '<button type="button" class="ln-node' + (id === selectedId ? ' selected' : '') + '" data-ln-id="' + id +
      '" style="--depth:' + depth + '">' +
      '<div class="ln-node-top">' +
      (depth > 0 ? '<span class="ln-branch-mark">└</span>' : '<span class="ln-root-mark">原版</span>') +
      '<strong class="ln-node-id">#' + id + '</strong>' +
      '<span class="ln-node-title nowrap">' + esc(gameTitle(p)) + '</span>' +
      '<span class="ln-node-ver">v' + (p.version || 0) + (turns > 1 ? '·' + turns + '轮' : '') + '</span>' +
      '</div>' +
      (fp ? '<div class="ln-node-diff nowrap">改：' + esc(fp) + '</div>' : '') +
      '<div class="ln-node-meta">' +
      '<span>' + (isMultiplayer(p) ? '联机' : '单人') + '</span>' +
      '<span>' + esc(recoveryInfo(p)?.label || statuses[p.status] || p.status) + '</span>' +
      (favCount ? '<span>★' + favCount + '</span>' : '') +
      (cmtCount ? '<span>评' + cmtCount + '</span>' : '') +
      '</div></button>',
    )
    const kids = (childrenMap.get(id) || []).slice().sort((a, b) => Number(a) - Number(b))
    for (const k of kids) walk(k, depth + 1)
  }
  walk(rootId, 0)
  $('#lnTree').innerHTML = rows.join('')
  $('#lnTreeCount').textContent = rows.length + ' 款作品'
}
async function renderLineageVersions(id) {
  activeLineageId = id
  const p = state.projects.find((x) => x.id === id)
  if (!p) return
  const rootId = lineageRootId(id)
  renderLineageTree(rootId, id)
  $('#lnVerHeading').textContent = '#' + p.id + ' ' + gameTitle(p) + ' · 版本演变'
  const playBtn = $('#lnPlaySelected')
  const forkBtn = $('#lnForkSelected')
  playBtn.hidden = !playable(p)
  playBtn.onclick = () => {
    $('#lineageDialog').close()
    openPlayer(p.id, false, !p.played ? p.version : null)
  }
  forkBtn.hidden = !p.canFork
  forkBtn.onclick = () => {
    $('#lineageDialog').close()
    openFork([p])
  }
  const box = $('#lnVersions')
  box.innerHTML = '<div class="ln-loading">正在加载连续对话与版本记录…</div>'
  const note = $('#lnVerNote')
  note.textContent = p.version > 1
    ? '本作历经 ' + p.version + ' 次版本构建（连续对话会在同一作品中递增版本演进；如需保留独立可对照版本请使用 Fork）。'
    : '连续对话每次交付都会生成新的游戏版本记录；Fork 分支则生成独立可并排试玩的新作品。'
  try {
    const det = await fetchProjectDetail(id)
    if (activeLineageId !== id) return
    const msgs = det.messages || []
    const rounds = []
    let curRound = null
    for (const m of msgs) {
      if (m.role === 'user') {
        curRound = { user: m, replies: [] }
        rounds.push(curRound)
      } else if (m.role === 'assistant') {
        if (!curRound) {
          curRound = { user: null, replies: [] }
          rounds.push(curRound)
        }
        curRound.replies.push(m)
      }
    }
    if (!rounds.length) {
      box.innerHTML = '<div class="ln-empty">暂无对话记录</div>'
      return
    }
    const splitIdx = p.forkedFrom ? forkSplitIndexOf(p) : 0
    const parentP = p.forkedFrom ? state.projects.find((x) => x.id === p.forkedFrom) : null
    const html = []
    rounds.forEach((r, idx) => {
      const inherited = !!(p.forkedFrom && splitIdx > 0 && idx < splitIdx)
      if (p.forkedFrom && splitIdx > 0 && idx === splitIdx) {
        html.push(
          '<div class="ln-split-line"><span>⑂ 从原版 #' + esc(p.forkedFrom) +
          (parentP ? ' ' + esc(gameTitle(parentP)) : '') + ' 分叉为 #' + esc(p.id) + '</span></div>',
        )
      }
      const uText = (r.user?.text || '').trim()
      const aText = r.replies.map((x) => (x.text || '').trim()).filter(Boolean).join('\n\n')
      const verTag = inherited ? '继承 v' + (idx + 1) : 'v' + (idx + 1)
      const isLatest = idx === rounds.length - 1
      const zhTrans = idx === 0 && isEnglishPrompt(uText) ? promptZh(p) : ''
      html.push(
        '<div class="ln-ver-card' + (inherited ? ' inherited' : '') + (isLatest ? ' latest' : '') + '">' +
        '<div class="ln-ver-head">' +
        '<span class="ln-ver-badge">' + esc(verTag) + (isLatest && p.ready ? ' · 当前可玩' : '') + '</span>' +
        '<span class="ln-ver-role">' + (idx === 0 ? '初始需求' : inherited ? '原版迭代' : '连续对话修改') + '</span>' +
        '</div>' +
        (uText
          ? '<div class="ln-ver-prompt"><strong>需求：</strong>' +
            esc(zhTrans || uText) +
            (zhTrans ? '<details class="ln-raw-en"><summary>查看英文原文</summary><p>' + esc(uText) + '</p></details>' : '') +
            '</div>'
          : '') +
        (aText
          ? '<details class="ln-ver-reply"' + (isLatest ? ' open' : '') + '><summary>AI 改动交付摘要</summary><div class="ln-reply-body">' +
            esc(aText.length > 900 ? aText.slice(0, 900) + '…' : aText) + '</div></details>'
          : '<div class="ln-ver-pending">等待本轮交付…</div>') +
        '</div>',
      )
    })
    box.innerHTML = html.join('')
  } catch (err) {
    box.innerHTML = '<div class="ln-empty">加载对话记录失败：' + esc(err.message || '网络错误') + '</div>'
  }
}
function openLineage(p) {
  if (!p) return
  const rootId = lineageRootId(p.id)
  const rootP = state.projects.find((x) => x.id === rootId) || p
  const fam = lineageFamilyIds(p.id)
  $('#lnTitle').textContent = '血缘与版本追溯 · ' + gameTitle(rootP)
  $('#lnSub').textContent = fam.length > 1
    ? '原版 #' + rootId + ' 共衍生 ' + (fam.length - 1) + ' 个分支'
    : '#' + p.id + ' 的连续对话与版本演变'
  const filterBtn = $('#lnFilterFamily')
  filterBtn.hidden = fam.length <= 1
  filterBtn.textContent = '主页并排对比全家族 (' + fam.length + ' 款)'
  filterBtn.onclick = () => {
    $('#lineageDialog').close()
    if (current) $('#player').close()
    tab = 'all'
    filters.clear()
    addFilter('lineage', rootId)
  }
  $('#lineageDialog').showModal()
  renderLineageVersions(p.id)
}
$('#lnClose').onclick = () => $('#lineageDialog').close()
$('#lineageDialog').onclick = (e) => {
  if (e.target === $('#lineageDialog')) $('#lineageDialog').close()
}
$('#lnTree').onclick = (e) => {
  const node = e.target.closest('[data-ln-id]')
  if (node) renderLineageVersions(node.dataset.lnId)
}
function openPlayer(id, chat, requestedVersion) {
  playlist = visible()
    .filter((p) => playable(p) || p.id === id)
    .map((p) => p.id)
  $('#player').classList.toggle('collapsed', !chat && innerWidth < 820)
  switchAsideTab('chat')
  $('#player').showModal()
  switchTo(id, requestedVersion)
}
function move(delta) {
  const id = playlist[playlist.indexOf(current) + delta]
  if (id) switchTo(id)
}
function stash() {
  if (current) chatDrafts.set(current, { text: $('#question').value, opts: chatOptions })
}
async function switchTo(id, requestedVersion) {
  trialClock?.detach('switch')
  stash()
  current = id
  preview = null
  turn = state.projects.find((x) => x.id === id)
  const index = playlist.indexOf(id)
  $('#prev').disabled = index <= 0
  $('#next').disabled = index >= playlist.length - 1
  $('#position').textContent = index + 1 + '  /  ' + playlist.length
  $('#number').textContent = id
  $('#ptitle').textContent = gameTitle(turn)
  updatePlayerLineageBtn(turn)
  renderPlayerReviews(turn)
  trialControls(turn)
  $('#screen').replaceChildren()
  $('#messages').replaceChildren()
  releaseFeed?.()
  $('#question').value = chatDrafts.get(id)?.text || ''
  showChatFiles()
  chatOptions = chatDrafts.get(id)?.opts || option(turn.model, turn.effort)
  picker($('#chatmodel'), chatOptions)
  await detail(id, requestedVersion)
}
let detailNo = 0
async function detail(id, requestedVersion, automatic=false) {
  const seq = ++detailNo
  const p = await api(id)
  if (current !== id || seq !== detailNo) return
  if (automatic && deskBusy()) return queueDesk()
  if (automatic && JSON.stringify(turn)===JSON.stringify(p)) return
  turn = p
  showStar()
  updatePlayerLineageBtn(p)
  renderPlayerReviews(p)
  const guidance = recoveryInfo(p)
  $('#pstatus').innerHTML = badge(p, guidance)
  trialControls(p)
  const feed = $('#messages')
  const scroll = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 60
  const msgs = [...p.messages]
  if (p.live && active(p)) msgs.push({ role: 'assistant', model: p.model, effort: p.effort, text: p.live })
  if (active(p) && guidance) {
    msgs.push({role:'system',text:guidance.progress && p.problem ? p.problem : guidance.hint})
  } else {
    if (p.problem) msgs.push({role:'system',text:p.problem})
    if (guidance) msgs.push({role:'system',text:guidance.hint})
  }
  if (media) releaseFeed = media.mountMessages(feed, p, msgs, m =>
    m.role === 'user' ? '你' : m.role === 'system' ? '工作台' : (model(m.model)?.name || m.model || '助手') + (m.effort ? ' · ' + cap(m.effort) : ''))
  else feed.innerHTML = msgs
    .map(
      (m) =>
        '<div class="message ' +
        m.role +
        '"><div class="meta">' +
        (m.role === 'user' ? '你' : m.role === 'system' ? '工作台' : label(m.model) + ' · ' + cap(m.effort)) +
        '</div><p>' +
        esc(m.text) +
        (m.file ? '<br>' + esc(m.file) : '') +
        '</p></div>',
    )
    .join('')
  if (scroll) feed.scrollTop = feed.scrollHeight
  const busy = active(p)
  $('#send').disabled = busy || submitting
  const delivery = p.status === 'working' && p.provider === 'claude' && !p.live
    ? (p.sent ? '已发送，等待回复' : '正在连接')
    : ''
  $('#jobline').innerHTML = busy
    ? (guidance ? badge(p, guidance) : delivery || badge(p)) +
      (p.status === 'stopping' ? '' : '<button data-act="stop">停止本轮</button>')
    : ['error', 'halted'].includes(p.status)
      ? badge(p) + (guidance?.blocked && p.provider==='claude' ? ' 请先核对原会话' : '<button data-act="resume">继续制作</button>')
      : ''
  const canPlay=playable(p)
  $('#reload').disabled=!canPlay
  if (preview) trialClock?.pause(!canPlay || preview.version!==p.version)
  if (canPlay && preview && preview.version !== p.version) {
    $('#jobline').innerHTML = '有新版本<button data-act="reload">刷新试玩</button>'
  }
  if (!preview && !$('#screen iframe')) {
    if (canPlay && $('#screen .pendingGame')) {
      $('#full').disabled = true
      $('#screen .pendingGame').textContent = '#'+p.id+' 已就绪'
      const open=document.createElement('button')
      open.className='outline'
      open.textContent='开始试玩'
      open.onclick=()=>mount(turn)
      $('#screen .pendingGame').append(open)
    } else await mount(p, requestedVersion)
  }
  return p
}
let trialClock
const trialLink = document.createElement('a')
trialLink.textContent = '评价 ↗'
trialLink.className = 'bare'
trialLink.target = '_blank'
trialLink.rel = 'noopener noreferrer'
trialLink.title = '查看本批次、选择试玩身份和评论。身份自选，称呼与时长在同一局域网可见。'
const trialWho = document.createElement('select')
trialWho.setAttribute('aria-label','试玩身份')
trialWho.title = '身份自选，试玩时长对局域网可见'
trialWho.style.cssText = 'width:auto;max-width:86px;font-size:13px;padding:4px'
trialWho.onchange = () => {
  trialClock?.end('identity')
  const members = allMembers()
  const val = trialWho.value
  if (Object.hasOwn(members, val)) setSavedIdentityName(members[val], true)
  else {
    localStorage.setItem('playdesk.review.who', val)
    syncWhoSelectors()
  }
  if (current && turn) showStar()
}
$('#pstatus').after(trialWho,trialLink)
function trialControls(p) {
  if (!p) return
  trialLink.href = '/reviews?id='+p.id
  trialLink.hidden = !state.reviewAPI
  trialLink.textContent = playable(p) ? '评价 ↗' : '进度 ↗'
  trialWho.hidden = !playable(p)
  if (!trialLink.hidden && innerWidth<740) trialWho.hidden = true
}
async function trialTransport(tools) {
  const send = state.activityAPI ? tools.post : await tools.connect()
  trialClock ??= tools.recorder(send, row=>{
    if (!row) toast('试玩时段待联网同步')
  },running=>{
    deskPlaying=running
    if (!running) scheduleDesk()
  })
  return send
}
// Only a trusted library click can mark this build. Keep the verified iframe:
// the original /play response is never navigated to or used for time tracking.
function markOnOpen(p,frame,seq) {
  let loaded=false, bound=false, attempted=false
  const currentFrame=()=>seq===mountNo && current===p.id && frame.isConnected &&
    !document.hidden && $('#player').open && playable(turn) && turn.version===p.version
  async function mark() {
    if (attempted || !loaded || !bound || !currentFrame()) return
    attempted=true
    try {
      const latest=await api(p.id)
      if (currentFrame() && latest.id===p.id && !latest.played && playable(latest) && latest.version===p.version)
        await api(p.id+'/play',{})
    } catch {
      if (currentFrame()) toast('未确认已玩标记，试玩可继续')
    }
  }
  frame.addEventListener('load',()=>{ loaded=true; mark() },{once:true})
  return ()=>{ bound=true; mark() }
}
async function timedPreview(p,res,frame,seq,requestedVersion) {
  const tools = await import('/reviews.js')
  const send = await trialTransport(tools)
  const guest = tools.guestId()
  const info = state.activityAPI && res ? res : await send({id:p.id,version:p.version,desk:true},'/play')
  if (seq!==mountNo || current!==p.id) return
  const members = info.members || state.reviewMembers || {jieyu:'杰宇',tanhui:'坛辉',member3:'庆彬'}
  trialWho.replaceChildren()
  for (const [value,name] of Object.entries(members)) trialWho.add(new Option(name,value))
  const savedNick = (tools.pref('nick') || '').trim()
  trialWho.add(new Option(savedNick || '其他试玩',guest))
  const selected = tools.pref('who')
  trialWho.value = Object.hasOwn(members,selected) ? selected : guest
  const url = tools.trialURL(p,info)
  url.searchParams.set('v',p.version)
  if (!state.activityAPI || !res) url.searchParams.set('desk','1')
  const onBound = !res && requestedVersion===p.version && !p.played ? markOnOpen(p,frame,seq) : null
  trialClock.attach(frame,p,url,()=>({
    reviewer:trialWho.value,nickname:trialWho.value===guest ? tools.pref('nick') || '' : '',
  }),shortcut,()=>{ if (seq===mountNo) { clearTimeout(previewTimeout); $('#screen .previewHint')?.remove(); onBound?.() } })
  clearTimeout(previewTimeout)
  previewTimeout=setTimeout(()=>{
    if (seq!==mountNo || !frame.isConnected) return
    const msg=document.createElement('span')
    msg.className='previewHint'
    msg.textContent='未收到预览响应，请检查端口 '+url.port+' 的局域网访问，或点击重玩。'
    $('#screen').append(msg)
  },8500)
}
window.addEventListener('storage',e=>{
  if (e.key!=='playdesk.review.who') return
  syncWhoSelectors()
  if (!current && state) renderGames()
  if (!Array.from(trialWho.options).some(o=>o.value===e.newValue)) return
  trialClock?.end('identity')
  trialWho.value=e.newValue
})

let mountNo = 0, previewTimeout
async function mount(p, requestedVersion) {
  trialClock?.detach('reload')
  const seq = ++mountNo
  $('#reload').disabled = $('#full').disabled = !playable(p)
  if (!playable(p)) {
    const guidance = recoveryInfo(p)
    $('#screen').innerHTML = '<img width="210" alt="" src="/scene.svg"><div class="pendingGame">' + badge(p, guidance) +
      (guidance?.hint ? '<p>' + esc(guidance.hint) + '</p>' : '') + '</div>'
    return
  }
  // Use the read-only review preview on both generations of Playdesk for this build.
  const reviewOnly = p.id==='0039' && p.version===1 && p.status==='ready'
  let res
  try { if (!reviewOnly) res=await api(p.id + '/play', {}) }
  catch(e) {
    if (current===p.id && seq===mountNo) $('#screen').textContent='打开失败，'+e.message+'。请点击重玩。'
    return
  }
  if (current !== p.id || seq !== mountNo) return
  preview = { ...res, version: p.version }
  const frame = document.createElement('iframe')
  frame.title = '试玩 ' + p.id
  frame.allow = 'autoplay; fullscreen; gamepad'
  if (p.status==='ready' && (reviewOnly || state.activityAPI || location.port==='4317')) {
    try { await timedPreview(p,res,frame,seq,requestedVersion) }
    catch {
      if (reviewOnly) {
        if (current===p.id && seq===mountNo) $('#screen').textContent='0039 兼容预览暂不可用，请点击重玩。'
        return
      }
      if (current===p.id && seq===mountNo) toast('记录服务暂不可用，本次仅试玩')
    }
  }
  if (current!==p.id || seq!==mountNo) return
  if (!frame.hasAttribute('src')) frame.src = res.origin + '/?v=' + p.version
  $('#screen').replaceChildren(frame)
}
$('#addmedia').onclick = () => {
  $('#chatfile').value = ''
  $('#chatfile').click()
}
$('#chatfile').onchange = e => attachChat(mediaFiles(e.target.files))
function showChatFiles() {
  clearMedia(chatMedia)
  const box = $('#chatclips')
  box.replaceChildren()
  const files = chatFiles.get(current) || []
  files.forEach(({ file }, i) => {
    const el = document.createElement('div')
    el.className = 'attachment'
    const host = document.createElement('div')
    host.className = 'pk-compact'
    el.innerHTML = '<button type="button" aria-label="移除素材">' + icon('close') + '</button>'
    el.querySelector('button').onclick = () => {
      files.splice(i, 1)
      showChatFiles()
    }
    el.prepend(host)
    box.append(el)
    if (media) {
      chatMedia.push(media.mountFiles(host,[file]))
      if (!state.materialAPI && !videoOnly(file)) previewNotice(host)
    }
    else host.textContent = file.name
  })
}
function attachChat(videos) {
  if (!current || submitting) return
  const files = chatFiles.get(current) || []
  files.push(...videos.map((file) => ({ file })))
  chatFiles.set(current, files)
  showChatFiles()
}
$('#question').onpaste = (e) => pasteVideo(e, attachChat)
async function send() {
  if (!current || active(turn) || submitting) return
  const text = $('#question').value.trim(),
    id = current
  const attachments = chatFiles.get(id) || []
  if (!text && !attachments.length) {
    $('#question').focus()
    return
  }
  if (previewOnly(attachments.map(a=>a.file))) return
  submitting = true
  $('#send').disabled = true
  const selected = { ...chatOptions }
  try {
    const videos = []
    for (const attachment of attachments) {
      if (!attachment.clip) attachment.clip = (await api('clip', {}, attachment.file)).clip
      videos.push({ clip: attachment.clip, filename: attachment.file.name })
    }
    await api(id + '/chat', { text, ...selected, videos })
    if (!text) toast('素材已保存，未向模型发送消息')
    chatFiles.delete(id)
    if (current === id) {
      if ($('#question').value.trim() === text) $('#question').value = ''
      showChatFiles()
    } else chatDrafts.delete(id)
  } finally {
    submitting = false
    if (current) await detail(current)
  }
}
$('#jobline').onclick = async (e) => {
  const action = e.target.dataset.act
  if (!action) return
  if (action === 'reload') return $('#reload').click()
  await api(current + '/' + action, {})
  if (current) detail(current)
}
$('#send').onclick = send
$('#copy').onclick = () => remake(turn)
$('#pfolder').onclick = () => api(current + '/folder', {})
$('#pstar').onclick = () => star(turn)
$('#prev').onclick = () => move(-1)
$('#next').onclick = () => move(1)
$('#back').onclick = () => $('#player').close()
$('#player').onclose = () => {
  trialClock?.detach('return')
  mountNo++
  stash()
  current = null
  $('#screen').replaceChildren()
  preview = null
  refresh()
}
$('#player').addEventListener('close', () => {
  releaseFeed?.()
  clearMedia(chatMedia)
})
$('#togglechat').onclick = () => $('#player').classList.toggle('collapsed')
$('#full').onclick = () =>
  document.fullscreenElement ? document.exitFullscreen() : $('#screen').requestFullscreen()
$('#reload').onclick = () => {
  if (playable(turn)) {
    $('#jobline').querySelector('[data-act=reload]')?.parentElement.replaceChildren()
    mount(turn)
  }
}
function shortcut(code) {
  if (document.querySelector('.pk-view[open],.materialHost iframe.expanded')) return
  if (!current) return
  if (code === 'ArrowLeft') move(-1)
  if (code === 'ArrowRight') move(1)
  if (code === 'KeyR') $('#reload').click()
  if (code === 'KeyS') $('#pstar').click()
  if (code === 'Escape' && !document.fullscreenElement) $('#player').close()
}
window.addEventListener('message', (e) => {
  if (
    e.origin === preview?.origin &&
    e.source === $('#screen iframe')?.contentWindow &&
    e.data?.playdesk === preview?.tag
  )
    shortcut(e.data.code)
})
window.onkeydown = (e) => {
  if (e.isComposing || deskComposing) return
  if (e.target.closest?.('#prInput')) {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault()
      $('#prSubmit')?.click()
    }
    return
  }
  if (e.target.closest?.('#findReview,#gameSearch,.sc-input,#homeWhoInput,#prWhoInput,#cmWhoInput')) return
  if (document.querySelector('.pk-view[open],.promptSheet[open],#videoPreviewDialog[open],#commentsDialog[open],#renameDialog[open],#lineageDialog[open],#libraryDialog[open],.materialHost iframe.expanded')) return
  if (forkDialog.open) {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault()
      $('#forkSubmit').click()
    }
    return
  }
  if (picking && !current && e.key === 'Escape') return selectForks(false)
  if ($('#prefs').open || $('#tagEditor').open) return
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
    e.preventDefault()
    current ? send() : submit()
  } else if (current && e.altKey && ['ArrowLeft', 'ArrowRight', 'KeyR', 'KeyS'].includes(e.code)) {
    e.preventDefault()
    shortcut(e.code)
  }
}
let first = true
async function refresh(changed = [], automatic=false) {
  const seq = ++issued
  const next = await api('state')
  if (first && (next.reviewAPI || next.recoveryAPI)) {
    try { describeRecovery = (await import('/reviews.js')).recoveryInfo || describeRecovery } catch {}
  }
  if (seq !== issued) return
  if (automatic && deskBusy()) return queueDesk(true)
  const old = state
  if (automatic && JSON.stringify(old)===JSON.stringify(next)) return
  state = next
  for (const p of state.projects) {
    p.tags ??= []
    p.autoTags ??= legacyLabels(p)
  }
  $('#batchLabels').hidden = !state.tagAPI
  showNetwork()
  if (first) {
    first = false
    if (Object.keys(localStorage).some(k=>k.startsWith('playdesk.exit.')))
      import('/reviews.js').then(trialTransport).catch(()=>toast('试玩时段待联网同步'))
    await enableMaterials()
    const preferred = state.models.find((m) => m.preferred) || state.models[0]
    defaults = JSON.parse(localStorage.getItem(prefsKey) || 'null')
    drafts = JSON.parse(localStorage.getItem('playdesk.drafts') || '[]')
    // Migrate the previous default and empty rows once per browser. Leave work in progress intact.
    const preset = preferred.id + '/' + preferred.default
    if (localStorage.getItem('playdesk.preset') !== preset) {
      defaults = option(preferred.id)
      for (const draft of drafts) if (!filled(draft)) Object.assign(draft, defaults)
      localStorage.setItem(prefsKey, JSON.stringify(defaults))
      localStorage.setItem('playdesk.preset', preset)
    }
    if (!model(defaults?.model)) defaults = option(preferred.id)
    if (!drafts.length) drafts.push(row())
    renderRows()
  }
  await Promise.allSettled([
    state.homeMetaAPI ? loadHomeMeta(false) : null,
    state.reviewAPI ? loadReviewsData(false) : null,
  ])
  if (!state.homeMetaAPI) loadHomeMeta(true)
  for (const key of ['claude', 'codex']) {
    const el = $('#' + key)
    el.classList.toggle('up', state.status[key])
    el.title = state.status[key] ? '本机接口可用' : '暂未连接'
  }
  if (old) {
    const newReady = state.projects.filter(
      (p) => p.ready && p.version > (old.projects.find((x) => x.id === p.id)?.version ?? p.version),
    )
    if (newReady.length)
      toast(
        (newReady.length > 4 ? newReady.length + ' 款游戏' : newReady.map((p) => p.id).join('、')) +
          ' 已更新，可以试玩',
      )
  }
  if (!current) {
    const focus=document.activeElement
    const article=focus?.closest('#games article')
    const tabId=focus?.dataset.tab
    const cardId=article?.dataset.id
    const before=article?.getBoundingClientRect().top
    renderGames()
    if (cardId) {
      const card=$('#games article[data-id="'+cardId+'"]')
      const button=Array.from(card?.querySelectorAll('button') || []).find(b=>b.dataset.act===focus.dataset.act && b.title===focus.title)
      button?.focus({preventScroll:true})
      if (button) window.scrollBy(0,card.getBoundingClientRect().top-before)
    } else if (tabId) $('#tabs [data-tab="'+tabId+'"]')?.focus({preventScroll:true})
  } else {
    const card = state.projects.find((p) => p.id === current)
    if (!changed.length || changed.includes(current) || card?.status !== turn?.status || card?.version !== turn?.version)
      await detail(current,undefined,automatic)
  }
}
// While the player is open, only its own updates matter. Closing already reloads the library.
let deskPlaying=false, deskComposing=false, editDeadline=0
let deskPending=false, deskFull=false, deskTimer, deskFetching=false
function deskBusy() {
  const el=document.activeElement
  return document.hidden || deskPlaying || deskComposing || performance.now()<editDeadline ||
    el?.matches?.('#gameSearch,.sc-input,#prInput,#homeWhoInput,#prWhoInput,#cmWhoInput') ||
    (el?.matches('textarea,input[type=text],input[type=search]') && el.selectionStart!==el.selectionEnd) ||
    submitting || uploading || forkBusy ||
    !!document.querySelector('.pk-view[open],.promptSheet[open],#videoPreviewDialog[open],#commentsDialog[open],#renameDialog[open],#lineageDialog[open],#libraryDialog[open],.materialHost iframe.expanded') ||
    [...document.querySelectorAll('video,audio')].some(m=>!m.paused && !m.ended)
}
function scheduleDesk() {
  if (!deskPending || deskTimer || deskFetching || deskPlaying || deskComposing || document.hidden) return
  deskTimer=setTimeout(()=>{
    const idle=window.requestIdleCallback || (fn=>setTimeout(fn,32))
    idle(async()=>{
      deskTimer=null
      if (!deskPending) return
      if (deskBusy()) {
        document.querySelector('dialog.pk-view[open]')?.addEventListener('close',scheduleDesk,{once:true})
        if (performance.now()<editDeadline || uploading || submitting || forkBusy) scheduleDesk()
        return
      }
      deskPending=false
      const full=deskFull
      deskFull=false
      deskFetching=true
      try {
        if (current && !full) await detail(current,undefined,true)
        else await refresh([],true)
      } finally {
        deskFetching=false
        scheduleDesk()
      }
    },{timeout:1000})
  },Math.max(450,editDeadline-performance.now()))
}
function queueDesk(full=false) { deskPending=true; deskFull ||= full; scheduleDesk() }
document.addEventListener('compositionstart',()=>{ deskComposing=true })
document.addEventListener('compositionend',()=>{ deskComposing=false; editDeadline=performance.now()+1500; scheduleDesk() })
document.addEventListener('input',e=>{
  if (e.target.matches('textarea,input')) editDeadline=performance.now()+1500
})
document.addEventListener('focusout',()=>{ editDeadline=0; scheduleDesk() })
for (const event of ['pause','ended','close','selectionchange']) document.addEventListener(event,scheduleDesk,true)
const events = new EventSource('/api/events')
events.onmessage = (e) => {
  if (first) return refresh()
  const changed=JSON.parse(e.data)
  if (!changed.length || changed.includes('network') || changed.includes('availability')) return queueDesk(true)
  if (current && changed.length && !changed.includes(current)) return
  queueDesk()
}
document.addEventListener('visibilitychange',()=>{
  if (!document.hidden && state) queueDesk()
})
events.onerror = () => toast('工作台连接中断，正在重连…')
window.addEventListener('resize', () => document.querySelectorAll('.row-input textarea, #forkDialog[open] textarea').forEach(grow))


// === Video Material Library UI ===
let libCache = null
let libTargetRow = 0
let libBatchFilter = ''
let libPreviewItem = null
let filmMenuRow = null

function fmtDur(sec) {
  const s = Math.round(Number(sec) || 0)
  if (!s) return ''
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0')
}

function closeFilmMenu() {
  const menu = $('#filmMenu')
  if (menu) menu.hidden = true
  filmMenuRow = null
}

function openFilmMenu(i, anchor) {
  const menu = $('#filmMenu')
  if (!menu) return choose(i)
  if (!menu.hidden && filmMenuRow === i) return closeFilmMenu()
  filmMenuRow = i
  const countEl = $('#filmLibCount')
  if (countEl) countEl.textContent = libCache ? libCache.items.length + ' 条' : ''
  menu.hidden = false
  const rect = anchor.getBoundingClientRect()
  const mw = menu.offsetWidth || 184
  const mh = menu.offsetHeight || 86
  const left = Math.max(8, Math.min(window.innerWidth - mw - 8, rect.right - mw))
  const top = rect.bottom + mh + 10 < window.innerHeight ? rect.bottom + 6 : Math.max(8, rect.top - mh - 6)
  menu.style.left = left + 'px'
  menu.style.top = top + 'px'
}

function mountLibraryRowPreview(host, d) {
  const box = document.createElement('div')
  box.className = 'lib-row-preview'
  box.innerHTML =
    (d.libraryThumb !== false
      ? '<img class="lib-row-thumb" src="/api/library/thumb/' + encodeURIComponent(d.libraryId) + '" alt="" />'
      : '') +
    '<div class="lib-row-meta"><strong>' +
    esc(d.libraryTitle || d.filename || '素材库视频') +
    '</strong><span>素材库 · 点击试看</span></div>'
  box.onclick = (e) => {
    e.stopPropagation()
    const idx = drafts.indexOf(d)
    openLibraryDialog(idx >= 0 ? idx : 0, d.libraryId)
  }
  host.append(box)
}

async function fetchLibrary(force = false) {
  if (libCache && !force) return libCache
  const data = await api('library')
  libCache = data
  const countEl = $('#filmLibCount')
  if (countEl) countEl.textContent = data.items.length + ' 条'
  return data
}

function hideLibPreview() {
  libPreviewItem = null
  const pv = $('#libPreview')
  const v = $('#libPreviewVideo')
  if (v) {
    v.pause()
    v.removeAttribute('src')
    v.load()
  }
  if (pv) pv.hidden = true
}

function showLibPreview(item) {
  libPreviewItem = item
  const pv = $('#libPreview')
  const v = $('#libPreviewVideo')
  $('#libPreviewTitle').textContent = item.title
  const orientText = item.orientation === 'portrait' ? '竖屏' : '横屏'
  const durText = fmtDur(item.duration)
  $('#libPreviewMeta').textContent = [item.category, orientText, durText, item.batch].filter(Boolean).join(' · ')
  $('#libPreviewSummary').textContent = item.summary || item.filename
  $('#libPreviewUsed').textContent = item.usedCount
    ? '已被用于 ' + item.usedCount + ' 款作品：' + item.usedBy.map((id) => '#' + id).join(' ')
    : '尚未在工作台使用过'
  $('#libPreviewPick').textContent =
    '选用此视频到第 ' + String(libTargetRow + 1).padStart(2, '0') + ' 行'
  pv.hidden = false
  v.src = '/api/library/video/' + encodeURIComponent(item.id)
  v.currentTime = 0
  v.play().catch(() => {})
}

function selectLibraryItem(item) {
  const d = (drafts[libTargetRow] ||= row())
  delete d.file
  delete d.source
  delete d.missingVideo
  delete d.clip
  d.libraryId = item.id
  d.libraryTitle = item.title
  d.libraryThumb = item.hasThumb
  d.filename = item.filename
  hideLibPreview()
  $('#libraryDialog').close()
  renderRows(libTargetRow)
  toast('已从素材库选用 · ' + item.title)
}

function populateLibFilters(data) {
  const catSel = $('#libCategory')
  const prevCat = catSel.value
  const catCounts = new Map()
  for (const it of data.items) catCounts.set(it.category, (catCounts.get(it.category) || 0) + 1)
  catSel.innerHTML =
    '<option value="">全部分类 (' +
    data.items.length +
    ')</option>' +
    data.categories
      .map((c) => '<option value="' + esc(c) + '">' + esc(c) + ' (' + (catCounts.get(c) || 0) + ')</option>')
      .join('')
  catSel.value = data.categories.includes(prevCat) ? prevCat : ''

  const dl = $('#libCategoryOptions')
  if (dl) dl.innerHTML = data.categories.map((c) => '<option value="' + esc(c) + '"></option>').join('')

  const batchCounts = new Map()
  for (const it of data.items) batchCounts.set(it.batch, (batchCounts.get(it.batch) || 0) + 1)
  const batchesEl = $('#libBatches')
  batchesEl.innerHTML =
    '<button type="button" class="lib-batch-btn' +
    (libBatchFilter === '' ? ' active' : '') +
    '" data-batch="">全部 (' +
    data.items.length +
    ')</button>' +
    data.batches
      .map(
        (b) =>
          '<button type="button" class="lib-batch-btn' +
          (libBatchFilter === b ? ' active' : '') +
          '" data-batch="' +
          esc(b) +
          '">' +
          esc(b) +
          ' (' +
          (batchCounts.get(b) || 0) +
          ')</button>',
      )
      .join('')
}

function renderLibraryGrid() {
  if (!libCache) return
  const q = $('#libSearch').value.trim().toLowerCase()
  const cat = $('#libCategory').value
  const orient = $('#libOrient').value
  const unusedOnly = $('#libUnusedOnly').checked
  const currentId = drafts[libTargetRow]?.libraryId
  const list = libCache.items.filter((it) => {
    if (libBatchFilter && it.batch !== libBatchFilter) return false
    if (cat && it.category !== cat) return false
    if (orient && it.orientation !== orient) return false
    if (unusedOnly && it.usedCount > 0) return false
    if (q) {
      const hay = [it.title, it.filename, it.category, it.summary, it.batch, it.region].join(' ').toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })
  $('#libTotalPill').textContent = list.length + ' / ' + libCache.items.length + ' 条'
  const grid = $('#libGrid')
  grid.replaceChildren()
  if (!list.length) {
    grid.innerHTML = '<div class="lib-empty">没有符合当前筛选条件的视频，试试清空搜索词或切换分类。</div>'
    return
  }
  const frag = document.createDocumentFragment()
  for (const it of list) {
    const card = document.createElement('article')
    card.className = 'lib-card' + (currentId === it.id ? ' selected' : '')
    card.dataset.libId = it.id
    const orientText = it.orientation === 'portrait' ? '竖屏' : '横屏'
    const durText = fmtDur(it.duration)
    const usedTitle = it.usedCount ? '已关联作品：' + it.usedBy.map((x) => '#' + x).join(', ') : ''
    card.innerHTML =
      '<div class="lib-thumb-wrap" data-lib-act="preview">' +
      (it.hasThumb
        ? '<img loading="lazy" src="/api/library/thumb/' + encodeURIComponent(it.id) + '" alt="' + esc(it.title) + '" />'
        : '<div class="lib-thumb-fallback">' + icon('film') + '<span>点击试看</span></div>') +
      '<span class="lib-badge-orient">' + orientText + '</span>' +
      (it.usedCount ? '<span class="lib-badge-used" title="' + esc(usedTitle) + '">已用 ' + it.usedCount + ' 次</span>' : '') +
      (durText ? '<span class="lib-badge-dur">' + durText + '</span>' : '') +
      '<div class="lib-play-overlay"><span>' + icon('play') + '试看</span></div>' +
      '</div>' +
      '<div class="lib-card-body">' +
      '<div class="lib-card-title" title="' + esc(it.title) + '">' + esc(it.title) + '</div>' +
      '<div class="lib-card-tags">' +
      '<span class="lib-tag">' + esc(it.category || '3D') + '</span>' +
      (it.usedCount
        ? '<span class="lib-tag lib-tag-used" title="' + esc(usedTitle) + '">' + it.usedBy.slice(0, 2).map((x) => '#' + x).join(' ') + (it.usedBy.length > 2 ? '…' : '') + '</span>'
        : '') +
      '</div>' +
      '<div class="lib-card-summary" title="' + esc(it.summary || it.filename) + '">' + esc(it.summary || it.filename) + '</div>' +
      '<div class="lib-card-foot">' +
      '<button type="button" class="outline" data-lib-act="preview">' + icon('play') + '试看</button>' +
      '<button type="button" class="primary" data-lib-act="pick">' + (currentId === it.id ? '已选中' : '选用') + '</button>' +
      '</div>' +
      '</div>'
    frag.append(card)
  }
  grid.append(frag)
}

async function openLibraryDialog(rowIndex, previewId = null) {
  libTargetRow = rowIndex
  $('#libTargetHint').textContent = '填入第 ' + String(rowIndex + 1).padStart(2, '0') + ' 行'
  $('#libUploadPanel').hidden = true
  hideLibPreview()
  const dlg = $('#libraryDialog')
  if (!dlg.open) dlg.showModal()
  $('#libGrid').innerHTML = '<div class="lib-empty">正在加载素材库…</div>'
  try {
    const data = await fetchLibrary(true)
    populateLibFilters(data)
    renderLibraryGrid()
    if (previewId) {
      const target = data.items.find((x) => x.id === previewId)
      if (target) showLibPreview(target)
    }
  } catch (e) {
    $('#libGrid').innerHTML = '<div class="lib-empty">素材库加载失败：' + esc(e.message) + '</div>'
  }
}

$('#filmMenu').onclick = (e) => {
  const btnEl = e.target.closest('[data-film-opt]')
  if (!btnEl) return
  const opt = btnEl.dataset.filmOpt
  const idx = filmMenuRow ?? 0
  closeFilmMenu()
  if (opt === 'local') choose(idx)
  else if (opt === 'library') {
    if (state && !state.libraryAPI) return toast('素材库代码已部署，等当前制作中任务完成后重启 4317 即可使用；现可先选本地上传')
    openLibraryDialog(idx)
  }
}
document.addEventListener('click', (e) => {
  const menu = $('#filmMenu')
  if (menu && !menu.hidden && !e.target.closest('#filmMenu') && !e.target.closest('[data-act="film"]')) {
    closeFilmMenu()
  }
})
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeFilmMenu()
})
$('#libClose').onclick = () => {
  hideLibPreview()
  $('#libraryDialog').close()
}
$('#libraryDialog').addEventListener('close', hideLibPreview)
$('#libPreviewClose').onclick = hideLibPreview
$('#libPreviewPick').onclick = () => {
  if (libPreviewItem) selectLibraryItem(libPreviewItem)
}
$('#libSearch').oninput = renderLibraryGrid
$('#libCategory').onchange = renderLibraryGrid
$('#libOrient').onchange = renderLibraryGrid
$('#libUnusedOnly').onchange = renderLibraryGrid
$('#libBatches').onclick = (e) => {
  const b = e.target.closest('[data-batch]')
  if (!b) return
  libBatchFilter = b.dataset.batch
  $('#libBatches').querySelectorAll('.lib-batch-btn').forEach((el) => el.classList.toggle('active', el === b))
  renderLibraryGrid()
}
$('#libGrid').onclick = (e) => {
  const actEl = e.target.closest('[data-lib-act]')
  if (!actEl || !libCache) return
  const card = actEl.closest('.lib-card')
  const item = libCache.items.find((x) => x.id === card?.dataset.libId)
  if (!item) return
  if (actEl.dataset.libAct === 'preview') showLibPreview(item)
  else if (actEl.dataset.libAct === 'pick') selectLibraryItem(item)
}
$('#libToggleUpload').onclick = () => {
  const panel = $('#libUploadPanel')
  panel.hidden = !panel.hidden
  $('#libUploadStatus').textContent = ''
}
$('#libUploadCancel').onclick = () => {
  $('#libUploadPanel').hidden = true
}
$('#libUploadSubmit').onclick = async () => {
  const fileInput = $('#libUploadFile')
  const file = fileInput.files?.[0]
  if (!file) return toast('请先选择一个视频文件')
  const ext = (file.name.split('.').pop() || '').toLowerCase()
  if (!/^(mp4|mov|webm|m4v|mkv|avi)$/.test(ext)) return toast('仅支持 mp4 / mov / webm / m4v 等视频文件')
  const meta = {
    filename: file.name,
    title: $('#libUploadTitle').value.trim(),
    category: $('#libUploadCategory').value.trim() || '用户上传',
    batch: '用户上传',
    orientation: $('#libUploadOrient').value || 'auto',
    summary: $('#libUploadSummary').value.trim(),
  }
  const btnEl = $('#libUploadSubmit')
  const statusEl = $('#libUploadStatus')
  btnEl.disabled = true
  statusEl.textContent = '正在上传并生成封面…'
  try {
    const resp = await fetch('/api/library/upload', {
      method: 'POST',
      body: file,
      headers: {
        'X-Playdesk': '1',
        'X-Extension': ext,
        'X-Library-Meta': encodeURIComponent(JSON.stringify(meta)),
      },
    })
    const resJson = await resp.json()
    if (!resp.ok) throw Error(resJson.error || '上传失败')
    fileInput.value = ''
    $('#libUploadTitle').value = ''
    $('#libUploadCategory').value = ''
    $('#libUploadSummary').value = ''
    $('#libUploadPanel').hidden = true
    libBatchFilter = ''
    const data = await fetchLibrary(true)
    populateLibFilters(data)
    renderLibraryGrid()
    if (resJson.item) showLibPreview(resJson.item)
    toast('已上传到素材库 · ' + (resJson.item?.title || file.name))
  } catch (e) {
    statusEl.textContent = ''
    toast(e.message)
  } finally {
    btnEl.disabled = false
  }
}

/* Generated by sync-legacy-text.mjs for pre-materialAPI desks. */
function legacyTextKit() {
// Shared by the file picker, clipboard, upload validation and read-only routes.
const formats = {
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
  m4v: 'video/x-m4v', mkv: 'video/x-matroska', avi: 'video/x-msvideo',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
  gif: 'image/gif', avif: 'image/avif',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg',
  flac: 'audio/flac', aac: 'audio/aac',
}
const extensions = Object.keys(formats)
const clipName = new RegExp('^[0-9a-f-]{36}\\.(?:' + extensions.join('|') + ')$', 'i')
const acceptMedia = [...new Set(Object.values(formats)), ...extensions.map(ext => '.' + ext)].join(',')
const mime = ext => Object.hasOwn(formats, ext) ? formats[ext] : null
function extension(name) {
  const ext = typeof name === 'string' && /\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase()
  return ext && mime(ext) ? ext : null
}

function mediaFiles(files) {
  return Array.from(files).flatMap((file, i) => {
    if (!file.size) return []
    if (extension(file.name)) return [file]
    const type = file.type.split(';')[0].toLowerCase()
    const ext = extensions.find(key => formats[key] === type)
    if (!ext) return []
    return [new File([file], (file.name || '素材-' + (i + 1)) + '.' + ext, { type })]
  })
}

// A small DOM-only Markdown subset. Never parse text as HTML or load embedded images.
function add(parent, tag, text) {
  const el = document.createElement(tag)
  if (text !== undefined) el.textContent = text
  parent.append(el)
  return el
}

function linkTarget(raw) {
  if (!/^https?:\/\//i.test(raw) || /[\s\\\x00-\x1f\x7f]/.test(raw)) return
  try {
    const url = new URL(raw)
    if (!url.username && !url.password && ['https:', 'http:'].includes(url.protocol)) return url.href
  } catch {}
}

const marks = { '**': 'strong', '__': 'strong', '*': 'em', '_': 'em', '~~': 'del' }
function inline(parent, text, depth = 0) {
  if (depth > 5) return parent.append(text)
  const tokens = /\\[\\`*_~[\]()|]|\x60+|!?\[|\*\*?|__?|~~/g
  let cursor = 0, hit
  while ((hit = tokens.exec(text))) {
    const [mark] = hit
    const start = hit.index
    const from = tokens.lastIndex
    let end, render
    if (mark.startsWith('\\')) {
      end = from
      render = () => parent.append(mark[1])
    } else if (mark === '[' || mark === '![') {
      const match = /^([^\]\n]{1,512})\]\(([^\s()]{1,2048}(?:\([^\s()]{0,512}\)[^\s()]{0,512})?)\)/.exec(text.slice(from, from + 3650))
      if (!match) continue
      end = from + match[0].length
      const href = mark === '[' && linkTarget(match[2])
      render = () => {
        if (!href) return parent.append(match[1])
        const a = add(parent, 'a', match[1])
        a.href = href
        a.target = '_blank'
        a.rel = 'noopener noreferrer nofollow'
        a.referrerPolicy = 'no-referrer'
      }
    } else {
      if ((mark === '_' || mark === '__') && /[a-z0-9]/i.test(text[start - 1] || '')) continue
      if (mark.length > 32) continue
      const next = text.slice(from, from + 8192).indexOf(mark)
      if (next <= 0) continue
      const content = text.slice(from, from + next)
      end = from + next + mark.length
      if (mark.startsWith('\x60')) render = () => add(parent, 'code', content)
      else {
        if (/^\s|\s$/.test(content)) continue
        render = () => inline(add(parent, marks[mark]), content, depth + 1)
      }
    }
    if (start > cursor) parent.append(text.slice(cursor, start))
    render()
    tokens.lastIndex = cursor = end
  }
  if (cursor < text.length) parent.append(text.slice(cursor))
}

const heading = /^ {0,3}(#{1,6})\s+(.+)$/
const fence = /^ {0,3}(\x60{3,}|~{3,})(.*)$/
const bullet = /^( *)([-+*]|\d{1,9}[.)])\s+(.+)$/
const quote = /^ {0,3}> ?/
const rule = /^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/

function cells(line) {
  return line.trim().replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/).map(s => s.trim())
}

function tableAt(lines, i) {
  const row = lines[i + 1]
  if (!row?.includes('|') || !lines[i].includes('|') || !/^[\s|:-]+$/.test(row)) return
  const columns = cells(row)
  if (columns.length <= 64 && columns.every(c => /^:?-{3,}:?$/.test(c)) &&
      cells(lines[i]).length === columns.length) return columns
}

function table(parent, lines, i, columns) {
  const scroll = add(parent, 'div')
  scroll.className = 'pk-scroll'
  scroll.tabIndex = 0
  const grid = add(scroll, 'table')
  function row(section, line, tag) {
    const tr = add(section, 'tr')
    const values = cells(line)
    columns.forEach((spec, k) => {
      const cell = add(tr, tag)
      if (spec.endsWith(':')) cell.className = spec.startsWith(':') ? 'pk-center' : 'pk-right'
      inline(cell, values[k] || '')
    })
  }
  row(add(grid, 'thead'), lines[i], 'th')
  const body = add(grid, 'tbody')
  i += 2
  while (lines[i]?.includes('|') && !fence.test(lines[i])) row(body, lines[i++], 'td')
  return i
}

function list(parent, lines, i, first, depth) {
  const indent = first[1].length
  const ordered = /^\d/.test(first[2])
  const group = add(parent, ordered ? 'ol' : 'ul')
  if (ordered) group.start = parseInt(first[2], 10)
  while (i < lines.length) {
    const item = bullet.exec(lines[i])
    if (!item || item[1].length !== indent || /^\d/.test(item[2]) !== ordered) break
    const li = add(group, 'li')
    inline(li, item[3])
    i++
    const nested = []
    while (i < lines.length && lines[i].startsWith(' '.repeat(indent + 1))) {
      nested.push(lines[i++].slice(indent + 1).replace(/^ /, ''))
    }
    if (nested.length) blocks(li, nested, depth + 1)
  }
  return i
}

function blocks(parent, lines, depth = 0) {
  if (depth > 10) return add(parent, 'p', lines.join('\n'))
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) { i++; continue }
    const code = fence.exec(line)
    const title = heading.exec(line)
    const columns = tableAt(lines, i)
    const item = bullet.exec(line)
    if (code) {
      const start = ++i
      while (i < lines.length) {
        const close = fence.exec(lines[i])
        if (close && close[1].startsWith(code[1]) && !close[2].trim()) break
        i++
      }
      const pre = add(parent, 'pre')
      pre.tabIndex = 0
      add(pre, 'code', lines.slice(start, i).join('\n'))
      i++
    } else if (title) {
      inline(add(parent, 'h' + title[1].length), title[2].replace(/\s#+$/, '').trimEnd())
      i++
    } else if (rule.test(line)) {
      add(parent, 'hr')
      i++
    } else if (quote.test(line)) {
      const quoted = []
      while (i < lines.length && quote.test(lines[i])) quoted.push(lines[i++].replace(quote, ''))
      blocks(add(parent, 'blockquote'), quoted, depth + 1)
    } else if (columns) {
      i = table(parent, lines, i, columns)
    } else if (item) {
      i = list(parent, lines, i, item, depth)
    } else {
      const start = i++
      while (i < lines.length && lines[i].trim() && !heading.test(lines[i]) && !quote.test(lines[i]) &&
        !fence.test(lines[i]) && !rule.test(lines[i]) && !bullet.test(lines[i]) && !tableAt(lines, i)) i++
      inline(add(parent, 'p'), lines.slice(start, i).join('\n'))
    }
  }
}

function renderMarkdown(container, text) {
  const root = document.createElement('div')
  root.className = 'pk-md'
  const value = String(text ?? '').replace(/\r\n?/g, '\n')
  // Preserve unusually large logs without building an unbounded DOM.
  if (value.length > 150000 || value.split('\n', 3001).length > 3000) add(root, 'p', value)
  else blocks(root, value.split('\n'))
  container.replaceChildren(root)
}

return {acceptMedia,mediaFiles,renderMarkdown}
}
/* End of legacy preview-kit assets. */
