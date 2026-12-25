import {guestId,pref,remember,post as api,recorder,token,trialURL,recoveryInfo} from '/reviews.js'
import {mountMaterials,renderMarkdown} from '/materials/index.js'
const $ = id => document.getElementById(id)
const params = new URLSearchParams(location.search)
const desk = document.querySelector('meta[name=desk]').content
if (parent!==window) await new Promise(resolve=>{
  function receive(e) {
    if (e.source!==parent || e.origin!==desk || !e.data?.preferences) return
    removeEventListener('message',receive)
    for (const k of ['who','nick','guest']) if (e.data.preferences[k]!=null) remember(k,e.data.preferences[k])
    resolve()
  }
  addEventListener('message',receive)
  parent.postMessage({reviewReady:true},desk)
})
const guest = guestId()
let games = [], group = [], current, seq = 0, initialized = false, saving = false
const drafts = new Map()
const unconfirmed = new Map()
const person = () => $('who').value
const mine = g => g.reviews.find(r => r.kind!=='play' && r.reviewer === person())
const key = g => [g.id,g.version,person()].join('/')
const blind = () => $('blind').checked
const option = (node, text, value) => node.add(new Option(text, value))
const showError = e => {
  $('notice').className = ''
  $('notice').textContent = e.message
}
function put(node,value) {
  if (node.textContent!==value) node.textContent=value
}
function text(node, tag, value) {
  const el = document.createElement(tag)
  el.textContent = value
  node.append(el)
  return el
}
function choices(node, title, entries, value) {
  const signature=JSON.stringify([...entries])
  if (node.signature===signature || (initialized && document.activeElement===node)) return
  node.signature=signature
  node.replaceChildren()
  option(node, title, '')
  for (const [id, label] of entries) option(node, label, id)
  if (value && entries.has(value)) node.value = value
}
function filters(batch, tag) {
  const counts = new Map(), tags = new Map()
  for (const g of games) {
    if (g.batchFirst) counts.set(g.batchFirst, (counts.get(g.batchFirst) || 0)+1)
    for (const t of [...g.tags,...g.autoTags]) tags.set(t,t)
  }
  const batches = new Map([...counts].sort(([a],[b])=>Number(b)-Number(a))
    .map(([first,count])=>[first,'批次 #'+first+' · '+count+' 款']))
  if (batch && !batches.has(batch)) batches.set(batch,'批次 #' + batch)
  if (tag && !tags.has(tag)) tags.set(tag,tag)
  choices($('batch'), '全部批次', batches, batch)
  choices($('tag'), '全部标签', tags, tag)
  $('tag').hidden = blind()
}
const normalizeId = value => /^\d{1,12}$/.test(value || '') ? value.padStart(4,'0') : ''
const wanted = normalizeId(params.get('id'))
const original = [...new Set((params.get('ids')||'').split(',').map(s=>normalizeId(s.trim())).filter(Boolean))]
if (original.length && wanted && !original.includes(wanted)) original.push(wanted)
let selected = new Set(original)
$('originalSet').hidden = !original.length
let scope=[], refreshNo=0, mutation=0, focusedId=wanted, invalidLink=false
const labels={working:'制作中',queued:'排队中',stopping:'停止中',halted:'已停止',answered:'待完善',error:'制作失败',missing:'未找到',ready:'已就绪',sync:'等待同步'}
const causes={working:'制作尚未结束，就绪后自动开放。',queued:'等待工作台调度。',stopping:'正在结束本轮制作。',halted:'本轮已停止，尚无可评版本。',answered:'本轮未产出可试玩网页。',error:'本轮制作失败，请在工作台查看错误详情。',missing:'工作台未返回这个编号，请检查链接。',sync:'工作台与评价页正在同步，请稍候。'}
function placeholder(id) {
  return {id,status:'missing',pending:true,tags:[],autoTags:[],reviews:[],history:[]}
}
function listCatalog(data,rows) {
  const byId=new Map(data.games.map(g=>[g.id,g]))
  const list=rows.map(row=>{
    const g=byId.get(row.id)
    if (row.status==='ready' && row.ready && g?.version===row.version) return {...g,status:'ready'}
    return {...placeholder(row.id),...row,guidance:row.guidance || recoveryInfo(row,data.recoveryAPI===true),status:row.status==='ready'?'sync':row.status}
  })
  for (const id of [...original,focusedId]) if (id && !list.some(g=>g.id===id)) list.push(placeholder(id))
  return list.sort((a,b)=>Number(a.id)-Number(b.id))
}
function updateGroup() {
  const list=selected.size ? [...selected].map(id=>games.find(g=>g.id===id) || placeholder(id)) : games
  scope=list.filter(g=>(!$('batch').value || g.batchFirst===$('batch').value) &&
    (!$('tag').value || [...g.tags,...g.autoTags].includes($('tag').value)) &&
    (!$('todo').checked || !mine(g)))
  group=scope.filter(g=>!g.pending)
  put($('compare'),(selected.size?'自选对比 ':'分组对比 ')+group.length)
  put($('scope'),(selected.size?'合集 · ':'')+scope.length+' 款 · 可玩 '+group.length+' · 未就绪 '+(scope.length-group.length))
}
function strip() {
  const box=$('inventory')
  const old=new Map([...box.children].map(b=>[b.dataset.id,b]))
  scope.forEach((g,i)=>{
    let b=old.get(g.id)
    if (!b) {
      b=document.createElement('button')
      b.dataset.id=g.id
      b.onclick=()=>select(b.dataset.id)
    }
    old.delete(g.id)
    if (box.children[i]!==b) box.insertBefore(b,box.children[i] || null)
    const title='#'+g.id+' '+(g.guidance?.label || labels[g.status]||'未就绪')
    if (title!==b.textContent) b.textContent=title
    const tip=g.guidance?.hint || g.reason || causes[g.status] || '打开试玩'
    const active=String(g.id===current?.id)
    if (b.className!==g.status) b.className=g.status
    if (b.title!==tip) b.title=tip
    if (b.getAttribute('aria-current')!==active) b.setAttribute('aria-current',active)
  })
  for (const b of old.values()) b.remove()
}
function metadata() {
  if (parent===window) return Promise.resolve(null)
  return new Promise(resolve=>{
    const catalogRequest=token()
    const timer=setTimeout(()=>finish(null),7000)
    function finish(rows) {
      clearTimeout(timer)
      removeEventListener('message',receive)
      resolve(rows)
    }
    function receive(e) {
      if (e.source===parent && e.origin===desk && e.data?.catalogRequest===catalogRequest) finish(e.data.rows)
    }
    addEventListener('message',receive)
    parent.postMessage({catalogRequest},desk)
  })
}
const duration = ms => (ms/1000).toFixed(2)+' 秒'
const date = ms => new Date(ms).toLocaleString('zh-CN',{hour12:false})
const reasons = {idle:'停手',switch:'切换',return:'返回',reload:'重载',hidden:'隐藏',leave:'离开',identity:'换人',close:'关闭'}
const stats = s => s.comments+' 条评论 · '+s.segments+' 段 · '+duration(s.durationMs)
const reviewed = r => r ? '已评' : '未评'
let release, displayed
function details() {
  const g = current, id = blind() ? null : g?.id+'/'+g?.version
  $('publicInfo').hidden = !g || blind()
  put($('details'), !g ? '' : blind() ? '盲玩中 · 已隐藏模型、分组和其他评价' :
    [g.batchFirst ? '批次 #'+g.batchFirst : '未分批',g.model,g.effort,...g.tags,...g.autoTags].join(' · '))
  if (id===displayed) return
  displayed = id
  release?.()
  $('materials').replaceChildren()
  $('prompt').replaceChildren()
  if (!g || blind()) return
  renderMarkdown($('prompt'),g.text || '暂无原始指令')
  release = mountMaterials($('materials'),g)
}
const groups=[['内部','internal'],['其他试玩','other']]
function paintTiming(g) {
  const timing=$('timing')
  const mineNow=g.reviews.filter(r=>r.kind==='play' && r.reviewer===person())
  const summary=timing.querySelector('strong') || text(timing,'strong','')
  put(summary,'我的试玩 · '+mineNow.length+' 段 · '+duration(mineNow.reduce((s,r)=>s+r.durationMs,0)))
  let list=timing.querySelector('details')
  const plays=[...g.reviews,...g.history].filter(r=>r.kind==='play' && (!blind() || r.reviewer===person()))
  if (!plays.length) list?.remove()
  else {
    if (!list) {
      list=text(timing,'details','')
      text(list,'summary','逐段查看 · 含历史版本')
    }
    // Format potentially long history only when the user actually opens it.
    list.ontoggle=()=>{
      if (!list.open) return
      const scroll=list.scrollTop
      const entries=document.createDocumentFragment()
      for (const r of plays) text(entries,'p',r.name+' · v'+r.version+' · '+date(r.started)+' · '+duration(r.durationMs)+' · '+(reasons[r.reason]||'退出'))
      list.replaceChildren(list.firstChild,entries)
      list.scrollTop=scroll
    }
    if (list.open) list.ontoggle()
  }
  for (const [label,type] of groups) {
    const title=$('feedback').querySelector('[data-total="'+type+'"]')
    if (title) put(title,label+' · '+stats(g.stats[type]))
  }
}
function feedback() {
  const g=current, area=$('feedback')
  details()
  put($('progress'),'我 · ' + reviewed(mine(g)))
  const fragment=document.createDocumentFragment()
  const comments=[...g.reviews,...g.history].filter(r=>r.comment && (!blind() || r.reviewer===person()))
  for (const [,type] of groups) {
    if (!blind()) text(fragment,'h3','').dataset.total=type
    for (const r of comments.filter(r=>r.internal===(type==='internal'))) {
      const card=text(fragment,'p','')
      text(card,'small',r.name+' · v'+r.version+' · '+date(r.updated))
      card.append(r.comment)
    }
  }
  area.replaceChildren(fragment)
  paintTiming(g)
}
function recovery() {
  $('unconfirmed')?.remove()
  if (!current) return
  const k=key(current), failed=unconfirmed.get(k)
  if (!failed?.length) return
  const box=text($('edit'),'details','')
  box.id='unconfirmed'
  text(box,'summary',failed.length+' 条未确认，展开找回原文')
  for (const draft of failed) {
    text(box,'p',draft.comment)
    const restore=text(box,'button','恢复到空白输入框')
    restore.type='button'
    restore.onclick=()=>{
      if (drafts.has(k) || composing || saving) return put($('saved'),'请先处理当前草稿')
      drafts.set(k,draft)
      failed.splice(failed.indexOf(draft),1)
      form()
    }
  }
}
function form() {
  $('timing').replaceChildren()
  const draft = drafts.get(key(current))
  $('comment').value = draft?.comment || ''
  $('previousDraft')?.remove()
  const previous=[...drafts].filter(([id])=>id.startsWith(current.id+'/') && id.endsWith('/'+person()) && id!==key(current))
  if (previous.length) {
    const box=text($('edit'),'details','')
    box.id='previousDraft'
    text(box,'summary','旧版本未发送的草稿')
    for (const [id,d] of previous) text(box,'p','v'+id.split('/')[1]+' · '+d.comment)
  }
  $('discard').hidden = !draft
  $('saved').textContent = draft ? '草稿未保存' : mine(current)?.comment ? '已保存 · 可继续评论' : ''
  $('save').disabled = saving
  recovery()
  feedback()
}
function change() {
  if (!current) return
  const comment = $('comment').value
  if (comment) drafts.set(key(current),{comment})
  else drafts.delete(key(current))
  put($('saved'),comment ? '草稿未保存' : '')
  if ($('discard').hidden!==!comment) $('discard').hidden=!comment
}
const sync = document.createElement('small')
sync.id = 'sync'
sync.setAttribute('role','status')
$('notice').after(sync)
let playing=false, composing=false, editUntil=0, dirtyTiming=false, dirtyComments=false
let queued=false, polling=false, wake, idleJob, nextPoll, snapshot, syncMessage=''
const clock = recorder(api, row => {
  if (!row) { syncMessage='时段待同步，联网后自动重试'; schedule(); return }
  if (syncMessage && !Object.keys(localStorage).some(k=>k.startsWith('playdesk.exit.'))) syncMessage=''
  schedule()
  const g = games.find(g=>g.id===row.id && g.version===row.version)
  if (!g || g.reviews.some(r=>r.token===row.token)) return
  mutation++
  g.reviews.unshift(row)
  const totals = g.stats[row.internal?'internal':'other']
  totals.segments++
  totals.durationMs+=row.durationMs
  if (current===g) dirtyTiming=true
},running=>{
  playing=running
  $('timing').classList.toggle('active',running)
  if (!running) schedule()
})
const identityData = () => ({reviewer:person(),nickname:person()===guest ? $('nick').value : ''})

