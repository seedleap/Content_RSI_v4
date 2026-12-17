// MCP server for the first Codex turn. It can only show the review link that
// make passed in, in this session's own Chrome window.
import { createInterface } from 'node:readline'
import { BrokerClient, ensureBroker, frameCount, frameInterval, watchFrames, watchRate } from './client.ts'
import type { Frame } from './viewer.ts'

const url = process.env.CONTENT_RSI_V4_REVIEW_URL ?? ''
const session = process.env.CONTENT_RSI_V4_REVIEW_SESSION ?? ''
const socket = process.env.CONTENT_RSI_V4_REVIEW_SOCKET ?? ''
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']

const number = (description:string, minimum:number, maximum:number) => ({type: 'number', description, minimum, maximum})
const tools = [
  {name: 'review_open', description: '在本会话独立的 Chrome 后台窗口打开给定测评，不抢焦点。声音遵循 Chrome 和播放器设置。返回标题、简介、时长、分P、字幕和当前画面。可重复调用。',
    inputSchema: {type: 'object', properties: {start: number('从第几秒开始，默认从头或上次看到的位置', 0, 86400)}, additionalProperties: false}},
  {name: 'review_watch', description: '从当前位置（或 start）连续播放一段，返回途中均匀截取的画面和这段的网页字幕，播完自动暂停。按顺序多次调用即可看完整个测评。',
    inputSchema: {type: 'object', properties: {
      start: number('起始秒数，省略则接着上次', 0, 86400),
      seconds: number('本段播放秒数，默认 60，最多 180', 1, 180),
      frames: {type: 'integer', description: `本段截取画面数，默认 ${watchFrames.default}，最多 ${watchFrames.maximum}`, ...watchFrames},
      rate: {type: 'number', description: '播放倍速，默认 1，0.25 到 2', ...watchRate},
    }, additionalProperties: false}},
  {name: 'review_frame', description: '在暂停状态下查看一张或连续多张高清画面，逐张标注播放器时间，停在最后一张。到片尾提前结束。',
    inputSchema: {type: 'object', properties: {
      at: number('首张所在秒数，支持小数，省略则从当前位置开始', 0, 86400),
      count: {type: 'integer', description: '画面数，默认 1，最多 16', ...frameCount},
      interval: {type: 'number', description: '相邻画面的间隔秒数，默认 0.1。小于视频帧间隔时画面可能相同', ...frameInterval},
    }, additionalProperties: false}},
  {name: 'review_close', description: '看完后关闭本会话的测评窗口。之后如需回看可再次 review_open。',
    inputSchema: {type: 'object', properties: {}, additionalProperties: false}},
].map(tool => ({...tool, annotations: {readOnlyHint: true, destructiveHint: false, idempotentHint: false}}))

const clock = (t:number) => {
  const ms = Number.isFinite(t) ? Math.max(0, Math.round(t * 1000)) : 0
  const minutes = String(Math.floor(ms / 60000)).padStart(2, '0')
  const seconds = String(Math.floor(ms / 1000) % 60).padStart(2, '0')
  return minutes + ':' + seconds + '.' + String(ms % 1000).padStart(3, '0')
}
const image = (f:Frame) => [{type: 'text', text: '画面 ' + clock(f.time)}, {type: 'image', data: f.data, mimeType: 'image/jpeg'}]

let client:BrokerClient|undefined
async function broker() {
  if (!url || !session || !socket) throw new Error('观看工具未配置本次测评')
  if (client && !client.closed) return client
  const next = await ensureBroker(socket)
  await next.request('hello', {session, url}, 10000)
  client = next
  return next
}

async function call(name:string, args:any) {
  const wait = Number(process.env.CONTENT_RSI_V4_CHROME_WAIT_MS ?? 180000) + 120000
  const b = await broker()
  if (name === 'review_open') {
    const {info, status, frame} = await b.request('open', {start: args?.start}, wait)
    const parts = Array.isArray(info.parts) && info.parts.length > 1
      ? '\n分P：' + info.parts.map((p:any) => p.page + '.' + p.title + '(' + clock(p.duration) + ')').join('；') : ''
    const text = ['标题：' + (info.title ?? status.title ?? ''), info.author ? 'UP 主：' + info.author : '',
      '时长：' + clock(status.duration) + '，当前 ' + clock(status.time) + '，画面 ' + status.width + 'x' + status.height,
      '字幕：' + (info.subtitles?.length ? info.subtitles.join('、') : '页面未提供，可从画面内文字和简介获取信息'),
      info.description ? '简介：' + info.description : ''].filter(Boolean).join('\n') + parts
    return [{type: 'text', text}, ...image(frame)]
  }
  if (name === 'review_watch') {
    const seconds = Number(args?.seconds ?? 60), rate = Number(args?.rate ?? 1)
    const r = await b.request('watch', args ?? {}, wait + (Number.isFinite(seconds / rate) ? seconds / rate * 1500 : 360000))
    const lines = r.subtitles.lines.map((c:any) => '[' + clock(c.from) + '] ' + c.text)
    const text = ['已看 ' + clock(r.from) + '–' + clock(r.to) + ' / ' + clock(r.duration) + (r.ended ? '，测评已播完' : ''),
      ...r.notes, lines.length ? '字幕：\n' + lines.join('\n') : '本段没有字幕'].join('\n')
    return [{type: 'text', text}, ...r.frames.flatMap(image)]
  }
  if (name === 'review_frame') {
    const {status, frames} = await b.request('frame', {at: args?.at, count: args?.count, interval: args?.interval}, wait)
    const end = frames.length < (args?.count ?? 1) ? '，已到片尾，返回 ' + frames.length + ' 张' : ''
    return [{type: 'text', text: '当前 ' + clock(status.time) + ' / ' + clock(status.duration) + end}, ...frames.flatMap(image)]
  }
  if (name === 'review_close') {
    const {closed} = await b.request('close', {}, 30000)
    return [{type: 'text', text: closed ? '已关闭本会话的测评窗口' : '本会话没有打开的测评窗口'}]
  }
  throw new Error('未知工具 ' + name)
}

const send = (msg:object) => process.stdout.write(JSON.stringify({jsonrpc: '2.0', ...msg}) + '\n')
async function handle(msg:any) {
  const {id, method, params} = msg
  if (id === undefined || id === null) return
  if (method === 'initialize') {
    const asked = params?.protocolVersion
    return send({id, result: {protocolVersion: versions.includes(asked) ? asked : versions[0],
      capabilities: {tools: {}}, serverInfo: {name: 'content-rsi-v4-review', version: '1.0.0'},
      instructions: '只用这些工具观看本次制作的测评。看完调用 review_close。'}})
  }
  if (method === 'ping') return send({id, result: {}})
  if (method === 'tools/list') return send({id, result: {tools}})
  if (method === 'tools/call') {
    try {
      return send({id, result: {content: await call(String(params?.name), params?.arguments)}})
    } catch (e) {
      return send({id, result: {isError: true, content: [{type: 'text', text: '观看工具出错：' + String((e as Error)?.message ?? e)}]}})
    }
  }
  send({id, error: {code: -32601, message: 'Method not found'}})
}

const input = createInterface({input: process.stdin, crlfDelay: Infinity})
input.on('line', line => {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  void handle(msg)
})
input.on('close', () => { client?.close(); setTimeout(() => process.exit(0), 200).unref() })
