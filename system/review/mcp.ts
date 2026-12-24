// MCP server for one writing turn. It only shows the review link that make passed
// in, in this session's own window of the workshop browser, which opens on first use
// and closes when idle or when the turn ends. Every viewing call is written to the viewing
// record, so the workshop can tell whether the session actually received frames of the video.
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { BrokerClient, ensureBroker, frameCount, frameInterval, watchFrames, watchRate } from './client.ts'
import { noteViewing, type Viewing } from './record.ts'
import type { Frame } from './viewer.ts'

const url = process.env.CONTENT_RSI_V4_REVIEW_URL ?? ''
const session = process.env.CONTENT_RSI_V4_REVIEW_SESSION ?? ''
const socket = process.env.CONTENT_RSI_V4_REVIEW_SOCKET ?? ''
const record = process.env.CONTENT_RSI_V4_REVIEW_RECORD ?? ''
const profile = process.env.CONTENT_RSI_V4_REVIEW_PROFILE ?? ''
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']

const number = (description:string, minimum:number, maximum:number) => ({type: 'number', description, minimum, maximum})
const tools = [
  {name: 'review_watch', description: '播放测评原视频的一段，返回途中均匀截取的画面和这段的网页字幕，播完暂停。每张画面标注播放器时间。本回合首次调用时附带标题、简介、时长和分P。',
    inputSchema: {type: 'object', properties: {
      start: number('起始秒数，省略则接着上次', 0, 86400),
      seconds: number('播放秒数，默认 60，最多 180', 1, 180),
      frames: {type: 'integer', description: `截取画面数，默认 ${watchFrames.default}，最多 ${watchFrames.maximum}，0 只读字幕`, ...watchFrames},
      rate: {type: 'number', description: '倍速，默认 1，0.25 到 2', ...watchRate},
    }, additionalProperties: false}},
  {name: 'review_frame', description: '暂停查看测评原视频的高清画面。从 at 起每隔 interval 秒取一张，共 count 张，停在最后一张，到片尾提前结束。本回合首次调用时附带标题、简介、时长和分P。',
    inputSchema: {type: 'object', properties: {
      at: number('首张所在秒数，支持小数，省略则取当前位置', 0, 86400),
      count: {type: 'integer', description: `张数，默认 1，最多 ${frameCount.maximum}`, ...frameCount},
      interval: {type: 'number', description: '间隔秒数，默认 0.1。小于视频帧间隔时画面可能相同', ...frameInterval},
    }, additionalProperties: false}},
].map(tool => ({...tool, annotations: {readOnlyHint: true, destructiveHint: false, idempotentHint: false}}))

const clock = (t:number) => {
  const ms = Number.isFinite(t) ? Math.max(0, Math.round(t * 1000)) : 0
  const minutes = String(Math.floor(ms / 60000)).padStart(2, '0')
  const seconds = String(Math.floor(ms / 1000) % 60).padStart(2, '0')
  return minutes + ':' + seconds + '.' + String(ms % 1000).padStart(3, '0')
}
const image = (f:Frame) => [{type: 'text', text: '画面 ' + clock(f.time)}, {type: 'image', data: f.data, mimeType: 'image/jpeg'}]

type Info = {title?:string, author?:string, description?:string, subtitles?:string[], parts?:{page:number, title:string, duration:number}[]}
function about(info:Info, duration:number) {
  const parts = Array.isArray(info.parts) && info.parts.length > 1
    ? '分P：' + info.parts.map(p => p.page + '.' + p.title + '(' + clock(p.duration) + ')').join('；') : ''
  return ['标题：' + (info.title ?? ''), info.author ? 'UP 主：' + info.author : '', '时长：' + clock(duration),
    '字幕：' + (info.subtitles?.length ? info.subtitles.join('、') : '页面未提供，可从画面内文字和简介获取信息'),
    info.description ? '简介：' + info.description : '', parts].filter(Boolean).join('\n')
}

let client:BrokerClient|undefined
async function broker() {
  if (!url || !session || !socket || !profile) throw new Error('观看工具未配置本次测评')
  if (client && !client.closed) return client
  const next = await ensureBroker(socket, profile)
  await next.request('hello', {session, url}, 10000)
  client = next
  return next
}

