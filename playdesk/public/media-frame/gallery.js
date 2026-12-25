import {mountFiles,mountMaterials} from '/materials/index.js'
const desk=document.querySelector('meta[name=desk]').content
const host=document.querySelector('main')
const nonce=location.hash.slice(1)
if (parent!==window && /^[a-f0-9]{32}$/.test(nonce)) {
  const {port1,port2}=new MessageChannel()
  parent.postMessage({preview:nonce},desk,[port2])
  let release
  port1.onmessage=({data})=>{
    if (release) return
    if (data.file instanceof File) {
      host.classList.toggle('pk-compact',!!data.compact)
      release=mountFiles(host,[data.file])
    } else {
      const {id,version,slot}=data
      if (slot!=='main' && !Number.isSafeInteger(slot)) return
      release=mountMaterials(host,{id,version,asset:true},{mainOnly:slot==='main',message:slot})
    }
    const report=()=>port1.postMessage({open:!!document.querySelector('dialog[open]'),height:host.offsetHeight})
    new ResizeObserver(report).observe(host)
    new MutationObserver(report).observe(document.body,{childList:true})
    report()
  }
  addEventListener('pagehide',()=>{release?.();port1.close()},{once:true})
}