// Keep the game document mounted. A portrait game always lays out at 390 × 844;
// only the outer presentation changes when the available space changes.
const player = document.querySelector('.play')
const stage = $('stage')
const screenMode = $('viewMode')
const phone = matchMedia('(max-width:760px)')
$('browse').open=!phone.matches
phone.addEventListener('change',()=>{ $('browse').open=!phone.matches })
const defaultMode = () => 'auto'
function modeKey(g) {
  return 'playdesk.review.mode.' + (g.tags.includes('竖屏独玩') ? 'portrait' : g.id)
}
function layoutPlayer() {
  if (!player.classList.contains('portrait') || $('board').hidden) return
  const board = $('board').getBoundingClientRect()
  // On phones, reclaim the header space as the player scrolls into view.
  const top = phone.matches ? Math.max(0, board.top) : board.top + window.scrollY
  player.style.setProperty('--board-top', Math.round(top) + 'px')
  const { width, height } = stage.getBoundingClientRect()
  stage.style.setProperty('--fit', Math.min(width / 390, height / 844))
}
function setMode(mode) {
  screenMode.value = mode
  player.classList.toggle('portrait', mode === 'portrait')
  layoutPlayer()
}
screenMode.onchange = () => {
  if (!current) return
  sessionStorage.setItem(modeKey(current), screenMode.value)
  setMode(screenMode.value)
}
let pendingLayout
function scheduleLayout() {
  pendingLayout ??= requestAnimationFrame(() => {
    pendingLayout = null
    layoutPlayer()
  })
}
const sizeObserver = new ResizeObserver(scheduleLayout)
for (const node of [stage, ...document.querySelectorAll('main > header, main > .hint, .tools, #notice')])
  sizeObserver.observe(node)
