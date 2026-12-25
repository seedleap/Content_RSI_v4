import { createHash } from 'node:crypto'
import { constants as fs } from 'node:fs'
import { open, readdir, lstat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pipeline } from 'node:stream/promises'
import { sameLan } from '../../network.mjs'
import { clipName, extension, mime } from './formats.js'

const publicDir = dirname(fileURLToPath(import.meta.url))
const scripts = new Set(['index.js', 'formats.js', 'markdown.js', 'style.css'])
const route = /^\/(?:api\/)?materials\/(\d{4,12})\/(0|[1-9]\d{0,15})\/(manifest|main|m\d+-[1-9]\d*)(?:\/r([a-f0-9]{16}))?$/
const reference = /^reference\.([a-z0-9]+)$/i
const chat = /^reference-([1-9]\d*)-([1-9]\d*)-[a-f0-9]{8}\.([a-z0-9]+)$/i

// macOS SDK sys/fcntl.h. Node 22 only exports the final-component O_NOFOLLOW.
const noLinks = process.platform === 'darwin' ? 0x20000000 : fs.O_NOFOLLOW
async function directory(path) {
  const stat = await lstat(path)
  if (!stat.isDirectory()) throw Error()
  return stat
}

async function openFile(dir, name) {
  // dir has only a trusted base and one validated component (id or "clips").
  const path = join(dir, name)
  const parent = await directory(dir)
  const before = await lstat(path)
  if (!before.isFile() || before.nlink !== 1 || !before.size) throw Error()
  const file = await open(path, fs.O_RDONLY | fs.O_NONBLOCK | noLinks)
  try {
    const stat = await file.stat()
    const after = await directory(dir)
    if (!stat.isFile() || stat.nlink !== 1 || !Number.isSafeInteger(stat.size) || stat.size < 1 ||
        before.dev !== stat.dev || before.ino !== stat.ino ||
        parent.dev !== after.dev || parent.ino !== after.ino) throw Error()
    const rev = createHash('sha256').update([stat.dev, stat.ino, stat.mtimeMs, stat.size].join('/')).digest('hex').slice(0, 16)
    return { file, size: stat.size, rev }
  } catch (error) {
    await file.close()
    throw error
  }
}

// Do not serve arbitrary text, SVG or HTML renamed as an allowed extension.
async function signature(file, ext) {
  const bytes = Buffer.alloc(64)
  const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
  const s = bytes.toString('latin1', 0, bytesRead)
  const riff = kind => s.startsWith('RIFF') && s.startsWith(kind, 8)
  switch (ext) {
    case 'png': return s.startsWith('\x89PNG\r\n\x1a\n')
    case 'jpg': case 'jpeg': return s.startsWith('\xff\xd8\xff')
    case 'webp': return riff('WEBP')
    case 'gif': return /^GIF8[79]a/.test(s)
    case 'avif': return s.startsWith('ftyp', 4) && /avif|avis/.test(s.slice(8))
    case 'avi': return riff('AVI ')
    case 'webm': case 'mkv': return s.startsWith('\x1a\x45\xdf\xa3')
    case 'mov': case 'mp4': case 'm4v': case 'm4a':
      return /^(ftyp|moov|mdat|wide|free)$/.test(s.slice(4, 8)) && bytesRead >= 12
    case 'wav': return riff('WAVE')
    case 'flac': return s.startsWith('fLaC')
    case 'ogg': return s.startsWith('OggS')
    case 'aac': case 'mp3': return s.startsWith('ID3') || (bytes[0] === 255 && (bytes[1] & 224) === 224)
    default: return false
  }
}

function mainItem(p, dir, data) {
  const clip = typeof p.clip === 'string' && clipName.test(p.clip) ? p.clip : null
  if (p.asset && (typeof p.asset !== 'string' || !reference.test(p.asset))) return
  const ext = extension(p.asset || clip || p.filename)
  if (!ext) return
  const name = p.asset || 'reference.' + ext
  const fallback = data && clip && extension(clip) === ext ? { dir: join(data, 'clips'), name: clip } : null
  const first = p.messages?.[0]
  const message = first?.role === 'user' && first.file && (!p.filename || p.filename === first.file) ? 0 : null
  return { slot: 'main', message, dir, name, ext, fallback }
}

