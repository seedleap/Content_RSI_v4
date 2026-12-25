import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { extname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { cli, request } from './cli.mjs'
import { movieName } from './desk.mjs'
import { privateDir, tagFile, tagStore } from './tags.mjs'

const local = 'http://127.0.0.1:4317'
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const string = { type: 'string' }

function check(ok, message) {
  if (!ok) throw Error(message)
}
function extension(filename) {
  check(typeof filename === 'string' && filename.trim() === filename && filename.isWellFormed() &&
    filename.length <= 250 && !/[\\/:\p{Cc}]/u.test(filename), '请传入视频文件名，不含目录，最多 250 字。')
  const ext = extname(filename).toLowerCase()
  check(movieName.test('0'.repeat(36) + ext), '请选择 MP4、MOV、WebM、M4V、MKV 或 AVI 视频。')
  return ext
}
function validClip(clip) {
  return typeof clip === 'string' && movieName.test(clip) && uuid.test(clip.slice(0, 36)) && clip === clip.toLowerCase()
}

// Stream raw bytes with backpressure. Do not send an end-of-body marker on a failed integrity check.
async function upload(origin, stdin, filename, options) {
  const ext = extension(filename)
  if (options.bytes !== undefined)
    check(/^[1-9]\d*$/.test(options.bytes) && Number.isSafeInteger(Number(options.bytes)), '--bytes 应为正整数。')
  if (options.sha256 !== undefined) check(/^[0-9a-f]{64}$/i.test(options.sha256), '--sha256 应为 64 位十六进制。')
  check((await request('health', undefined, origin)).app === 'playdesk', '未找到本机 Playdesk。')
  const hash = createHash('sha256')
  let bytes = 0, sha256
  async function* stream() {
    for await (const part of stdin) {
      check(part instanceof Uint8Array, '视频必须使用二进制 stdin。')
      if (!part.length) continue
      bytes += part.length
      if (options.bytes) check(bytes <= Number(options.bytes), '视频长度超过 --bytes。')
      hash.update(part)
      yield part
    }
    check(bytes > 0, '视频输入为空。')
    if (options.bytes) check(bytes === Number(options.bytes), '视频长度与 --bytes 不符。')
    sha256 = hash.digest('hex')
    if (options.sha256) check(sha256 === options.sha256.toLowerCase(), '视频与 --sha256 不符。')
  }
  const iterator = stream()
  const first = await iterator.next()
  const body = (async function* () { yield first.value; yield* iterator })()
  let response
  try {
    response = await fetch(origin + '/api/clip', {
      method: 'POST', redirect: 'error', duplex: 'half', body,
      headers: {
        Origin: origin, 'X-Playdesk': '1', 'X-Extension': ext.slice(1),
        'Content-Type': 'application/octet-stream',
      },
    })
  } catch (error) {
    throw error.cause || error
  }
  const result = await response.json()
  check(response.ok, result.error || '上传失败。')
  check(sha256 && validClip(result.clip) && extname(result.clip) === ext, '上传回执异常。')
  return { clip: result.clip, filename, bytes, sha256 }
}

async function readJSON(stdin) {
  let text = ''
  const decoder = new TextDecoder('utf-8', { fatal: true })
  for await (const part of stdin) {
    text += typeof part === 'string' ? part : decoder.decode(part, { stream:true })
    check(text.length <= 32_000_000, '输入过长。')
  }
  try {
    return JSON.parse((text + decoder.decode()).replace(/^\uFEFF/, ''))
  } catch {
    throw Error('请通过 stdin 传入 UTF-8 JSON。')
  }
}

function receipt(dir, token, digest) {
  if (!existsSync(join(dir, 'tags.sqlite'))) return null
  const db = new DatabaseSync(tagFile(dir, { readOnly:true }), { readOnly:true })
  try {
    db.exec('PRAGMA busy_timeout=5000')
    const row = db.prepare('SELECT digest, ids FROM cli_batches WHERE token=?').get(token)
    if (!row) return null
    check(row.digest === digest, '该 UUID 已用于其他输入，请核对原批次。')
    return { ids: row.ids && JSON.parse(row.ids) }
  } finally { db.close() }
}

async function batch(origin, dir, stdin, options) {
  const expect = options.expect
  check(typeof expect === 'string' && /^[1-9]\d*$/.test(expect), '必须传入 --expect 和正整数条数。')
  const data = await readJSON(stdin)
  check(data && Array.isArray(data.rows) && data.rows.length, '请提供非空 rows。')
  check(String(data.rows.length) === expect, '实际行数 ' + data.rows.length + '，与 --expect 不符。')
  const { clip: topClip, filename: topName, rows, ...plain } = data
  const clip = topClip ?? rows[0]?.clip
  check(validClip(clip), '请使用 upload 回执中的 clip。')
  const asset = 'reference' + extname(clip)
  const filename = topName ?? rows[0]?.filename ?? asset
  check(extension(filename) === extname(clip), '文件名扩展名与 clip 不符。')
  plain.rows = rows.map((row, index) => {
    const line = '第 ' + (index + 1) + ' 行'
    check(row && typeof row === 'object' && !Array.isArray(row), line + '格式无效。')
    const { clip: ownClip = topClip, filename: ownName = filename, ...rest } = row
    check(ownClip === clip && ownName === filename, line + '必须使用同一个 clip 和文件名。')
    return rest
  })
  const api = (path, body) => request(path, body, origin)
  const state = await api('state')
  // Let the text CLI handle its own schema, model/effort, Claude guards and tag normalization.
  const preview = await cli(['batch','--dry-run','--expect',expect], {
    stdin: [JSON.stringify(plain)], dir, api: async path => {
      check(path === 'state', '预检只允许读取工作台状态。')
      return state
    },
  })
  const { token } = preview
  const specs = preview.rows.map(({ model, effort, tags }, i) => ({
    model, effort, text: rows[i].text, tags, clip, filename,
  }))
  const payload = { token, rows: specs }
  check(JSON.stringify(payload).length <= 8_000_000, '批次超过工作台请求上限。')
  const digest = createHash('sha256').update(JSON.stringify(specs)).digest('hex')
  const prior = receipt(dir, token, digest)
  check(prior || !state.projects.some(p => p.batch === token), '工作台已有此 UUID，缺少本机匹配的视频回执。')
  const dryRun = !!options['dry-run']
  const result = (ids, replay) => ({
    ...preview, dryRun, clip, filename, asset, replay, ids: ids || [],
    rows: preview.rows.map((row,i) => ({ ...row, id: ids?.[i], asset })),
  })
  if (dryRun || prior?.ids) return result(prior?.ids, !!prior?.ids)

  const store = tagStore(tagFile(dir))
  try {
    const cached = store.reserve(token, digest)
    if (cached) return result(cached, true)
    try {
      const { ids } = await api('batch', payload)
      check(Array.isArray(ids) && ids.length === specs.length && new Set(ids).size === ids.length &&
        ids.every(id => typeof id === 'string' && /^\d{4,}$/.test(id)), '工作台返回编号异常。')
      const projects = new Map((await api('state')).projects.map(p => [p.id,p]))
      check(ids.every((id,i) => {
        const p = projects.get(id), r = specs[i]
        return p && p.model === r.model && p.effort === r.effort && p.text === r.text.trim() &&
          p.asset === asset && p.filename === filename && (!state.tagAPI || p.batch === token)
      }), '作品回读不符，请核对 UUID、模型与素材。')
      store.finish(token, specs, ids)
      return result(ids, false)
    } catch (error) {
      throw Error(error.message + ' 批次 ' + token + ' 可能已受理，请仅用原 UUID 和完全相同的 JSON 重试。')
    }
  } finally { store.close() }
}

export async function videoCli(argv, { stdin = process.stdin, origin = local, dir = privateDir } = {}) {
  const [command, ...args] = argv
  if (!command || command === '--help')
    return { commands:['upload','batch','uuid','models','list','status'], usage:'VIDEO-READY.md' }
  check(/^http:\/\/127\.0\.0\.1:\d+$/.test(origin), '只允许本机 Playdesk。')
  if (['uuid','models','list','status'].includes(command))
    return cli(argv, { stdin, dir, api: (path, body) => request(path, body, origin) })
  if (command === 'upload') {
    const { positionals, values } = parseArgs({ args, allowPositionals:true,
      options:{ filename:string, bytes:string, sha256:string } })
    check(positionals.length + Number(values.filename !== undefined) === 1, '用法 upload --filename reference.mp4 < 视频文件')
    return upload(origin, stdin, values.filename ?? positionals[0], values)
  }
  check(command === 'batch', '未知命令，参见 VIDEO-READY.md。')
  const { values } = parseArgs({ args, options:{ 'dry-run':{type:'boolean'}, expect:string } })
  return batch(origin, dir, stdin, values)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(await videoCli(process.argv.slice(2))))
  } catch (error) {
    console.error(JSON.stringify({ error:error.message }))
    process.exitCode = 1
  }
}