window.addEventListener('resize', scheduleLayout)
window.addEventListener('scroll', () => {
  if (phone.matches && !player.classList.contains('large')) scheduleLayout()
}, { passive:true })

let loadTimer
function warning(message='') {
  $('connection').hidden=!message
  $('connection').textContent=message
}
async function play(g,reason='switch') {
  clock.detach(reason)
  clearTimeout(loadTimer)
  warning()
  const ticket=++seq
  stage.textContent='正在打开…'
  if (!g || g.pending) return
  try {
    const info=await api({id:g.id,version:g.version},'/play')
    if (ticket!==seq) return
    const url=trialURL(g,info)
    const frame=document.createElement('iframe')
    frame.sandbox='allow-scripts allow-same-origin allow-pointer-lock'
    frame.title='试玩 '+g.id
    loadTimer=setTimeout(()=>{
      if (ticket===seq) warning('未收到 #'+g.id+' 的预览响应。请检查局域网能否访问端口 '+url.port+'，再点「重新试玩」。')
    },8500)
    clock.attach(frame,g,url,identityData,null,()=>{
      if (ticket===seq) {clearTimeout(loadTimer);warning()}
    })
    stage.replaceChildren(frame)
  } catch(e) {
    if (ticket!==seq) return
    stage.replaceChildren()
    text(stage,'p','#'+g.id+' 打开失败。'+e.message+' 请点「重新试玩」。').className='waiting'
  }
}
function nav() {
  strip()
  if (!current) return
  const index=group.findIndex(g=>g.id===current.id)
  put($('position'),(index<0?'':(index+1)+' / '+group.length+' · ')+'#'+current.id)
  const disable=group.length<1 || (index>=0 && group.length===1)
  if ($('prev').disabled!==disable) $('prev').disabled=$('next').disabled=disable
}
function available(g) {
  return !!g && !g.pending && games.some(row=>row.id===g.id && !row.pending && row.version===g.version)
}
function gate() {
  const ok=available(current)
  clock.pause(!ok)
  if ($('save').disabled!==(!ok || saving)) $('save').disabled=!ok || saving
  if ($('comment').readOnly!==!ok) $('comment').readOnly=!ok
  if ($('reload').disabled!==!ok) $('reload').disabled=!ok
  const hidden=!!(ok || !current || current.pending)
  if ($('update').hidden!==hidden) $('update').hidden=hidden
  if (!$('update').hidden) {
    const latest=games.find(g=>g.id===current.id)
    $('adopt').hidden=!latest || latest.pending
    const message=latest && !latest.pending ? '新版 v'+latest.version+' 已就绪' :
      latest?.guidance?.label || labels[latest?.status] || '暂不可用'
    put($('update').querySelector('span'),message+'。已保留当前画面，暂停计时与发送。')
  }
}
function waitForGame(g) {
  clock.detach('switch')
  clearTimeout(loadTimer)
  warning()
  seq++
  stage.replaceChildren()
  const box=text(stage,'div','')
  box.className='waiting'
  text(box,'strong','#'+g.id+' · '+(g.guidance?.label || labels[g.status]||'未就绪'))
  text(box,'p',g.guidance?.hint || g.reason || causes[g.status] || '尚未就绪。')
  $('heading').textContent='#'+g.id
  $('progress').textContent=g.guidance?.label || '等待可玩版本'
  $('details').textContent=blind()?'': [g.batchFirst && '批次 #'+g.batchFirst,g.model,g.effort,...g.tags].filter(Boolean).join(' · ')
  displayed=null
  release?.()
  release=null
  $('materials').replaceChildren()
  $('prompt').replaceChildren()
  $('publicInfo').hidden=true
  $('feedback').replaceChildren()
  $('timing').replaceChildren()
}
function select(id,strict=false) {
  invalidLink=false
  updateGroup()
  const g=scope.find(item=>item.id===id) || (strict ? null : group[0] || scope[0])
  const old=current
  current=g
  focusedId=g?.id || (strict ? id : '')
  $('empty').hidden=!!g
  $('board').hidden=!g
  $('notice').textContent=''
  $('notice').className=''
  nav()
  if (!g) {
    clock.detach('switch')
    details()
    seq++
    stage.replaceChildren()
    enlarge(false)
    return
  }
  setMode(sessionStorage.getItem(modeKey(g)) || defaultMode(g))
  $('edit').hidden=$('timing').hidden=$('feedback').hidden=!!g.pending
  if (g.pending) waitForGame(g)
  else {
    $('heading').textContent='#'+g.id+' · v'+g.version
    form()
    if (old?.id!==g.id || old.pending || old.version!==g.version || !stage.querySelector('iframe')) play(g)
  }
  gate()
}
function move(step) {
  if (!group.length || saving) return
  const at=scope.findIndex(g=>g.id===current?.id)
  for (let i=1;i<=scope.length;i++) {
    const next=scope[(at+step*i+scope.length)%scope.length]
    if (!next.pending) return select(next.id)
  }
}
function resetScope(ids=[]) {
  selected=new Set(ids)
  $('tag').value=$('batch').value=''
  $('todo').checked=false
}
function locate(id) {
  if (!id) return showError(Error('请输入数字编号。'))
  if (!games.some(g=>g.id===id)) games.push(placeholder(id))
  updateGroup()
  if (!scope.some(g=>g.id===id)) {
    resetScope()
    $('batch').value=games.find(g=>g.id===id)?.batchFirst || ''
  }
  select(id,true)
  const button=$('inventory').querySelector('[aria-current=true]')
  if (button) $('inventory').scrollLeft=button.offsetLeft-$('inventory').offsetLeft
}
$('findGame').onsubmit=e=>{e.preventDefault();locate(normalizeId($('number').value.trim()))}
$('allGames').onclick=()=>{resetScope();select(current?.id)}
$('originalSet').onclick=()=>{resetScope(original);select(wanted || original[0])}
$('adopt').onclick=()=>locate(current.id)
function identity() {
  remember('who',person())
  $('nick').hidden = person() !== guest
  if (parent!==window) parent.postMessage({reviewIdentity:{who:person(),guest,nick:$('nick').value}},desk)
}
function reconcile() {
  updateGroup()
  const latest=games.find(g=>g.id===current?.id)
  if (!current) {
    if (scope.length && !invalidLink) select(focusedId || undefined)
    else nav()
    return
  }
  if (current.pending) {
    if (latest && !latest.pending) {
      if (!scope.some(g=>g.id===latest.id)) return locate(latest.id)
      return select(latest.id,true)
    }
    if (latest && JSON.stringify(current)!==JSON.stringify(latest)) {
      current=latest
      waitForGame(latest)
    }
  } else if (available(current)) {
    const changed=JSON.stringify(current.reviews)!==JSON.stringify(latest.reviews) ||
      JSON.stringify(current.history)!==JSON.stringify(latest.history)
    const comments=g=>JSON.stringify([...g.reviews,...g.history].filter(r=>r.kind!=='play'))
    const newComments=changed && comments(current)!==comments(latest)
    Object.assign(current,latest)
    games[games.indexOf(latest)]=current
    if (newComments) feedback()
    else {
      details()
      if (changed) paintTiming(current)
    }
  }
  nav()
  gate()
}
// Keep a single pending refresh. Never parse or apply a late snapshot over active work.
function occupied() {
  const el=document.activeElement
  return document.hidden || playing || saving || composing || performance.now()<editUntil ||
    (el?.matches('textarea,input[type=text],#nick') && el.selectionStart!==el.selectionEnd) ||
    $('table').open || !!document.querySelector('dialog.pk-view[open]') ||
    [...document.querySelectorAll('video,audio')].some(m=>!m.paused && !m.ended)
}
function schedule() {
  if (idleJob || document.hidden || saving || playing || composing) return
  if (performance.now()<editUntil) {
    wake ??= setTimeout(()=>{ wake=null; schedule() },Math.ceil(editUntil-performance.now()))
    return
  }
  // The material viewer removes its dialog immediately, before close bubbles.
  const viewer=document.querySelector('dialog.pk-view[open]')
  if (viewer) { viewer.addEventListener('close',schedule,{once:true}); return }
  if (occupied()) return
  const idle=window.requestIdleCallback || (fn=>setTimeout(fn,32))
  idleJob=idle(()=>{
    idleJob=null
    if (occupied()) return schedule()
    put(sync,syncMessage)
    if (current && !current.pending) {
      if (dirtyComments) { recovery(); feedback(); updateGroup(); nav() }
      else if (dirtyTiming) paintTiming(current)
    }
    dirtyTiming=dirtyComments=false
    if (queued && !polling) poll()
  },{timeout:1200})
}
function requestPoll() { queued=true; schedule() }
function edited() {
  editUntil=performance.now()+2000
  if (queued || dirtyComments || dirtyTiming) schedule()
}
document.addEventListener('compositionstart',()=>{ composing=true })
document.addEventListener('compositionend',()=>{ composing=false; edited(); schedule() })
document.addEventListener('input',e=>{ if (e.target.matches('textarea,#nick,#number')) edited() })
document.addEventListener('focusout',()=>{
  editUntil=0
  queueMicrotask(schedule)
})
for (const event of ['pause','ended','close','selectionchange']) document.addEventListener(event,()=>{
  if (queued || dirtyTiming || dirtyComments || syncMessage!==sync.textContent) schedule()
},true)
async function refresh(manual=false) {
  if (saving) return
  const ticket=++refreshNo, stamp=mutation
  const stale=()=> {
    if (ticket!==refreshNo) return true
    if (stamp!==mutation || saving || (initialized && occupied())) {
      requestPoll()
      return true
    }
    return false
  }
  const response=await fetch('/api/reviews',{signal:AbortSignal.timeout(7000),priority:manual?'high':'low'})
  if (!response.ok) throw Error('状态列表暂不可用，正在重连')
  const raw=await response.text()
  if (stale()) return
  put($('fresh'),'自动更新中')
  if (raw===snapshot) return
  const data=JSON.parse(raw)
  if (parent===window && location.port==='4318' && !data.catalog && desk!==location.origin) {
    // Only the busy legacy companion needs its 4317 parent for the full inventory.
    if (!initialized) location.replace(desk+'/reviews'+location.search)
    return
  }
  const rows=data.catalog || await metadata()
  if (stale()) return
  if (!rows) throw Error('状态列表暂不可用，正在重连')
  games=listCatalog(data,rows)
  const tag=initialized ? $('tag').value : params.get('tag')
  let batch=initialized ? $('batch').value : params.get('batch')
  if (!initialized && !selected.size && batch===null && !tag && wanted)
    batch=games.find(g=>g.id===wanted)?.batchFirst
  if (!initialized) {
    const who=pref('who')
    $('who').replaceChildren()
    for (const [id,name] of Object.entries(data.members)) option($('who'),name,id)
    option($('who'),'其他试玩',guest)
    $('who').value=Object.hasOwn(data.members,who) ? who : guest
    $('who').disabled=false
    $('nick').value=pref('nick') ?? games.flatMap(g=>g.reviews).find(r=>r.reviewer===guest)?.nickname ?? ''
    identity()
  }
  filters(batch,tag)
  if (!initialized) {
    initialized=true
    if (wanted) locate(wanted)
    else if (params.has('id')) {
      resetScope()
      select('',true)
      showError(Error('编号无效，请输入数字编号定位。'))
      invalidLink=true
    } else select()
  } else reconcile()
  // The legacy catalog comes from a separate request and cannot be compared by body alone.
  snapshot=data.catalog ? raw : null
}
async function poll(manual=false) {
  if (polling) { queued=true; return }
  clearTimeout(nextPoll)
  queued=false
  polling=true
  try { await refresh(manual) }
  catch (e) {
    if (manual || !initialized) showError(e)
    else if (!occupied()) put($('fresh'),'状态暂未更新 · 自动重试中')
  } finally {
    polling=false
    clearTimeout(nextPoll)
    nextPoll=setTimeout(requestPoll,!initialized || games.some(g=>g.pending)?8000:30000)
    if (queued) schedule()
  }
}
document.addEventListener('visibilitychange',()=>{ if (!document.hidden) requestPoll() })
addEventListener('online',requestPoll)
$('edit').onsubmit = async e => {
  e.preventDefault()
  if (saving || composing || !available(current) || !person()) return
  const g = current, k = key(g), draft = drafts.get(k)
  if (!draft?.comment.trim()) return $('saved').textContent='请先输入评论'
  saving = $('save').disabled = $('refresh').disabled = true
  $('saved').textContent='发送中…'
  try {
    draft.author ??= identityData()
    draft.token ??= token()
    const row = await api({id:g.id,version:g.version,kind:'comment',...draft.author,token:draft.token,comment:draft.comment})
    mutation++
    const same=draft===drafts.get(k)
    const here=current===g && key(g)===k
    if (same && !(here && composing)) drafts.delete(k)
    if (!g.reviews.some(r=>r.token===row.token)) {
      g.reviews.unshift(row)
      g.stats[row.internal?'internal':'other'].comments++
    }
    const advance=here && same && !composing && !playing && $('todo').checked
    if (here && same && !composing) {
      $('comment').value=''
      $('discard').hidden=true
      put($('saved'),'已保存 · 可继续评论')
    }
    if (advance) select(group[group.indexOf(g)+1]?.id)
    else dirtyComments=true
    if (here && same && !composing && !playing) {
      $('notice').className = 'success'
      $('notice').textContent = '#'+row.id+' · v'+row.version+' · '+row.name+' 已发送，已保存'
      if (advance) $('notice').scrollIntoView({block:'start'})
    } else if (here) put($('saved'),'上一条已保存'+(drafts.has(k)?' · 草稿未保存':''))
  } catch (error) {
    if (current===g && key(g)===k && draft===drafts.get(k)) {
      showError(error)
      put($('saved'),'未确认，请重试')
    } else {
      // A later draft or another game must not replace the failed text.
      if (!unconfirmed.has(k)) unconfirmed.set(k,[])
      unconfirmed.get(k).push(draft)
      dirtyComments=true
      if (current===g && key(g)===k) put($('saved'),'上一条未确认 · 当前草稿保留')
    }
  } finally {
    saving = $('refresh').disabled = false
    gate()
    schedule()
  }
}
$('comment').oninput = change
$('discard').onclick = () => { drafts.delete(key(current)); form() }
$('nick').oninput = () => { remember('nick',$('nick').value); identity() }
$('who').onchange = () => { clock.end('identity'); identity(); select(current?.id) }
$('todo').onchange = () => select(current?.id)
$('blind').onchange = () => {
  $('tag').hidden = $('batch').hidden = blind()
  if (current?.pending) waitForGame(current)
  else if (current) feedback()
}
for (const id of ['batch','tag']) $(id).onchange = () => { selected.clear(); select() }
$('prev').onclick = () => move(-1)
$('next').onclick = () => move(1)
$('reload').onclick = () => play(current,'reload')
$('refresh').onclick = () => poll(true)
function enlarge(value) {
  if (!value && player.classList.contains('large')) clock.end('return')
  player.classList.toggle('large',value)
  $('full').textContent = value ? '返回评价' : '放大试玩'
  layoutPlayer()
}
function showComments() {
  clock.end('return')
  enlarge(false)
  if (current?.pending) { $('browse').open=true; $('browse').scrollIntoView(); return }
  if (!person()) {
    $('who').scrollIntoView({block:'center'})
    $('who').focus()
    return
  }
  // Scrolling to the form moves the header offscreen. Size the stage for that
  // position first so it won't push the form back below the fold.
  if (phone.matches && player.classList.contains('portrait'))
    player.style.setProperty('--board-top', '0px')
  $('edit').scrollIntoView({block:'center'})
}
$('full').onclick = () => {
  if (phone.matches && player.matches('.portrait.large')) return showComments()
  enlarge(!player.classList.contains('large'))
}
$('jump').onclick = () => player.scrollIntoView()
$('rate').onclick = showComments
window.addEventListener('keydown', e => {
  if (composing || e.isComposing || $('table').open || e.target.matches?.('textarea,input')) return
  if (e.key === 'Escape') enlarge(false)
  if (e.altKey && ['ArrowLeft','ArrowRight'].includes(e.key)) {
    e.preventDefault()
    move(e.key === 'ArrowLeft' ? -1 : 1)
  }
})
$('compare').onclick = () => {
  clock.end('leave')
  $('rows').replaceChildren()
  for (const g of group) {
    const row = document.createElement('div')
    row.className = 'compareRow'
    const box = document.createElement('input')
    box.type = 'checkbox'
    box.checked = selected.has(g.id)
    box.value = g.id
    box.setAttribute('aria-label','勾选 ' + g.id)
    row.append(box)
    text(row,'button','#' + g.id + ' v' + g.version).onclick = () => { $('table').close(); select(g.id) }
    text(row,'span','我 · ' + reviewed(mine(g)) + (blind() ? '' :
      ' · ' + [g.model,g.effort,...g.tags].join(' · ') + '\n内部 ' + stats(g.stats.internal) + '\n其他 ' + stats(g.stats.other)))
    $('rows').append(row)
  }
  $('table').showModal()
}
$('close').onclick = () => $('table').close()
$('reset').onclick = () => { selected.clear(); $('table').close(); select(current?.id) }
$('apply').onclick = () => {
  selected = new Set(Array.from($('rows').querySelectorAll(':checked'), el => el.value))
  $('table').close()
  select(current?.id)
}
poll(true)
