import {
  mkdirSync,
  existsSync,
  readFileSync,
  writeFileSync,
  renameSync,
  copyFileSync,
  statSync,
  createReadStream,
  createWriteStream,
  constants,
} from 'node:fs'
import { unlink } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { join, resolve, extname, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { homedir } from 'node:os'
import { InputError } from './desk.mjs'
import { clipName } from './public/preview-kit/formats.js'

const execFileAsync = promisify(execFile)
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,95}$/i
const VIDEO_EXT_RE = /^(?:mp4|mov|webm|m4v|mkv|avi)$/i
const MAX_UPLOAD_BYTES = 250 * 1024 * 1024
const VIDEO_MIME = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
}

function findFfmpeg() {
  const candidates = [
    join(homedir(), '.local', 'bin', 'ffmpeg'),
    '/opt/homebrew/bin/ffmpeg',
    '/usr/local/bin/ffmpeg',
    'ffmpeg',
  ]
  for (const c of candidates) {
    if (c === 'ffmpeg' || existsSync(c)) return c
  }
  return null
}

async function probeAndThumb(videoPath, thumbPath) {
  const ffmpeg = findFfmpeg()
  if (!ffmpeg) return { duration: 0, width: 0, height: 0, hasThumb: false }
  let duration = 0
  let width = 0
  let height = 0
  try {
    await execFileAsync(ffmpeg, ['-hide_banner', '-i', videoPath], { timeout: 10000 })
  } catch (e) {
    const out = String(e.stderr || '')
    const dm = out.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/)
    if (dm) duration = Math.round((Number(dm[1]) * 3600 + Number(dm[2]) * 60 + Number(dm[3])) * 10) / 10
    const vm = out.match(/Video:[^\n]*?,\s*(\d{2,5})x(\d{2,5})(?:[\s,[]|$)/)
    if (vm) {
      width = Number(vm[1])
      height = Number(vm[2])
    }
  }
  let hasThumb = false
  if (width > 0 && height > 0) {
    const ss = duration > 2 ? Math.min(duration * 0.35, 3).toFixed(2) : '0.2'
    try {
      await execFileAsync(
        ffmpeg,
        [
          '-y',
          '-loglevel',
          'error',
          '-ss',
          ss,
          '-i',
          videoPath,
          '-frames:v',
          '1',
          '-vf',
          "scale='if(gte(iw,ih),400,-2)':'if(gte(iw,ih),-2,400)'",
          '-q:v',
          '4',
          thumbPath,
        ],
        { timeout: 15000 },
      )
      hasThumb = existsSync(thumbPath) && statSync(thumbPath).size > 0
    } catch {
      hasThumb = false
    }
  }
  return { duration, width, height, hasThumb }
}

function inside(base, rel) {
  const root = resolve(base)
  const target = resolve(root, rel)
  if (target !== root && !target.startsWith(root + sep)) return null
  return target
}

function serveFile(req, res, filePath, contentType, supportRange = false) {
  if (!filePath || !existsSync(filePath)) return false
  let stat
  try {
    stat = statSync(filePath)
    if (!stat.isFile()) return false
  } catch {
    return false
  }
  const size = stat.size
  const isHead = req.method === 'HEAD'
  const baseHeaders = {
    'Content-Type': contentType,
    'Accept-Ranges': supportRange ? 'bytes' : 'none',
    'Cache-Control': 'private, max-age=300',
  }
  const range = supportRange ? req.headers.range : null
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim())
    if (!m) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end()
      return true
    }
    let start = m[1] === '' ? size - Number(m[2]) : Number(m[1])
    let end = m[2] === '' ? size - 1 : Number(m[2])
    if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || start >= size || start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end()
      return true
    }
    end = Math.min(end, size - 1)
    res.writeHead(206, {
      ...baseHeaders,
      'Content-Range': `bytes ${start}-${end}/${size}`,
      'Content-Length': end - start + 1,
    })
    if (isHead) return res.end(), true
    createReadStream(filePath, { start, end }).pipe(res)
    return true
  }
  res.writeHead(200, { ...baseHeaders, 'Content-Length': size })
  if (isHead) return res.end(), true
  createReadStream(filePath).pipe(res)
  return true
}

