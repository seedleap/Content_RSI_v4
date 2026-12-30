// 极简局域网看板 HTTP 服务：零新增依赖，提供进度快照、封面图、以及飞书视频解析与入队接口。
import { createReadStream, existsSync, statSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { networkInterfaces } from 'node:os'
import { BoardError, enqueueFeishuVideos, previewFeishuVideos } from './feishu.ts'
import { renderPage } from './page.ts'
import { buildSnapshot, resolveCoverFile, type BoardSnapshot } from './state.ts'

export type BoardServerOptions = {
  library: string
  host?: string
  port?: number
}

export function lanAddresses(): string[] {
  const out: string[] = []
  for (const entries of Object.values(networkInterfaces())) {
    for (const net of entries ?? []) {
      if (net.family !== 'IPv4' || net.internal) continue
      if (net.address.startsWith('169.254.') || net.address.startsWith('198.18.')) continue
      out.push(net.address)
    }
  }
  return out.sort((a, b) => Number(b.startsWith('192.168.')) - Number(a.startsWith('192.168.')))
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

async function readBody(req: IncomingMessage, maxBytes = 256 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    total += buf.length
    if (total > maxBytes) throw new BoardError('请求体过大')
    chunks.push(buf)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  try {
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
  } catch {
    throw new BoardError('请求 JSON 格式无效')
  }
}

function userError(e: unknown, fallback: string): string {
  return e instanceof BoardError ? e.message : fallback
}

export async function startBoardServer(opts: BoardServerOptions) {
  const host = opts.host ?? '0.0.0.0'
  const port = opts.port ?? 4780
  let cached: { at: number; snapshot: BoardSnapshot } | undefined
  let enqueuing = false

  const getSnapshot = (force = false) => {
    const now = Date.now()
    if (!force && cached && now - cached.at < 3000) return cached.snapshot
    const snapshot = buildSnapshot(opts.library)
    cached = { at: now, snapshot }
    return snapshot
  }

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname

    if (req.method === 'POST' && path === '/api/feishu/enqueue') {
      if (enqueuing) return sendJson(res, 409, { error: '已有飞书导入正在入队，请稍候完成' })
      enqueuing = true
      try {
        const body = await readBody(req)
        const previewId = typeof body.previewId === 'string' ? body.previewId : ''
        const selectedIds = Array.isArray(body.selectedIds) ? body.selectedIds.filter((x): x is string => typeof x === 'string') : undefined
        if (!previewId) return sendJson(res, 400, { error: '缺少 previewId' })
        const result = await enqueueFeishuVideos(previewId, selectedIds, opts.library)
        cached = undefined
        return sendJson(res, 200, result)
      } catch (e) {
        return sendJson(res, 400, { error: userError(e, '入队失败，请检查队列日志或重试') })
      } finally {
        enqueuing = false
      }
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJson(res, 405, { error: '不支持的请求方法' })
    }

    if (path === '/' || path === '/index.html') {
      const body = renderPage()
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      return res.end(req.method === 'HEAD' ? undefined : body)
    }

    if (path === '/api/health') {
      return sendJson(res, 200, { ok: true, at: new Date().toISOString() })
    }

    if (path === '/api/snapshot') {
      return sendJson(res, 200, getSnapshot(url.searchParams.get('refresh') === '1'))
    }

    const coverMatch = path.match(/^\/api\/cover\/([^/]+)$/)
    if (coverMatch) {
      const file = resolveCoverFile(opts.library, decodeURIComponent(coverMatch[1]))
      if (!file || !existsSync(file)) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        return res.end('Not found')
      }
      const st = statSync(file)
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': st.size, 'cache-control': 'public, max-age=3600' })
      return req.method === 'HEAD' ? res.end() : void createReadStream(file).pipe(res)
    }

    if (path === '/api/feishu/preview') {
      const target = url.searchParams.get('url') ?? ''
      if (!target.trim()) return sendJson(res, 400, { error: '请输入飞书链接' })
      try {
        const preview = await previewFeishuVideos(target, {
          table: url.searchParams.get('table') || undefined,
          view: url.searchParams.get('view') || undefined,
          sheet: url.searchParams.get('sheet') || undefined,
        }, opts.library)
        return sendJson(res, 200, preview)
      } catch (e) {
        return sendJson(res, 400, { error: userError(e, '飞书链接解析失败，请确认链接有效且已登录 lark-cli') })
      }
    }

    return sendJson(res, 404, { error: '路径不存在' })
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: '服务内部错误' })
    })
  })

  await new Promise<void>((ok, fail) => {
    server.once('error', fail)
    server.listen(port, host, () => { server.removeListener('error', fail); ok() })
  })

  const addr = server.address()
  const actualPort = typeof addr === 'object' && addr ? addr.port : port
  const ips = host === '0.0.0.0' || host === '::' ? lanAddresses() : [host]
  const urls = [`http://127.0.0.1:${actualPort}`, ...ips.filter(ip => ip !== '127.0.0.1').map(ip => `http://${ip}:${actualPort}`)]

  return {
    server,
    port: actualPort,
    urls,
    close: () => new Promise<void>(ok => server.close(() => ok())),
  }
}
