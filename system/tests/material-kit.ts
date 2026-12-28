// 在测试自己的目录里放一条备好的素材，make 和队列直接用它，不开浏览器也不联网。
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { idOf, openMaterials } from '../material/store.ts'

// 首轮提示词里顶替链接那一行的话。
export const asked = (template:string, files=['reference.mp4','reference.json']) => template.replace(/^.*\{\{review_url\}\}.*$/m,files[0]==='reference'
  ? '参考当前目录下 reference/ 里的视频画面，它们从头到尾按时间排好，文件名是毫秒，没有声音。标题和简介在 reference.json。'
  : '参考当前目录下的 '+files[0]+' 视频，标题和简介在 '+files[1]+'。')

// 不给 video 时和抖音一样，只有画面。
export function putMaterial(dir:string, url:string, more:{title?:string,description?:string,video?:string}={}) {
  const store = openMaterials(dir), id = idOf(url), {video,...about} = more
  mkdirSync(join(store.of(id),'frames'),{recursive:true})
  for (const ms of [0,500,1000]) writeFileSync(join(store.of(id),'frames',String(ms).padStart(8,'0')+'.jpg'),'frame '+ms)
  if (video!==undefined) writeFileSync(join(store.of(id),'原片.mp4'),video)
  store.save({id,input:url,addedAt:'2026-12-28T00:00:00.000Z',state:'ready',tries:[],left:2,title:'测试测评',duration:1.2,every:0.5,
    check:{frames:3,first:0,last:1,gap:0.5,blank:0,still:0},...about})
  return id
}
