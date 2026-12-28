// 素材库在本机的样子：一条视频一个文件夹，里面是 material.json、frames/ 和能拿到时的原片，另有一页 素材库.html 供人看。
// 只留本机，不进 Git。制作只从这里取可用的素材，不再打开视频网站。
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { home, readJSON, sha, writeJSON } from '../workshop/files.ts'
import { videoKey } from '../review/link.ts'
import type { Reference } from '../workshop/game.ts'
import { original, pictures, type Checked, type Shot } from './capture.ts'
import { page } from './page.ts'

// waiting 准备中　ready 可用　failed 拿不到
export type State = 'waiting'|'ready'|'failed'
// lowered 是这次试过但没成、因此降下来的清晰度。
export type Try = {at:string, seconds:number, problem?:string, lowered?:string[]}
export type Material = {
  // input 是标准链接或本地视频的绝对路径，from 是清单里的那一行。
  id:string, input:string, from?:string, addedAt:string, state:State,
  // 每次取画面的结果。nextAt 之前不再试，left 是还能自动重试几次。
  tries:Try[], left:number, nextAt?:number, problem?:string,
  readyAt?:string, title?:string, author?:string, description?:string, duration?:number, every?:number, check?:Checked, size?:string, level?:string, login?:string,
  subtitles?:Shot['subtitles'],
}

export const materialsRoot = () => resolve(process.env.CONTENT_RSI_V4_MATERIALS_DIR || join(home,'.Content_RSI_v4/materials'))
export const idOf = (input:string) => (/^https:/.test(input) && videoKey(input)) || (/^https:/.test(input) ? 'link-' : 'file-')+sha(input).slice(0,12)

export function openMaterials(dir = materialsRoot()) {
  const of = (id:string) => join(dir,id), file = (id:string) => join(of(id),'material.json')
  const list = () => !existsSync(dir) ? [] : readdirSync(dir).filter(id => existsSync(file(id))).map(id => readJSON<Material>(file(id)))
    .sort((a,b) => a.addedAt.localeCompare(b.addedAt) || a.id.localeCompare(b.id))
  return {
    dir, of, list,
    get:(id:string) => existsSync(file(id)) ? readJSON<Material>(file(id)) : undefined,
    // 有原视频时给出路径。
    video(id:string) {
      const name = existsSync(of(id)) && readdirSync(of(id)).find(n => n.startsWith(original+'.'))
      return name ? join(of(id),name) : undefined
    },
    save(m:Material) {
      mkdirSync(of(m.id),{recursive:true,mode:0o700})
      writeJSON(file(m.id),m)
    },
    // 给人看的一页，随状态更新。
    publish() {
      const tmp = join(dir,'.页面-'+randomUUID())
      writeFileSync(tmp,page(dir,list()),{mode:0o600})
      renameSync(tmp,join(dir,'素材库.html'))
    },
    page:join(dir,'素材库.html'),
    // 交给制作的东西。没有就是画面已被人移走，要重新取。
    reference(m:Material):Reference|undefined {
      const video = this.video(m.id), folder = join(of(m.id),'frames'), frames = existsSync(folder) && pictures(folder).length ? folder : undefined
      if (m.state!=='ready' || (!video && !frames)) return
      const {title,author,description,duration,every,subtitles} = m
      return {id:m.id,url:m.input.startsWith('https:') ? m.input : '',...(video ? {video} : {}),...(frames ? {frames} : {}),
        about:{title,author,description,duration,...(video ? {} : {every}),...(subtitles?.length ? {subtitles} : {})}}
    },
  }
}
export type Materials = ReturnType<typeof openMaterials>
