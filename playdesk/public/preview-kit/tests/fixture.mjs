import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import http from 'node:http'
import { handleMaterials } from '../server.mjs'

export const clip = '12345678-1234-1234-1234-123456789abc.mp4'
export const prefix = '/materials/0001/2/'
export const bytes = Buffer.concat([Buffer.from('0000ftypisom'), Buffer.alloc(300, 9)])
export async function fixture(t, page) {
  const tmp = mkdtempSync(fileURLToPath(new URL('./case-', import.meta.url)))
  const root = join(tmp, 'projects'), data = join(tmp, 'data'), dir = join(root, '0001')
  mkdirSync(join(data, 'clips'), { recursive: true })
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'reference.mp4'), bytes)
  const projects = [{
    id: '0001', version: 2, asset: 'reference.mp4', clip, filename: 'demo.mp4',
    session: 'PRIVATE', messages: [
      { role: 'user', text: '示例', file: 'demo.mp4' },
      { role: 'assistant', text: '## 第一轮' },
      { role: 'system', text: '切换' },
      { role: 'user', text: '附件', file: '中文.png\n音乐.wav' },
    ],
  }]
  const requests = []
  const options = { root, data, projects }
  const server = http.createServer(async (req, res) => {
    requests.push([req.method, req.url, req.headers.range])
    if (page && !/^\/(?:api\/)?materials\//.test(req.url) && await page(req, res)) return
    await handleMaterials(req, res, options)
  })
  t.after(() => {
    server.closeAllConnections()
    server.close()
    rmSync(tmp, { recursive: true, force: true })
  })
  await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok))
  const origin = options.origin = 'http://127.0.0.1:' + server.address().port
  const get = (path, init) => fetch(origin + path, init)
  return { ...options, options, requests, dir, get, tmp }
}