// The record is written before the result goes back, so it never claims less than was shown.
const note = (entry:Viewing) => { if (record) noteViewing(record, entry) }
let introduced = false
async function call(name:string, args:any) {
  // Room for starting Chrome and loading the page, on top of the playback itself.
  const wait = 120000
  const b = await broker()
  const info = !introduced
  if (name === 'review_watch') {
    const seconds = Number(args?.seconds ?? 60), rate = Number(args?.rate ?? 1)
    const {start, frames} = args ?? {}
    const r = await b.request('watch', {start, seconds: args?.seconds, frames, rate: args?.rate, info},
      wait + (Number.isFinite(seconds / rate) ? seconds / rate * 1500 : 360000))
    const lines = r.subtitles.lines.map((c:any) => '[' + clock(c.from) + '] ' + c.text)
    const text = [r.info ? about(r.info, r.duration) : '',
      '已看 ' + clock(r.from) + '–' + clock(r.to) + ' / ' + clock(r.duration) + (r.ended ? '，测评已播完' : ''),
      ...r.notes, lines.length ? '字幕：\n' + lines.join('\n') : '本段没有字幕'].filter(Boolean).join('\n')
    note({tool: name, frames: r.frames.length, from: r.from, to: r.to, duration: r.duration})
    introduced ||= Boolean(r.info)
    return [{type: 'text', text}, ...r.frames.flatMap(image)]
  }
  if (name === 'review_frame') {
    const r = await b.request('frame', {at: args?.at, count: args?.count, interval: args?.interval, info}, wait)
    const {status, frames} = r
    const end = frames.length < (args?.count ?? 1) ? '，已到片尾，返回 ' + frames.length + ' 张' : ''
    const text = [r.info ? about(r.info, status.duration) : '', '当前 ' + clock(status.time) + ' / ' + clock(status.duration) + end]
      .filter(Boolean).join('\n')
    note({tool: name, frames: frames.length, from: frames[0]?.time, to: frames.at(-1)?.time, duration: status.duration})
    introduced ||= Boolean(r.info)
    return [{type: 'text', text}, ...frames.flatMap(image)]
  }
  throw new Error('未知工具 ' + name)
}

// Optional reading is independent of browser playback and never counts as viewing.
const design = ['核心玩法与体验', '成长经济与长期目标', '留存与回访'].map((name,i) => ({
  name, uri: 'design://' + ['play','growth','return'][i], mimeType: 'text/markdown',
}))

const send = (msg:object) => process.stdout.write(JSON.stringify({jsonrpc: '2.0', ...msg}) + '\n')
async function handle(msg:any) {
  const {id, method, params} = msg
  if (id === undefined || id === null) return
  if (method === 'initialize') {
    const asked = params?.protocolVersion
    return send({id, result: {protocolVersion: versions.includes(asked) ? asked : versions[0],
      capabilities: {tools: {}, resources: {}}, serverInfo: {name: 'content-rsi-v4-review', version: '2.0.0'}}})
  }
  if (method === 'ping') return send({id, result: {}})
  if (method === 'resources/list') return send({id, result: {resources: design}})
  if (method === 'resources/templates/list') return send({id, result: {resourceTemplates: []}})
  if (method === 'resources/read') {
    const item = design.find(entry => entry.uri === params?.uri)
    if (item) {
      const {uri, name, mimeType} = item
      try {
        const text = readFileSync(new URL('../../.agents/skills/loopit-content-iteration/references/design/'+name+'.md', import.meta.url), 'utf8')
        return send({id, result: {contents: [{uri, mimeType, text}]}})
      } catch { /* optional reference unavailable */ }
    }
    return send({id, error: {code: -32002, message: '设计参考不可用'}})
  }
  if (method === 'tools/list') return send({id, result: {tools}})
  if (method === 'tools/call') {
    const name = String(params?.name)
    try {
      return send({id, result: {content: await call(name, params?.arguments)}})
    } catch (e) {
      const error = String((e as Error)?.message ?? e)
      try { note({tool: name, error: error.slice(0, 500)}) } catch { /* the record itself failed */ }
      return send({id, result: {isError: true, content: [{type: 'text', text: '观看工具出错：' + error}]}})
    }
  }
  send({id, error: {code: -32601, message: 'Method not found'}})
}

// The interactive author calls the same viewer and gets scratch images instead of MCP blocks.
if(process.argv[2]==='--view'){
  const [op,...values]=process.argv.slice(3)
  const [at,n,interval]=values.map(Number)
  const name='review_'+op
  try{
    const content=await call(name,op==='watch'?{start:at,seconds:n}:{at,count:n,interval})
    const output=mkdtempSync(join('.tmp','frames-'))
    for(const [i,item] of content.entries()){
      if(item.type==='text')console.log(item.text)
      else {
        const file=join(output,i+'.jpg')
        writeFileSync(file,Buffer.from(item.data,'base64'))
        console.log(file)
      }
    }
  }catch(e){
    note({tool:name,error:String(e).slice(0,500)})
    throw e
  }finally{client?.close()}
}else{
  const input = createInterface({input: process.stdin, crlfDelay: Infinity})
  input.on('line', line => {
    let msg
    try { msg = JSON.parse(line) } catch { return }
    void handle(msg)
  })
  input.on('close', () => { client?.close(); setTimeout(() => process.exit(0), 200).unref() })
}
