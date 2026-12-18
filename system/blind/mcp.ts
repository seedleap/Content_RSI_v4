// MCP server for one blind session. The session sees the game only as screenshots of a
// portrait phone and plays it only by touch. It never learns the address, the source or
// the review. Every call is written to the play record first, so the workshop can tell
// whether the session actually saw and touched the game before trusting its report.
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { Phone, screen, type Finger } from './phone.ts'
import { notePlay, type Play } from './record.ts'

const url = process.env.CONTENT_RSI_V4_BLIND_URL ?? ''
const record = process.env.CONTENT_RSI_V4_BLIND_RECORD ?? ''
const session = process.env.CONTENT_RSI_V4_BLIND_SESSION ?? ''
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const size = '宽 ' + screen.width + '、高 ' + screen.height

const number = (description:string, minimum:number, maximum:number) => ({type: 'number', description, minimum, maximum})
const finger = {
  action: {type: 'string', enum: ['tap', 'hold', 'drag'], description: 'tap 点按，hold 原地按住，drag 按下后拖向 to_x、to_y'},
  x: number('按下位置的横坐标，画面左上角为 0', 0, screen.width),
  y: number('按下位置的纵坐标', 0, screen.height),
  to_x: number('drag 的终点横坐标', 0, screen.width),
  to_y: number('drag 的终点纵坐标', 0, screen.height),
  ms: number('从按下到松手的毫秒数。tap 默认 80，hold 默认 800，drag 默认 600，最多 10000', 16, 10000),
  move_ms: number('drag 从起点移到终点所用的毫秒数，默认取 300 和 ms 中较小者，到达后停在终点直到松手', 16, 10000),
}
const tools = [
  {name: 'game_look', description: '查看竖屏手机上的游戏画面（' + size + '，与触控坐标一致，没有声音）。可先等待再截图，或按间隔连拍几张看动画。首次调用时打开游戏。',
    inputSchema: {type: 'object', properties: {
      wait: number('截图前等待的秒数，默认 0，最多 30', 0, 30),
      count: {type: 'integer', description: '连拍张数，默认 1，最多 8', minimum: 1, maximum: 8},
      interval: number('连拍间隔秒数，默认 0.5', 0.1, 5),
    }, additionalProperties: false}, annotations: {readOnlyHint: true, destructiveHint: false, idempotentHint: false}},
  {name: 'game_touch', description: '用手指触控游戏画面，坐标与 game_look 的画面一致，松手后返回一张画面。second 可同时再用一根手指，例如按住移动时点跳跃。',
    inputSchema: {type: 'object', properties: {
      ...finger,
      second: {type: 'object', description: '第二根手指，可选', properties: {
        ...finger, delay_ms: number('第一根手指按下后多少毫秒按下，默认 0', 0, 10000),
      }, required: ['action', 'x', 'y'], additionalProperties: false},
      wait: number('松手后等待多少秒再截图，默认 0.5，最多 10', 0, 10),
    }, required: ['action', 'x', 'y'], additionalProperties: false},
    annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: false}},
  {name: 'game_reopen', description: '关闭后重新打开游戏，像玩家重新进入。fresh 为 true 时清空本机数据，以新玩家身份打开。返回打开后的画面。',
    inputSchema: {type: 'object', properties: {
      fresh: {type: 'boolean', description: '是否以新玩家身份打开，默认 false'},
      wait: number('打开后等待多少秒再截图，默认 2，最多 30', 0, 30),
    }, additionalProperties: false}, annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: false}},
]

const phone = new Phone(url)
const seconds = (value:unknown, fallback:number, maximum:number) =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(maximum, Math.max(0, value)) : fallback
const clock = (s:number) => '+' + s.toFixed(1) + ' 秒'
async function frame(label:string) {
  const image = await phone.look()
  return [{type: 'text', text: label + '，画面 ' + clock(phone.since)}, {type: 'image', data: image.toString('base64'), mimeType: 'image/jpeg'}]
}
// The record is written before the result goes back, so it never claims less than was shown.
const note = (entry:Omit<Play, 'session'>) => { if (record) notePlay(record, {session, ...entry}) }

async function call(name:string, args:any) {
  if (!url || !session) throw new Error('试玩工具未配置本次游戏')
  if (name === 'game_look') {
    const count = Number.isSafeInteger(args?.count) ? Math.min(8, Math.max(1, args.count)) : 1
    const interval = seconds(args?.interval, 0.5, 5) || 0.1
    await sleep(seconds(args?.wait, 0, 30) * 1000)
    const content = []
    for (let i = 0; i < count; i++) {
      if (i) await sleep(interval * 1000)
      content.push(...await frame(count > 1 ? '第 ' + (i + 1) + ' 张' : '当前'))
    }
    note({tool: name, frames: count})
    return content
  }
  if (name === 'game_touch') {
    const {second, wait, ...first} = args ?? {}
    const fingers:Finger[] = second ? [first, second] : [first]
    const touches = await phone.touch(fingers)
    await sleep(seconds(wait, 0.5, 10) * 1000)
    const content = await frame((touches > 1 ? '两根手指' : '手指') + '已松开')
    note({tool: name, frames: 1, touches})
    return content
  }
  if (name === 'game_reopen') {
    await phone.open(args?.fresh === true)
    await sleep(seconds(args?.wait, 2, 30) * 1000)
    const content = await frame(args?.fresh === true ? '已以新玩家身份重新打开' : '已重新打开')
    note({tool: name, frames: 1})
    return content
  }
  throw new Error('未知工具 ' + name)
}

const send = (msg:object) => process.stdout.write(JSON.stringify({jsonrpc: '2.0', ...msg}) + '\n')
// One phone, one finger sequence at a time: calls run in the order they arrive.
let queue:Promise<unknown> = Promise.resolve()
async function handle(msg:any) {
  const {id, method, params} = msg
  if (id === undefined || id === null) return
  if (method === 'initialize') {
    const asked = params?.protocolVersion
    return send({id, result: {protocolVersion: versions.includes(asked) ? asked : versions[0],
      capabilities: {tools: {}}, serverInfo: {name: 'content-rsi-v4-blind', version: '1.0.0'}}})
  }
  if (method === 'ping') return send({id, result: {}})
  if (method === 'tools/list') return send({id, result: {tools}})
  if (method === 'tools/call') {
    const name = String(params?.name)
    const run = queue.then(() => call(name, params?.arguments))
    queue = run.catch(() => {})
    try {
      return send({id, result: {content: await run}})
    } catch (e) {
      const error = String((e as Error)?.message ?? e)
      try { note({tool: name, error: error.slice(0, 500)}) } catch { /* the record itself failed */ }
      return send({id, result: {isError: true, content: [{type: 'text', text: '试玩工具出错：' + error}]}})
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
let closing = false
const quit = () => {
  if (closing) return
  closing = true
  void phone.close().finally(() => process.exit(0))
  setTimeout(() => process.exit(0), 5000).unref()
}
input.on('close', quit)
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, quit)
