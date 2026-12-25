// Old processes supply only a coarse catalog reason. Never render untrusted diagnostics here.
export function recoveryInfo({status,problem='',reason='',recovery}, enabled=true) {
  const r=enabled ? recovery : null
  const cause=problem || reason
  if (status==='stopping') return {label:'停止中',hint:'正在结束本轮，请等待停止确认。'}
  // Only an explicit live phase can signal recovery. Text, tags and attempt counts cannot.
  if (status==='working' || status==='queued') {
    if (r?.phase==='checking')
      return {label:'核对中',hint:'原消息已发出，仅读取原运行状态（'+r.checks+'/3），不会重发。'}
    if (r?.phase==='waiting' || r?.phase==='retrying') {
      const action=r.phase==='retrying' ? '正在核对原会话' : r.nextAt ?
        '预计 '+new Date(r.nextAt).toLocaleTimeString('zh-CN',{hour12:false,timeZoneName:'short'})+' 核对原会话' : '等待核对原会话'
      return {label:'自动恢复中',hint:'输入框超时，尚未发送。'+action+'（'+r.attempts+'/3）。可停止本轮。'}
    }
    if (status==='queued') return {label:'排队中',hint:'等待原队列调度，可停止本轮。',progress:'等待空闲槽位开始制作…'}
    return null
  }
  if (status!=='error' && status!=='halted') return null
  const caution='请操作者核对原会话和交付文件，确认前不要重发。'
  let hint, blocked=true
  if (/验证|访问限制|401|403|verification|access denied|权限|安全限制/i.test(cause))
    hint='服务报告验证或访问限制。请操作者检查服务授权并核对原会话，不会自动重发。'
  else if (/额度|速率|限流|配额|429|rate.limit|quota/i.test(cause))
    hint='额度或速率受限。等待服务恢复后核对原会话，不会自动重发。'
  else if (/拒绝|未能完成本轮|refus/i.test(cause))
    hint='模型未完成请求。请检查原会话提示和输入要求。'
  else if (status==='halted') {
    if (r?.checks===3 && /中断/.test(cause)) hint='原运行已中断，已用完 3 次只读核对机会。'+caution
    else if (r?.attemptedSend) hint='本轮已停止，已尝试发送，不能重放。'+caution
    else if (r?.attemptedSend===false) hint='本轮已停止，尚未发送。不会自动恢复。'
    else hint='本轮已停止。'+caution
    blocked=!!r?.attemptedSend
  } else if (/发送结果未确认/.test(cause))
    hint='发送结果未确认，禁止重发。请操作者核对原会话和交付文件。'
  else if (r?.checks===3 && /连接已中断|已用完原运行核对次数/.test(cause))
    hint='原运行连接已中断，已用完 3 次只读核对机会。'+caution
  else if (/输入框超时，未发送/.test(cause) && !r?.attemptedSend) {
    hint=(r?.attempts===3?'已用完 3 次恢复机会。':'')+'等待输入框超时，未发送。检查原目录和会话后可手动继续。'
    blocked=false
  } else if (/目录|文件夹|核对|记录不匹配|会话不匹配/.test(cause))
    hint='目录或会话未能通过核对。'+caution
  else if (/中断|离线|网络|连接|超时|timeout/i.test(cause))
    hint='连接中断或超时，不能据此判断未发送。'+caution
  else hint='本轮未确认完成。请在工作台查看具体原因。'+caution
  return {label:status==='halted'?'已停止':'需处理',hint,blocked}
}

// Public status only. Never pass a prompt, raw diagnostic, private batch token or chat to the bridge.
export function reviewCatalog(projects, enabled=true) {
  return projects.map(({id,version,model,effort,batchFirst,tags=[],autoTags=[],status,ready,problem='',recovery})=>{
    let reason=''
    if (status==='error' || status==='halted' || status==='answered' || status==='queued') {
      if (/验证|访问限制|verification|access denied/i.test(problem)) reason='服务报告验证或访问限制'
      else if (/额度|用量|速率|配额|rate.limit|quota/i.test(problem)) reason='服务报告额度或速率限制'
      else if (/超时|timeout/i.test(problem)) reason='服务响应超时'
      else if (/网络|连接|network/i.test(problem)) reason='服务连接异常'
      else if (/中断/.test(problem)) reason='上次运行中断'
      else if (/素材已保存|视频已保存/.test(problem)) reason='已保存附件，等待制作指令'
      else if (/网页入口/.test(problem)) reason='未生成网页入口'
    }
    const guidance=recoveryInfo({status,problem,recovery},enabled)
    return {id,version,model,effort,batchFirst,tags,autoTags,status,ready,reason,...(guidance && {guidance})}
  })
}

