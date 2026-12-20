// 仅在开发机运行，Runner 入口 game.ts 不监听端口。
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { Server } from '@colyseus/core'
import { WebSocketTransport } from '@colyseus/ws-transport'
import { register } from 'tsx/esm/api'
import { createServer as createVite } from 'vite'

register({ tsconfig: fileURLToPath(new URL('tsconfig.json', import.meta.url)) })
const { gamePlugin } = await import('./game.ts')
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
gamePlugin.registerRooms(rooms)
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
  web = await createVite({ server: { host, open: false }, clearScreen: false })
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
