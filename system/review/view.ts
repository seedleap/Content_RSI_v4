// The viewer command of one writing turn: watch [start] [seconds] | frame [at] [count] [interval].
// It only shows the review link that make passed in, in this session's own window of the
// workshop browser, which opens with the call and closes after it. Pictures go to .tmp/ in the
// working directory. Every call is written to the viewing record, so the workshop can tell
// whether the session actually received frames of the video.
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BrokerClient, ensureBroker } from './client.ts'
import { noteViewing } from './record.ts'
import type { Frame } from './viewer.ts'

const clock = (t:number) => {
  const ms = Number.isFinite(t) ? Math.max(0, Math.round(t * 1000)) : 0
  const minutes = String(Math.floor(ms / 60000)).padStart(2, '0')
  const seconds = String(Math.floor(ms / 1000) % 60).padStart(2, '0')
  return minutes + ':' + seconds + '.' + String(ms % 1000).padStart(3, '0')
}
export const label = (f:Frame) => '画面 ' + clock(f.time)

type Info = {title?:string, author?:string, description?:string, subtitles?:string[], parts?:{page:number, title:string, duration:number}[]}
function about(info:Info, duration:number) {
  const parts = Array.isArray(info.parts) && info.parts.length > 1
    ? '分P：' + info.parts.map(p => p.page + '.' + p.title + '(' + clock(p.duration) + ')').join('；') : ''
  return ['标题：' + (info.title ?? ''), info.author ? 'UP 主：' + info.author : '', '时长：' + clock(duration),
    '字幕：' + (info.subtitles?.length ? info.subtitles.join('、') : '页面未提供，可从画面内文字和简介获取信息'),
    info.description ? '简介：' + info.description : '', parts].filter(Boolean).join('\n')
}

export type Target = {url:string, session:string, socket:string, profile:string, record:string}
export async function connect({url, session, socket, profile}:Target) {
  if (!url || !session || !socket || !profile) throw new Error('观看工具未配置本次测评')
  const client = await ensureBroker(socket, profile)
  await client.request('hello', {session, url}, 10000)
  return client
}
// Room for starting Chrome and loading the page, on top of the playback itself.
const wait = 120000
type Watch = {start?:number, seconds?:number}
type Still = {at?:number, count?:number, interval?:number}
// The record is written before the result goes back, so it never claims less than was shown.
export async function watch(client:BrokerClient, record:string, {start, seconds}:Watch):Promise<{text:string, frames:Frame[]}> {
  const r = await client.request('watch', {start, seconds, info: true}, wait + (Number.isFinite(seconds) ? seconds! : 60) * 1500)
  const lines = r.subtitles.lines.map((c:any) => '[' + clock(c.from) + '] ' + c.text)
  const text = [r.info ? about(r.info, r.duration) : '',
    '已看 ' + clock(r.from) + '–' + clock(r.to) + ' / ' + clock(r.duration) + (r.ended ? '，测评已播完' : ''),
    ...r.notes, lines.length ? '字幕：\n' + lines.join('\n') : '本段没有字幕'].filter(Boolean).join('\n')
  noteViewing(record, {tool: 'review_watch', frames: r.frames.length, from: r.from, to: r.to, duration: r.duration})
  return {text, frames: r.frames}
}
export async function frame(client:BrokerClient, record:string, {at, count, interval}:Still):Promise<{text:string, frames:Frame[]}> {
  const {status, frames, info} = await client.request('frame', {at, count, interval, info: true}, wait)
  const end = frames.length < (count ?? 1) ? '，已到片尾，返回 ' + frames.length + ' 张' : ''
  const text = [info ? about(info, status.duration) : '', '当前 ' + clock(status.time) + ' / ' + clock(status.duration) + end]
    .filter(Boolean).join('\n')
  noteViewing(record, {tool: 'review_frame', frames: frames.length, from: frames[0]?.time, to: frames.at(-1)?.time, duration: status.duration})
  return {text, frames}
}

async function main([op, ...values]:string[]) {
  const env = (key:string) => process.env['CONTENT_RSI_V4_REVIEW_' + key] ?? ''
  const target = {url: env('URL'), session: env('SESSION'), socket: env('SOCKET'), profile: env('PROFILE'), record: env('RECORD')}
  const [at, n, interval] = values.map(Number)
  let client:BrokerClient|undefined
  try {
    if (op !== 'watch' && op !== 'frame') throw new Error('用法：watch [起始秒] [时长] 或 frame [起始秒] [张数] [间隔秒]')
    client = await connect(target)
    const seen = op === 'watch' ? await watch(client, target.record, {start: at, seconds: n})
      : await frame(client, target.record, {at, count: n, interval})
    console.log(seen.text)
    const output = mkdtempSync(join('.tmp', 'frames-'))
    for (const [i, f] of seen.frames.entries()) {
      const file = join(output, (i + 1) + '.jpg')
      writeFileSync(file, Buffer.from(f.data, 'base64'))
      console.log(label(f) + '\n' + file)
    }
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e)
    if (target.record) noteViewing(target.record, {tool: 'review_' + op, error: error.slice(0, 500)})
    console.error('观看工具出错：' + error)
    process.exitCode = 1
  } finally { client?.close() }
}
if (process.argv[1] && import.meta.filename === process.argv[1]) void main(process.argv.slice(2))