// Shared by the library player and reviews. The busy legacy server already serves /reviews.js.
export const token = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2,'0')).join('')
export const pref = key => localStorage.getItem('playdesk.review.'+key)
export const remember = (key,value) => localStorage.setItem('playdesk.review.'+key,value)
export function guestId() {
  const cookie = document.cookie.match(/(?:^|; )playdesk_guest=(guest-[a-f0-9]{32})(?:;|$)/)?.[1]
  const id = cookie || pref('guest') || 'guest-'+token()
  if (!cookie) document.cookie = 'playdesk_guest='+id+'; Max-Age=31536000; Path=/reviews; SameSite=Strict'
  remember('guest',id)
  return id
}
export async function post(body,route='') {
  const response = await fetch('/api/reviews'+route,body ? {
    method:'POST', headers:{'X-Playdesk':'1','Content-Type':'application/json'},
    body:JSON.stringify(body), keepalive:body.kind==='play',
    priority:body.kind==='play'?'low':'high',
    signal:AbortSignal.timeout(body.kind==='play'?8000:12000),
  } : {signal:AbortSignal.timeout(7000)})
  const data = await response.json()
  if (!response.ok) throw Error(data.error || '请求失败')
  return data
}

// The running legacy pair cannot change its byte handler until natural replacement.
export function trialURL(game, info) {
  const url = new URL(info.origin)
  if (url.protocol!=='http:' || url.hostname!==location.hostname || !url.port || url.origin===location.origin)
    throw Error('预览地址无效')
  if (game.id==='0039' && game.version===1 && !info.shaderPreview &&
      (location.port==='4318' || location.port==='4317')) url.port='4320'
  return url
}

// The legacy 4317 CSP permits a same-host frame but no cross-port fetch.
// Pin companions to the desk's host and scheme. Never downgrade an HTTPS
// page or send material and identity messages to a public HTTP host.
const ports = { reviews: '4318', media: '4319', meta: '4321' }
export function companionOrigin(service, origin = location.origin) {
  const url = new URL(origin)
  const host = url.hostname
  const local = host === '127.0.0.1' || host === 'localhost' ||
    (/^\d+(?:\.\d+){3}$/.test(host) && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host))
  if (!Object.hasOwn(ports, service) || (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)))
    throw Error('伴生服务地址无效')
  url.port = ports[service]
  return url.origin
}

let bridge
export function connect() {
  if (bridge) return bridge
  const helper = companionOrigin('reviews')
  bridge = new Promise((resolve,reject) => {
    const frame = document.createElement('iframe'), channel = token(), pending = new Map()
    const fail = setTimeout(() => {
      removeEventListener('message',receive)
      frame.remove()
      bridge = null
      reject(Error('试玩记录服务暂不可用'))
    },2500)
    function receive(e) {
      if (e.source!==frame.contentWindow || e.origin!==helper || e.data?.channel!==channel) return
      if (e.data.ready) {
        clearTimeout(fail)
        resolve((body,route='') => new Promise((done,failed) => {
          const request = token()
          const timer = setTimeout(() => { pending.delete(request); failed(Error('记录超时')) },8000)
          pending.set(request,msg => {
            clearTimeout(timer)
            pending.delete(request)
            if (msg.error) failed(Error('试玩记录服务暂不可用'))
            else done(msg.result)
          })
          frame.contentWindow.postMessage({channel,request,body,route},helper)
        }))
      } else pending.get(e.data.request)?.(e.data)
    }
    addEventListener('message',receive)
    frame.hidden = true
    frame.sandbox = 'allow-scripts allow-same-origin'
    frame.src = helper+'/trial/bridge.html#'+channel
    document.body.append(frame)
  })
  return bridge
}

