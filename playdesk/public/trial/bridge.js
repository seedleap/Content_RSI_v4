import {post} from '/reviews.js'
const desk = document.querySelector('meta[name=desk]').content
const channel = location.hash.slice(1)
if (parent !== window && /^[a-f0-9]{32}$/.test(channel)) {
  addEventListener('message', async e => {
    if (e.origin!==desk || e.source!==parent || e.data?.channel!==channel) return
    const {request,body,route} = e.data
    if (!(route==='/play' && body?.desk===true || route==='' && body?.kind==='play')) return
    try {
      const result = await post(body,route)
      parent.postMessage({channel,request,result},desk)
    } catch { parent.postMessage({channel,request,error:true},desk) }
  })
  parent.postMessage({channel,ready:true},desk)
}
