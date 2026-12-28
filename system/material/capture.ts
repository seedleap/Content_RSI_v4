// 把一条视频变成素材：按时间排好的画面。本地视频和能下载的链接从原片抽取，其余由工坊浏览器从头顺播一遍边播边存。
// 几种来源用同一套检查，画面覆盖全片、不是黑屏、确实在动才算可用。
import { spawn } from 'node:child_process'
import { constants, copyFileSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { browserDown, captureReview, downloadReview } from '../review/client.ts'
import { spacing } from '../review/viewer.ts'
import { cleanEnv, environmentFailure, SetupError } from '../workshop/runtime.ts'

export type Shot = {folder:string, duration:number, every:number, title?:string, author?:string, description?:string,
  subtitles:{from:number, to:number, text:string}[]}
export type Checked = {frames:number, first:number, last:number, gap:number, blank:number, still:number}

// 原视频在素材文件夹里的名字，不含扩展名。链接只能顺播时没有这个文件。
export const original = '原片'
export const timeOf = (name:string) => Number(name.slice(0,-4))/1000
export const pictures = (folder:string) => readdirSync(folder).filter(name => /^\d{8,}\.jpg$/.test(name)).sort()

function tool(cmd:'ffmpeg'|'ffprobe', args:string[], signal:AbortSignal, input?:Iterable<Buffer>) {
  return new Promise<Buffer>((ok,fail) => {
    const child = spawn(cmd,['-v','error',...args],{env:cleanEnv(),signal,windowsHide:true}), out:Buffer[] = []
    let problem = ''
    child.stdout.on('data',data => out.push(data))
    child.stderr.on('data',data => { problem = (problem+data).slice(-400) })
    child.once('error',e => fail((e as NodeJS.ErrnoException).code==='ENOENT' ? new SetupError('没有找到 '+cmd+'，请先安装 ffmpeg') : e))
    child.once('close',code => code ? fail(new Error(cmd+' 退出 '+code+'：'+problem.trim())) : ok(Buffer.concat(out)))
    // ffmpeg 提前退出时写不进去，原因以它的报错为准。
    void pipeline(Readable.from(input ?? []),child.stdin).catch(() => {})
  })
}

// 抖音下载不了，直接顺播。其他网站先下载原视频，画面从原片抽，又快又清楚，声音也在，下载不了再顺播。
export async function fromLink(url:string, dir:string, signal:AbortSignal, profile?:string):Promise<Shot> {
  if (!/(?:^|\.)(?:ies)?douyin\.com$/i.test(new URL(url).hostname)) try {
    const {file,title,author,description} = await downloadReview(url,{signal,profile})
    return {...await fromFile(file,dir,signal),title,author,description}
  } catch (e) {
    signal.throwIfAborted()
    if (environmentFailure(e) || browserDown((e as Error).message)) throw e
  }
  const {info,...shot} = await captureReview(url,dir,{signal,profile})
  return {...shot,title:info.title,author:info.author,description:info.description}
}

async function lengthOf(file:string, signal:AbortSignal) {
  const duration = Number(String(await tool('ffprobe',['-show_entries','format=duration','-of','csv=p=0',file],signal)).trim())
  if (!(duration>0)) throw new Error('读不出视频时长')
  return duration
}
const scale = "scale='min(1,1280/max(iw,ih))*iw':-2"
// 判断视频类型时看的画面张数。
export const glances = 12
// 只抽几张看个大概，不像备素材那样抽满全片。命名和素材的画面一样。
// 声音比画面长时，末尾几处没有画面，跳过就是。一张都取不到才算失败。
export async function glance(file:string, folder:string, signal:AbortSignal) {
  const duration = await lengthOf(file,signal)
  let problem:unknown
  for (let i = 0; i<glances; i++) {
    const at = (i+0.5)*duration/glances
    try { await tool('ffmpeg',['-ss',at.toFixed(3),'-i',file,'-an','-sn','-vf',scale,'-frames:v','1','-q:v','4',
      join(folder,String(Math.round(at*1000)).padStart(8,'0')+'.jpg')],signal) }
    catch (e) { signal.throwIfAborted(); if (e instanceof SetupError) throw e; problem = e }
  }
  if (!pictures(folder).length) throw problem ?? new Error('视频里取不出画面')
}

// 原片也放进素材里，用户之后移走原文件也不影响。
export async function fromFile(file:string, dir:string, signal:AbortSignal):Promise<Shot> {
  const duration = await lengthOf(file,signal)
  const every = spacing(duration), folder = join(dir,'look')
  mkdirSync(folder)
  await tool('ffmpeg',['-i',file,'-an','-sn','-vf',
    `select='isnan(prev_selected_t)+gte(t-prev_selected_t,${every-0.001})',${scale},settb=1/1000`,
    '-fps_mode','passthrough','-enc_time_base','1/1000','-q:v','4','-frame_pts','1',join(folder,'%08d.jpg')],signal)
  copyFileSync(file,join(dir,original+extname(file).toLowerCase()),constants.COPYFILE_FICLONE)
  return {folder,duration,every,subtitles:[]}
}

// 每张缩成 16×9 的灰度图来看有没有内容、动没动。
const size = 16*9
export async function check(shot:Pick<Shot,'folder'|'duration'>, signal:AbortSignal):Promise<Checked> {
  const names = pictures(shot.folder), times = names.map(timeOf)
  if (!names.length) throw new Error('没有取到画面')
  const small = await tool('ffmpeg',['-f','image2pipe','-c:v','mjpeg','-i','pipe:0','-vf',`scale=16:9:flags=area,format=gray`,
    '-fps_mode','passthrough','-f','rawvideo','pipe:1'],signal,(function*() { for (const name of names) yield readFileSync(join(shot.folder,name)) })())
  if (small.length!==names.length*size) throw new Error('有画面打不开：'+names.length+' 张里读出 '+Math.floor(small.length/size)+' 张')
  let blank = 0, gap = 0, still = 0, since = 0
  let held:Buffer|undefined
  for (const [i,time] of times.entries()) {
    const px = small.subarray(i*size,(i+1)*size), mean = px.reduce((a,b) => a+b,0)/size
    if (Math.sqrt(px.reduce((a,b) => a+(b-mean)**2,0)/size)<2) blank++
    if (i) gap = Math.max(gap,time-times[i-1])
    // 和这一段静止画面的第一张比，慢慢变化的也算在动。
    if (!held || px.reduce((a,b,n) => a+Math.abs(b-held![n]),0)/size>=1) { held = px; since = time }
    still = Math.max(still,time-since)
  }
  const round = (n:number) => Math.round(n*100)/100
  return {frames:names.length,first:round(times[0]),last:round(times.at(-1)!),gap:round(gap),blank,still:round(still)}
}

const clock = (t:number) => Math.floor(t/60)+':'+String(Math.floor(t%60)).padStart(2,'0')
// 不合格的原因，合格时没有。
export function flaw(duration:number, c:Checked):string|undefined {
  if (c.first>1) return '开头缺画面：第一张在 '+clock(c.first)
  if (duration-c.last>1.5) return '结尾缺画面：全长 '+clock(duration)+'，最后一张在 '+clock(c.last)
  if (c.gap>2) return '中间有 '+c.gap.toFixed(1)+' 秒没有画面'
  if (c.blank>c.frames/2) return '大半是黑屏：'+c.frames+' 张里 '+c.blank+' 张没有内容'
  if (c.still>=duration*0.9) return '画面没有动'
}