async function chatItems(p, dir) {
  if (!Array.isArray(p.messages)) return []
  const attachments = new Map()
  p.messages.forEach((m, i) => {
    if (i && m.role === 'user' && typeof m.file === 'string' && m.file)
      attachments.set(i, m.file.split('\n').map(extension))
  })
  if (!attachments.size) return []
  const entries = new Map()
  for (const name of await readdir(dir)) {
    const match = chat.exec(name)
    if (!match) continue
    // Desk.chat numbers attachments before inserting the provider-change system message.
    let index = Number(match[1]) - 1
    if (index === 0) continue // The first message is the batch reference, never a chat upload.
    if (p.messages[index]?.role === 'system') index++
    const slot = 'm' + index + '-' + match[2]
    const ext = extension(name)
    if (!ext || attachments.get(index)?.[Number(match[2]) - 1] !== ext) continue
    // Never guess between multiple candidates for one message attachment.
    entries.set(slot, entries.has(slot) ? null : { slot, message: index, name, dir, ext })
  }
  return [...entries.values()].filter(Boolean).sort((a,b) => a.slot.localeCompare(b.slot, 'en', { numeric: true }))
}

async function inspect(item) {
  let opened
  try {
    opened = await openFile(item.dir, item.name)
  } catch (e) {
    if (!item.fallback || e.code !== 'ENOENT') throw e
    opened = await openFile(item.fallback.dir, item.fallback.name)
  }
  try {
    if (!await signature(opened.file, item.ext)) throw Error()
    return opened
  } catch (e) {
    await opened.file.close()
    throw e
  }
}

function range(header, size) {
  const parts = /^bytes=(\d*)-(\d*)$/i.exec(header.trim())
  if (!parts || (!parts[1] && !parts[2])) return
  const start = parts[1] ? Number(parts[1]) : Math.max(0, size - Number(parts[2]))
  const end = parts[1] && parts[2] ? Math.min(size - 1, Number(parts[2])) : size - 1
  if (start <= end && start < size) return { start, end }
}

async function send(req, res, { file, size }, type, media) {
  try {
    let start = 0, end = size - 1
    const partial = media && req.headers.range !== undefined && !req.headers['if-range']
    if (media) res.setHeader('Accept-Ranges', 'bytes')
    if (partial) {
      const span = range(req.headers.range, size)
      if (!span) return res.writeHead(416, { 'Content-Range': 'bytes */' + size, 'Content-Length': 0 }).end()
      ;({ start, end } = span)
      res.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + size)
    }
    res.writeHead(partial ? 206 : 200, { 'Content-Type': type, 'Content-Length': end - start + 1 })
    if (req.method === 'HEAD') return res.end()
    await pipeline(file.createReadStream({ start, end, autoClose: false }), res)
  } finally {
    await file.close()
  }
}

export async function handleMaterials(req, res, { root, projects, data, origin, lan }) {
  try {
    res.setHeader('Cache-Control', 'private, no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; sandbox")
    if ('http://' + req.headers.host !== origin ||
        (lan && !sameLan(req.socket.remoteAddress, lan)) ||
        (req.headers.origin && req.headers.origin !== origin) ||
        (req.headers['sec-fetch-site'] && !['same-origin','none'].includes(req.headers['sec-fetch-site'])))
      return res.writeHead(403).end()
    if (!['GET','HEAD'].includes(req.method)) return res.writeHead(405, { Allow: 'GET, HEAD' }).end()
    const name = req.url.slice('/materials/'.length)
    if (req.url.startsWith('/materials/') && scripts.has(name)) {
      const type = (name.endsWith('.css') ? 'text/css' : 'text/javascript') + '; charset=utf-8'
      return await send(req, res, await openFile(publicDir, name), type, false)
    }
    const match = route.exec(req.url)
    if (!match) return res.writeHead(404).end()
    const [, id, version, slot, revision] = match
    if (slot === 'manifest' && revision) return res.writeHead(404).end()
    const project = projects.find(p => p.id === id && p.version === Number(version))
    if (!project) return res.writeHead(404).end()
    await directory(resolve(root))
    const dir = join(root, id)
    await directory(dir)
    const main = mainItem(project, dir, data)
    const items = slot === 'main' ? [] : await chatItems(project, dir)
    if (main) items.unshift(main)
    if (slot !== 'manifest') {
      const item = items.find(i => i.slot === slot)
      if (!item) return res.writeHead(404).end()
      const opened = await inspect(item)
      if (revision && revision !== opened.rev) {
        await opened.file.close()
        return res.writeHead(404).end()
      }
      return await send(req, res, opened, mime(item.ext), true)
    }
    const visible = []
    for (const item of items) {
      if (res.destroyed) return
      try {
        const { file, rev } = await inspect(item)
        await file.close()
        const { slot, message, ext } = item
        visible.push({ slot, message, ext, rev, kind: mime(ext).split('/')[0] })
      } catch { /* missing, linked or invalid media stays private */ }
    }
    const body = JSON.stringify({ items: visible })
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) })
    res.end(req.method === 'HEAD' ? undefined : body)
  } catch {
    if (!res.headersSent && !res.destroyed) res.writeHead(404).end()
    else if (!res.destroyed) res.destroy()
  }
}
