// 仅在开发机运行，Runner 入口 game.ts 不监听端口。
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { Server } from '@colyseus/core'
import { WebSocketTransport } from '@colyseus/ws-transport'
import { register } from 'tsx/esm/api'
import { createServer as createVite } from 'vite'

register({ tsconfig: fileURLToPath(new URL('tsconfig.json', import.meta.url)) })
const { gamePlugin } = await import('./game.ts')
// 开启内购的作品接本机模拟平台，其余作品的本机房间没有云端，和以前一样。
// 分享页自测用 LP_LOCAL_CLOUD=1 给所有作品接上：线上房间一直有云端，游客只是没有 uid。
const project = fileURLToPath(new URL('..', import.meta.url))
const dock = process.env.LP_LOCAL_CLOUD === '1' || existsSync(new URL('../public/commerce.json', import.meta.url))
  ? await (await import('./localDock.mjs')).createLocalDock(project) : undefined
const host = '127.0.0.1'
const http = createServer()
// Content_RSI_v3 验收专用。只在父进程通过 IPC 启动时可用，不开放 HTTP 控制接口。
if (process.env.CONTENT_RSI_V3_PROBE === '1' && process.send) {
  let down = false
  const sockets = new Set()
  http.on('connection', socket => {
    if (down) { socket.destroy(); return }
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  process.on('message', action => {
    if (action !== 'drop' && action !== 'online') return
    down = action === 'drop'
    if (down) for (const socket of sockets) socket.destroy()
    process.send?.({ link: action })
  })
}
const rooms = new Server({ transport: new WebSocketTransport({ server: http }), greet: false, gracefullyShutdown: false })
gamePlugin.registerRooms(dock ? dock.rooms(rooms) : rooms, dock?.services)
await rooms.listen(0, host)

// 保留官方邀请链接使用的 /g/<gameId>/ 前缀，进本地房间前去掉它。
const prefix = '/g/local/'
function stripPrefix(req) {
  if (req.url?.startsWith(prefix)) req.url = '/' + req.url.slice(prefix.length).replace(/^\/+/, '')
}
http.prependListener('request', stripPrefix)
http.prependListener('upgrade', stripPrefix)
const endpoint = `ws://${host}:${http.address().port}${prefix}`
process.env.VITE_COLYSEUS_ENDPOINT = endpoint
process.env.VITE_LOOPIT_COLYSEUS_PLATFORM_URL = ''

let web
async function stop() {
  await Promise.all([web?.close(), rooms.gracefullyShutdown(false)])
}
try {
  web = await createVite({ server: { host, open: false }, clearScreen: false, ...(dock ? { plugins: [dock.plugin] } : {}) })
  // Every run gets its own page port. A tab left over from an earlier preview reloads itself
  // when its port answers again, and would otherwise take a seat in this room.
  await web.listen(23000 + (process.pid % 23000))
  console.log(JSON.stringify({ url: web.resolvedUrls.local[0], endpoint }))
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    stop().then(() => process.exit(0), error => { console.error(error); process.exit(1) })
  })
} catch (error) {
  await stop()
  throw error
}