export function createLibrary({ dir, data, projects = () => [] }) {
  const videosDir = join(dir, 'videos')
  const thumbsDir = join(dir, 'thumbs')
  const catalogPath = join(dir, 'catalog.json')
  for (const d of [dir, videosDir, thumbsDir]) mkdirSync(d, { recursive: true, mode: 0o700 })

  function readCatalog() {
    if (!existsSync(catalogPath)) return { version: 1, items: [] }
    try {
      const parsed = JSON.parse(readFileSync(catalogPath, 'utf8'))
      return { version: 1, items: Array.isArray(parsed?.items) ? parsed.items : [] }
    } catch {
      return { version: 1, items: [] }
    }
  }

  function writeCatalog(catalog) {
    const tmp = catalogPath + '.' + randomUUID() + '.tmp'
    writeFileSync(tmp, JSON.stringify(catalog, null, 2), { mode: 0o600 })
    renameSync(tmp, catalogPath)
  }

  function usageMap() {
    const byId = new Map()
    const byFilename = new Map()
    for (const p of projects()) {
      if (!p?.id) continue
      if (p.libraryId) {
        if (!byId.has(p.libraryId)) byId.set(p.libraryId, new Set())
        byId.get(p.libraryId).add(p.id)
      }
      if (p.filename) {
        if (!byFilename.has(p.filename)) byFilename.set(p.filename, new Set())
        byFilename.get(p.filename).add(p.id)
      }
    }
    return { byId, byFilename }
  }

  function enrich(item, usage) {
    const used = new Set()
    for (const id of usage.byId.get(item.id) || []) used.add(id)
    for (const id of usage.byFilename.get(item.filename) || []) used.add(id)
    const usedBy = [...used].sort((a, b) => Number(a) - Number(b))
    const thumbFile = item.thumb ? inside(dir, item.thumb) : null
    return {
      ...item,
      hasThumb: !!(thumbFile && existsSync(thumbFile)),
      usedBy,
      usedCount: usedBy.length,
    }
  }

  function list() {
    const catalog = readCatalog()
    const usage = usageMap()
    const items = catalog.items.map((it) => enrich(it, usage))
    const batches = []
    const batchSeen = new Set()
    const categories = []
    const catSeen = new Set()
    for (const it of items) {
      if (it.batch && !batchSeen.has(it.batch)) {
        batchSeen.add(it.batch)
        batches.push(it.batch)
      }
      if (it.category && !catSeen.has(it.category)) {
        catSeen.add(it.category)
        categories.push(it.category)
      }
    }
    return { items, batches, categories }
  }

  function find(id) {
    if (!id || !ID_RE.test(id)) return null
    const catalog = readCatalog()
    return catalog.items.find((x) => x.id === id) || null
  }

  async function handle(req, res, path, { body, json }) {
    const isRead = req.method === 'GET' || req.method === 'HEAD'
    if (isRead && path === '/api/library') {
      return json(res, list())
    }
    const thumbMatch = isRead && path.match(/^\/api\/library\/thumb\/([a-z0-9][a-z0-9_-]{0,95})$/i)
    if (thumbMatch) {
      const item = find(thumbMatch[1])
      const target = item?.thumb ? inside(dir, item.thumb) : null
      if (!serveFile(req, res, target, 'image/jpeg', false)) {
        return json(res, { error: '找不到封面图。' }, 404)
      }
      return
    }
    const videoMatch = isRead && path.match(/^\/api\/library\/video\/([a-z0-9][a-z0-9_-]{0,95})$/i)
    if (videoMatch) {
      const item = find(videoMatch[1])
      const target = item?.file ? inside(dir, item.file) : null
      const mime = VIDEO_MIME[extname(item?.file || '').toLowerCase()] || 'video/mp4'
      if (!serveFile(req, res, target, mime, true)) {
        return json(res, { error: '找不到素材视频。' }, 404)
      }
      return
    }
    if (req.method === 'POST' && path === '/api/library/use') {
      const params = await body(req)
      const id = String(params?.id || '').trim()
      const item = find(id)
      if (!item) throw new InputError('素材库中找不到该视频。')
      const src = inside(dir, item.file)
      if (!src || !existsSync(src)) throw new InputError('素材库视频文件已缺失。')
      const ext = extname(item.file).slice(1).toLowerCase() || 'mp4'
      const key = randomUUID() + '.' + ext
      if (!clipName.test(key)) throw new InputError('不支持该素材视频格式。')
      const dst = join(data, 'clips', key)
      mkdirSync(join(data, 'clips'), { recursive: true, mode: 0o700 })
      copyFileSync(src, dst, constants.COPYFILE_FICLONE)
      return json(res, { clip: key, filename: item.filename, libraryId: item.id, title: item.title })
    }
    if (req.method === 'POST' && path === '/api/library/upload') {
      const ext = String(req.headers['x-extension'] || '').toLowerCase()
      if (!VIDEO_EXT_RE.test(ext)) throw new InputError('请上传 mp4 / mov / webm / m4v 等视频文件。')
      let meta = {}
      const rawMeta = req.headers['x-library-meta']
      if (rawMeta) {
        try {
          meta = JSON.parse(decodeURIComponent(String(rawMeta)))
        } catch {
          throw new InputError('素材信息格式有误。')
        }
      }
      const id = 'u-' + randomUUID().slice(0, 12)
      const storedName = `${id}.${ext}`
      const target = join(videosDir, storedName)
      const partial = target + '.upload'
      let written = 0
      try {
        const out = createWriteStream(partial, { flags: 'wx', mode: 0o600 })
        req.on('data', (chunk) => {
          written += chunk.length
          if (written > MAX_UPLOAD_BYTES) req.destroy(new InputError('单个视频不能超过 250 MB。'))
        })
        await pipeline(req, out)
        if (!out.bytesWritten) throw new InputError('未能读取上传视频，请重试。')
        renameSync(partial, target)
      } catch (e) {
        await unlink(partial).catch(() => {})
        if (e instanceof InputError) throw e
        throw new InputError('上传素材失败，请重试。')
      }
      const thumbRel = `thumbs/${id}.jpg`
      const thumbPath = join(dir, thumbRel)
      const probed = await probeAndThumb(target, thumbPath)
      const origName = String(meta.filename || `${id}.${ext}`)
        .replace(/[\\/\r\n\0]+/g, '_')
        .slice(0, 200)
      const title = String(meta.title || origName.replace(/\.[^.]+$/, '')).trim().slice(0, 80) || id
      const category = String(meta.category || '用户上传').trim().slice(0, 40) || '用户上传'
      const batch = String(meta.batch || '用户上传').trim().slice(0, 40) || '用户上传'
      const summary = String(meta.summary || '').trim().slice(0, 240)
      const reqOrient = String(meta.orientation || 'auto')
      const orientation =
        reqOrient === 'portrait' || reqOrient === 'landscape'
          ? reqOrient
          : probed.height > probed.width
            ? 'portrait'
            : 'landscape'
      const item = {
        id,
        title,
        filename: origName,
        file: 'videos/' + storedName,
        thumb: probed.hasThumb ? thumbRel : '',
        batch,
        category,
        region: '自传',
        orientation,
        width: probed.width,
        height: probed.height,
        duration: probed.duration,
        size: statSync(target).size,
        summary,
        sourceUrl: '',
        addedAt: Date.now(),
      }
      const catalog = readCatalog()
      catalog.items.unshift(item)
      writeCatalog(catalog)
      return json(res, { item: enrich(item, usageMap()) }, 201)
    }
    return json(res, { error: '找不到素材库接口。' }, 404)
  }

  return { dir, list, find, handle }
}