const prefix = 'playdesk.exit.'
export function recorder(send,reported=()=>{},status=()=>{}) {
  // One request at a time even when reconnecting with many unsent segments.
  const queue = new Map()
  let active, timer, bound, retry, sending=false
  async function deliver(row) {
    queue.set(prefix+row.token,row)
    if (sending) return
    sending=true
    for (const [key,item] of queue) {
      let result
      try {
        result = await send(item)
        localStorage.removeItem(key)
      } catch {
        retry ??= setTimeout(flush,30000)
      }
      queue.delete(key)
      try { reported(result) } catch {}
    }
    sending=false
  }
  function flush() {
    clearTimeout(retry)
    retry = null
    let keys
    try { keys=Object.keys(localStorage) } catch { return }
    for (const key of keys) {
      if (!key.startsWith(prefix)) continue
      try {
        const row = JSON.parse(localStorage.getItem(key))
        if (row?.kind==='play' && key===prefix+row.token) deliver(row)
      } catch {}
    }
  }
  function end(reason, now=performance.now()) {
    clearTimeout(timer)
    timer=null
    if (!active) return
    const {row,start,last,held} = active
    active = null
    status(false)
    const idle = !held && now-last>=5000
    row.durationMs = Math.max(0,Math.round((idle ? last : now)-start))
    row.reason = idle ? 'idle' : reason
    try { localStorage.setItem(prefix+row.token, JSON.stringify(row)) } catch {}
    deliver(row)
  }
  function expire() {
    timer=null
    if (!active || active.held) return
    const left = 5000-(performance.now()-active.last)
    if (left<=0) end('idle')
    else timer = setTimeout(expire,left)
  }
  addEventListener('message', e => {
    if (!bound || !bound.frame.isConnected || e.source!==bound.frame.contentWindow ||
        e.origin!==bound.origin || e.data?.instance!==bound.instance) return
    if (e.data.action!=='bind' || bound.port || e.ports.length!==1) return
    const port = bound.port = e.ports[0]
    bound.connected?.()
    port.onmessage = event => {
      if (port!==bound?.port || !bound.frame.isConnected) return
      receive(event.data)
    }
  })
  function receive({action,held,shortcut,at}) {
    if (action==='reload') { bound.port?.close(); bound.port=null }
    if (action==='leave' || action==='reload') return end(action)
    if (document.hidden) return
    if (action==='shortcut') return bound.shortcut?.(shortcut)
    if (bound.paused || action!=='input' || typeof held!=='boolean') return
    // Older injected scripts post every drag move. A held segment already includes that time.
    if (held && active?.held) return
    let now = performance.now()
    const sample=at-performance.timeOrigin
    if (active && Number.isFinite(sample) && sample<=now && now-sample<1000) {
      if (sample<active.last) return
      now=sample
    }
    if (active && !active.held && now-active.last>=5000) end('idle',now)
    if (!active) status(true)
    active ??= {start:now,row:{kind:'play',token:token(),id:bound.id,version:bound.version,
      ...bound.identity(),started:Date.now()}}
    active.last = now
    active.held = held
    // Check the latest deadline when the alarm fires, don't reset it on every event.
    if (!held && !timer) timer = setTimeout(expire,5000)
  }
  document.addEventListener('visibilitychange', () => document.hidden ? end('hidden') : flush())
  addEventListener('pagehide', () => end('close'))
  addEventListener('pageshow',flush)
  addEventListener('online',flush)
  flush()
  return {
    end,
    detach(reason) { end(reason); bound?.port?.close(); bound = null },
    pause(value) {
      if (!bound) return
      bound.paused=value
      if (value) end('switch')
    },
    attach(frame,game,url,identity,shortcut,connected) {
      end('switch')
      const instance = token()
      const {id,version} = game
      bound = {frame,origin:url.origin,instance,id,version,identity,shortcut,connected}
      url.searchParams.set('trial',instance)
      frame.src = url.href
    }
  }
}

// Only the old service sends the compatibility shell. A newly loaded main process serves the UI directly.
const shell = typeof document!=='undefined' && document.querySelector('#reviewCompanion')
if (shell) {
  const helper = companionOrigin('reviews')
  let retry
  const identity = () => ({who:pref('who'),nick:pref('nick'),guest:pref('guest')})
  addEventListener('message',e=>{
    if (e.source!==shell.contentWindow || e.origin!==helper) return
    if (typeof e.data?.catalogRequest==='string' && /^[a-f0-9]{32}$/.test(e.data.catalogRequest)) {
      const catalogRequest=e.data.catalogRequest
      fetch('/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
        .then(r=>r.json()).then(s=>reviewCatalog(s.projects,s.recoveryAPI===true))
        .catch(()=>null).then(rows=>shell.contentWindow.postMessage({catalogRequest,rows},helper))
    }
    if (e.data?.reviewReady) {
      shell.contentWindow.postMessage({preferences:identity()},helper)
      clearTimeout(retry)
      shell.hidden = false
      document.querySelector('#connecting').hidden = true
    }
    if (e.data?.reviewIdentity) {
      for (const k of ['who','nick','guest']) remember(k,e.data.reviewIdentity[k])
    }
  })
  async function openReview() {
    if (!shell.hidden) return
    shell.src = helper+'/reviews'+location.search
    retry = setTimeout(async()=>{
      if (!shell.hidden) return
      document.querySelector('#connecting').firstChild.textContent='试玩服务正在续接，稍后自动重试。'
      try {
        const r = await fetch('/api/state',{redirect:'error',signal:AbortSignal.timeout(3500)})
        if ((await r.json()).activityAPI && shell.hidden) return location.reload()
      } catch {}
      if (shell.hidden) openReview()
    },5000)
  }
  openReview()
}
