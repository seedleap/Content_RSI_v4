// Runs before game scripts in the preview response only. Never transmit input details.
(() => {
  const query = new URLSearchParams(location.search)
  const instance = query.get('trial')
  if (parent === window || !/^[a-f0-9]{32}$/.test(instance)) return
  const keys = new Set(), pointers = new Set()
  const {port1, port2} = new MessageChannel()
  const post = port1.postMessage.bind(port1)
  parent.postMessage({instance,action:'bind'}, TARGET_ORIGIN, [port2])
  let held=false, pendingWheel, wheelTimer
  function send(action, shortcut, at) {
    const next=!!(keys.size || pointers.size)
    if (action==='input' && held && next) return
    held=next
    post({action,held,shortcut,at})
  }
  const listen = (type, run) => addEventListener(type, e => {
    if (e.isTrusted) run(e)
  }, true)
  const clear = () => {
    keys.clear(); pointers.clear(); held=false
    clearTimeout(wheelTimer)
    pendingWheel=wheelTimer=null
  }
  listen('pointerdown', e => { pointers.add(e.pointerId); send('input') })
  listen('pointermove', e => {
    if (!e.buttons && pointers.delete(e.pointerId)) send('input')
  })
  for (const type of ['pointerup','pointercancel']) listen(type, e => {
    if (pointers.delete(e.pointerId)) send('input')
  })
  // Leading and trailing samples retain the last action time without a timer per wheel tick.
  listen('wheel', () => {
    if (held) return
    if (wheelTimer) { pendingWheel=performance.timeOrigin+performance.now(); return }
    send('input')
    wheelTimer=setTimeout(()=>{
      if (pendingWheel && !held) send('input',undefined,pendingWheel)
      pendingWheel=wheelTimer=null
    },120)
  })
  listen('keydown', e => {
    if (query.has('desk') && (e.code==='Escape' || e.altKey && ['ArrowLeft','ArrowRight','KeyR','KeyS'].includes(e.code))) {
      e.preventDefault()
      send('shortcut',e.code)
      return
    }
    if (!e.repeat) { keys.add(e.code); send('input') }
  })
  listen('keyup', e => { if (keys.delete(e.code)) send('input') })
  listen('blur', e => { if (e.target===window) { clear(); send('leave') } })
  listen('pagehide', () => { clear(); send('reload') })
  document.addEventListener('visibilitychange', () => { if (document.hidden) clear() })
})()
