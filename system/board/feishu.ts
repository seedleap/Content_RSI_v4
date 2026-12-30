// 飞书表格/多维表格/云文档作为新作品视频输入：解析视频链接与视频附件、预览去重、下载附件并通过 V4 队列入队开工。
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { findLinks, videoLink } from '../review/link.ts'
import { reviewLinks } from '../workshop/game.ts'
import { writer } from '../workshop/progress.ts'
import { knownQueueInputs, keyOfUrl, normalizeUrl } from './state.ts'

const execFileAsync = promisify(execFile)

export type FeishuOption = { id: string; name: string }

export type VideoCandidate = {
  id: string
  rowNo: string
  title: string
  kind: 'url' | 'attachment'
  value: string // URL 或附件原名
  size?: number
  duplicate: boolean
  dupReason?: string
  // 附件下载所需定位信息
  baseToken?: string
  tableId?: string
  recordId?: string
  fileToken?: string
}

export type FeishuPreview = {
  previewId: string
  url: string
  docType: 'bitable' | 'sheet' | 'docx'
  title: string
  token: string
  tables?: FeishuOption[]
  selectedTable?: string
  views?: FeishuOption[]
  selectedView?: string
  sheets?: FeishuOption[]
  selectedSheet?: string
  items: VideoCandidate[]
  readyCount: number
  duplicateCount: number
}

export type EnqueueResult = {
  added: number
  items: string[]
  skipped: string[]
  rejected: Array<{ input: string; problem: string }>
  downloaded: number
  startedQueue: boolean
  version?: string
  batchLabel: string
}

const FEISHU_HOST = /(?:^|\.)(?:feishu\.cn|larkoffice\.com|larksuite\.com)$/i
const SKIP_LINK_HOST = /(?:^|\.)(?:feishu\.cn|larkoffice\.com|larksuite\.com|share\.loopit\.me|loopit\.me)$/i
const VIDEO_EXT = /\.(?:mp4|mov|webm|m4v|mkv|avi)$/i
const V4_ENTRY = resolve(import.meta.dirname, '..', 'v4.ts')

const previews = new Map<string, { at: number; preview: FeishuPreview }>()
const PREVIEW_TTL_MS = 15 * 60_000

export class BoardError extends Error {}

export function validateFeishuUrl(raw: string): URL {
  const url = URL.parse(raw.trim())
  if (!url || url.protocol !== 'https:' || !FEISHU_HOST.test(url.hostname)) {
    throw new BoardError('请输入有效的飞书链接（feishu.cn / larkoffice.com / larksuite.com）')
  }
  return url
}

function larkBin(): string {
  if (process.env.CONTENT_RSI_V4_LARK_BIN) return process.env.CONTENT_RSI_V4_LARK_BIN
  const local = join(homedir(), '.local', 'bin', 'lark-cli')
  return existsSync(local) ? local : 'lark-cli'
}

async function runLark(args: string[], cwd?: string, timeout = 60_000): Promise<Record<string, unknown>> {
  const bin = larkBin()
  let stdout = ''
  let stderr = ''
  try {
    const res = await execFileAsync(bin, args, { cwd, timeout, maxBuffer: 25 * 1024 * 1024, env: process.env })
    stdout = res.stdout
    stderr = res.stderr
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; message?: string; code?: string }
    if (err.code === 'ENOENT') throw new BoardError('本机未找到 lark-cli，无法读取飞书文档')
    stdout = err.stdout ?? ''
    stderr = err.stderr ?? ''
    try {
      const parsed = JSON.parse(stdout || stderr) as { error?: { message?: string } }
      if (parsed?.error?.message) throw new BoardError('飞书读取失败：' + parsed.error.message.slice(0, 180))
    } catch (inner) {
      if (inner instanceof BoardError) throw inner
    }
    throw new BoardError('飞书读取失败，请确认本机 lark-cli 已登录且对该文档有读取权限')
  }
  const parsed = JSON.parse(stdout) as Record<string, unknown>
  if (parsed.ok === false) {
    const err = parsed.error as { message?: string } | undefined
    throw new BoardError('飞书返回错误：' + (err?.message ? String(err.message).slice(0, 180) : '无权限或文档不存在'))
  }
  return parsed
}

type RawAttachment = { fileToken: string; name: string; size?: number }

function extractFieldData(v: unknown, links: Set<string>, attachments: RawAttachment[]): string {
  if (v === null || v === undefined) return ''
  if (typeof v === 'string') {
    for (const u of findLinks(v)) links.add(u)
    return v
  }
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  if (Array.isArray(v)) return v.map(x => extractFieldData(x, links, attachments)).filter(Boolean).join(' ')
  if (typeof v === 'object') {
    const obj = v as Record<string, unknown>
    if (typeof obj.link === 'string') links.add(obj.link)
    if (typeof obj.url === 'string') links.add(obj.url)
    if (typeof obj.file_token === 'string' && typeof obj.name === 'string' && VIDEO_EXT.test(obj.name)) {
      attachments.push({ fileToken: obj.file_token, name: obj.name, size: typeof obj.size === 'number' ? obj.size : undefined })
      return obj.name
    }
    if (typeof obj.text === 'string') return obj.text
    return Object.values(obj).map(x => extractFieldData(x, links, attachments)).filter(Boolean).join(' ')
  }
  return ''
}

function pickTitleAndNo(fields: Record<string, unknown>, fallback: string) {
  const keys = Object.keys(fields)
  const strOf = (k?: string) => (k ? extractFieldData(fields[k], new Set(), []).trim() : '')
  const titleKey = keys.find(k => /^(?:名称|原作名称|游戏名称|游戏名|标题|name|title)$/i.test(k))
    ?? keys.find(k => /(?:名称|标题|name|title)/i.test(k))
    ?? keys.find(k => {
      const s = strOf(k)
      return s && !/^https?:\/\//i.test(s) && !/^\d+$/.test(s) && s.length < 80
    })
  const noKey = keys.find(k => /^(?:序号|编号|原表序号|视图序号|id|no\.?|#)$/i.test(k))
  return { title: strOf(titleKey) || fallback, rowNo: strOf(noKey) || undefined }
}

function filterVideoLinks(rawLinks: Iterable<string>): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of rawLinks) {
    const { links } = reviewLinks(raw)
    for (const u of links) {
      const parsed = URL.parse(u)
      if (!parsed || SKIP_LINK_HOST.test(parsed.hostname)) continue
      // 仅采标准视频网站链接（B站/YouTube/抖音/TikTok）或直链视频文件，避免误把试玩页/AppStore 当视频入队
      const recognized = videoLink(parsed)
      if (!recognized && !VIDEO_EXT.test(parsed.pathname)) continue
      const norm = recognized ?? normalizeUrl(u) ?? u
      if (!seen.has(norm)) { seen.add(norm); out.push(norm) }
    }
  }
  return out
}

function colLetter(n: number): string {
  let s = ''
  let x = Math.max(1, n)
  while (x > 0) {
    const r = (x - 1) % 26
    s = String.fromCharCode(65 + r) + s
    x = Math.floor((x - 1) / 26)
  }
  return s
}

async function fetchBitableCandidates(token: string, tableHint?: string, viewHint?: string) {
  const tRes = await runLark(['base', '+table-list', '--base-token', token, '--as', 'user', '--json'])
  const tData = (tRes.data ?? tRes) as { items?: Array<{ table_id?: string; id?: string; name?: string }>; tables?: Array<{ table_id?: string; id?: string; name?: string }> }
  const tables: FeishuOption[] = (tData.items ?? tData.tables ?? [])
    .map(t => ({ id: t.table_id ?? t.id ?? '', name: t.name ?? t.table_id ?? t.id ?? '' }))
    .filter(t => t.id)
  if (!tables.length) throw new BoardError('多维表格下没有可读取的数据表')

  const selectedTable = (tableHint && tables.find(t => t.id === tableHint || t.name === tableHint)?.id) ?? tables[0].id
  let views: FeishuOption[] = []
  try {
    const vRes = await runLark(['base', '+view-list', '--base-token', token, '--table-id', selectedTable, '--as', 'user', '--json'])
    const vData = (vRes.data ?? vRes) as { items?: Array<{ view_id?: string; id?: string; view_name?: string; name?: string }>; views?: Array<{ view_id?: string; id?: string; view_name?: string; name?: string }> }
    views = (vData.items ?? vData.views ?? [])
      .map(v => ({ id: v.view_id ?? v.id ?? '', name: v.view_name ?? v.name ?? v.view_id ?? v.id ?? '' }))
      .filter(v => v.id)
  } catch { /* ignore */ }
  const selectedView = viewHint
    ? (views.find(v => v.id === viewHint || v.name === viewHint)?.id ?? (/^vew[A-Za-z0-9]+$/.test(viewHint) ? viewHint : undefined))
    : undefined

  const candidates: Omit<VideoCandidate, 'duplicate' | 'dupReason'>[] = []
  const tmp = mkdtempSync(join(tmpdir(), 'v4-board-base-'))
  try {
    let offset = 0
    for (let page = 0; page < 10; page++) {
      const outName = `records-${page}.ndjson`
      const args = [
        'base', '+record-list',
        '--base-token', token,
        '--table-id', selectedTable,
        '--as', 'user',
        '--format', 'ndjson',
        '--limit', '2000',
        '--output', './' + outName,
        '--overwrite',
      ]
      if (selectedView) args.push('--view-id', selectedView)
      if (offset > 0) args.push('--offset', String(offset))

      const rRes = await runLark(args, tmp)
      const rData = (rRes.data ?? rRes) as { has_more?: boolean; next_offset?: number }
      const file = join(tmp, outName)
      if (existsSync(file)) {
        let idx = 0
        for (const line of readFileSync(file, 'utf8').split('\n').filter(l => l.trim())) {
          let rec: Record<string, unknown>
          try { rec = JSON.parse(line) as Record<string, unknown> } catch { continue }
          idx++
          const recordId = typeof rec.record_id === 'string' ? rec.record_id : typeof rec.id === 'string' ? rec.id : undefined
          const fields = (rec.fields && typeof rec.fields === 'object' ? rec.fields : rec) as Record<string, unknown>
          const links = new Set<string>()
          const attachments: RawAttachment[] = []
          extractFieldData(fields, links, attachments)
          const { title, rowNo } = pickTitleAndNo(fields, attachments[0]?.name ?? `#${idx}`)
          const no = rowNo ?? String(idx)

          // 优先采视频附件，其次采有效视频链接
          if (attachments.length && recordId) {
            for (const att of attachments) {
              candidates.push({
                id: `att:${recordId}:${att.fileToken}`,
                rowNo: no,
                title,
                kind: 'attachment',
                value: att.name,
                size: att.size,
                baseToken: token,
                tableId: selectedTable,
                recordId,
                fileToken: att.fileToken,
              })
            }
          } else {
            for (const u of filterVideoLinks(links)) {
              candidates.push({
                id: `url:${candidates.length + 1}`,
                rowNo: no,
                title,
                kind: 'url',
                value: u,
                recordId,
              })
            }
          }
        }
      }
      if (!rData.has_more || !rData.next_offset) break
      offset = rData.next_offset
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }

  return { tables, selectedTable, views, selectedView, candidates }
}

async function fetchSheetCandidates(token: string, sheetHint?: string) {
  const wbRes = await runLark(['sheets', '+workbook-info', '--spreadsheet-token', token, '--as', 'user', '--json'])
  const wbData = (wbRes.data ?? wbRes) as {
    title?: string
    sheets?: Array<{ sheet_id?: string; sheet_name?: string; title?: string; row_count?: number; column_count?: number }>
  }
  const sheetInfos = (wbData.sheets ?? []).filter(s => s.sheet_id)
  const sheets: FeishuOption[] = sheetInfos.map(s => ({ id: s.sheet_id!, name: s.sheet_name || s.title || s.sheet_id! }))
  if (!sheets.length) throw new BoardError('电子表格没有可读取的工作表')

  const chosen = (sheetHint && sheetInfos.find(s => s.sheet_id === sheetHint || s.sheet_name === sheetHint || s.title === sheetHint)) || sheetInfos[0]
  const selectedSheet = chosen.sheet_id!
  const range = `A1:${colLetter(Math.min(Math.max(chosen.column_count ?? 26, 1), 52))}${Math.min(Math.max(chosen.row_count ?? 500, 1), 2000)}`

  const tmp = mkdtempSync(join(tmpdir(), 'v4-board-sheet-'))
  let cellRows: Array<Array<{ value?: unknown; formula?: string; rich_text?: Array<{ link?: string; text?: string }> }>> = []
  try {
    const outName = 'cells.json'
    const res = await runLark([
      'sheets', '+cells-get',
      '--spreadsheet-token', token,
      '--sheet-id', selectedSheet,
      '--range', range,
      '--include', 'value,formula',
      '--output-path', './' + outName,
      '--as', 'user',
      '--json',
    ], tmp)
    const file = join(tmp, outName)
    const payload = existsSync(file)
      ? (JSON.parse(readFileSync(file, 'utf8')) as { ranges?: Array<{ cells?: typeof cellRows }> })
      : ((res.data ?? res) as { ranges?: Array<{ cells?: typeof cellRows }> })
    cellRows = payload.ranges?.[0]?.cells ?? []
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }

  const cellText = (c: { value?: unknown; rich_text?: Array<{ text?: string }> } | undefined) => {
    if (!c) return ''
    if (c.value !== undefined && c.value !== null) return String(c.value).trim()
    return (c.rich_text ?? []).map(r => r.text ?? '').join('').trim()
  }

  const HEADER_HINT = /(?:序号|编号|名称|原作|标题|视频|链接|优先级|状态|类型|name|title|url|link)/i
  let headerIdx = 0
  for (let i = 0; i < Math.min(cellRows.length, 6); i++) {
    const texts = (cellRows[i] ?? []).map(cellText).filter(Boolean)
    if (texts.length >= 3 && texts.filter(t => HEADER_HINT.test(t)).length >= 2) { headerIdx = i; break }
  }
  const colNames = (cellRows[headerIdx] ?? []).map((c, i) => cellText(c) || `col${i + 1}`)
  const candidates: Omit<VideoCandidate, 'duplicate' | 'dupReason'>[] = []

  for (let rIdx = headerIdx + 1; rIdx < cellRows.length; rIdx++) {
    const rowCells = cellRows[rIdx] ?? []
    const fields: Record<string, unknown> = {}
    const links = new Set<string>()
    for (let cIdx = 0; cIdx < rowCells.length; cIdx++) {
      const cell = rowCells[cIdx]
      if (!cell) continue
      const txt = cellText(cell)
      if (txt) {
        fields[colNames[cIdx] ?? `col${cIdx + 1}`] = txt
        for (const u of findLinks(txt)) links.add(u)
      }
      if (cell.formula) for (const u of findLinks(cell.formula)) links.add(u)
      for (const seg of cell.rich_text ?? []) if (seg.link) links.add(seg.link)
    }
    const videoUrls = filterVideoLinks(links)
    if (!videoUrls.length) continue
    const { title, rowNo } = pickTitleAndNo(fields, videoUrls[0])
    const no = rowNo ?? String(candidates.length + 1)
    for (const u of videoUrls) {
      candidates.push({ id: `url:${candidates.length + 1}`, rowNo: no, title, kind: 'url', value: u })
    }
  }

  return { title: wbData.title, sheets, selectedSheet, candidates }
}

async function fetchDocxCandidates(token: string) {
  const res = await runLark(['docs', '+fetch', '--doc', token, '--doc-format', 'markdown', '--as', 'user'])
  const data = (res.data ?? res) as { markdown?: string; content?: string }
  const md = String(data.markdown ?? data.content ?? '')
  const candidates: Omit<VideoCandidate, 'duplicate' | 'dupReason'>[] = []
  for (const line of md.split(/\r?\n/)) {
    const videoUrls = filterVideoLinks(findLinks(line))
    if (!videoUrls.length) continue
    const clean = line.replace(/https?:\/\/\S+/g, '').replace(/[|\-*•]/g, ' ').replace(/\s+/g, ' ').trim()
    for (const u of videoUrls) {
      candidates.push({
        id: `url:${candidates.length + 1}`,
        rowNo: String(candidates.length + 1),
        title: (clean || u).slice(0, 70),
        kind: 'url',
        value: u,
      })
    }
  }
  return { candidates }
}

function dedupCandidates(raw: Omit<VideoCandidate, 'duplicate' | 'dupReason'>[], library: string): VideoCandidate[] {
  const { active, done } = knownQueueInputs(library)
  const seenUrl = new Set<string>()
  const seenKey = new Set<string>()
  const seenToken = new Set<string>()

  return raw.map(c => {
    if (c.kind === 'url') {
      const norm = normalizeUrl(c.value) ?? c.value
      const vk = keyOfUrl(norm)
      if (active.urls.has(norm) || (vk && active.keys.has(vk))) {
        return { ...c, value: norm, duplicate: true, dupReason: '已在制作队列中' }
      }
      if (done.urls.has(norm) || (vk && done.keys.has(vk))) {
        return { ...c, value: norm, duplicate: true, dupReason: '已制作过' }
      }
      if (seenUrl.has(norm) || (vk && seenKey.has(vk))) {
        return { ...c, value: norm, duplicate: true, dupReason: '表内重复链接' }
      }
      seenUrl.add(norm)
      if (vk) seenKey.add(vk)
      return { ...c, value: norm, duplicate: false }
    }
    const tokenKey = c.fileToken ?? c.value.toLowerCase()
    if (c.fileToken && seenToken.has(tokenKey)) return { ...c, duplicate: true, dupReason: '表内重复附件' }
    if (active.files.has(c.value.toLowerCase())) return { ...c, duplicate: true, dupReason: '同名视频已在队列中' }
    if (done.files.has(c.value.toLowerCase())) return { ...c, duplicate: true, dupReason: '同名视频已制作过' }
    seenToken.add(tokenKey)
    return { ...c, duplicate: false }
  })
}

export async function previewFeishuVideos(
  rawUrl: string,
  opts: { table?: string; view?: string; sheet?: string },
  library: string,
): Promise<FeishuPreview> {
  const parsedUrl = validateFeishuUrl(rawUrl)
  const tableHint = opts.table || parsedUrl.searchParams.get('table') || undefined
  const viewHint = opts.view || parsedUrl.searchParams.get('view') || undefined
  const sheetHint = opts.sheet || parsedUrl.searchParams.get('sheet') || undefined

  const infoRes = await runLark(['drive', '+inspect', '--url', parsedUrl.href, '--as', 'user', '--json'])
  const info = (infoRes.data ?? infoRes) as { type?: string; obj_type?: string; token?: string; obj_token?: string; title?: string; name?: string }
  const docType = (info.obj_type ?? info.type ?? '').toLowerCase()
  const token = info.obj_token ?? info.token ?? ''
  let title = info.title ?? info.name ?? '飞书文档'
  if (!token) throw new BoardError('未能解析出飞书文档 token')

  let rawCandidates: Omit<VideoCandidate, 'duplicate' | 'dupReason'>[] = []
  let tables: FeishuOption[] | undefined
  let selectedTable: string | undefined
  let views: FeishuOption[] | undefined
  let selectedView: string | undefined
  let sheets: FeishuOption[] | undefined
  let selectedSheet: string | undefined
  let normType: FeishuPreview['docType']

  if (docType === 'bitable' || docType === 'base') {
    normType = 'bitable'
    const res = await fetchBitableCandidates(token, tableHint, viewHint)
    rawCandidates = res.candidates
    tables = res.tables
    selectedTable = res.selectedTable
    views = res.views
    selectedView = res.selectedView
  } else if (docType === 'sheet' || docType === 'sheets') {
    normType = 'sheet'
    const res = await fetchSheetCandidates(token, sheetHint)
    rawCandidates = res.candidates
    if (res.title) title = res.title
    sheets = res.sheets
    selectedSheet = res.selectedSheet
  } else if (docType === 'docx' || docType === 'doc') {
    normType = 'docx'
    rawCandidates = (await fetchDocxCandidates(token)).candidates
  } else {
    throw new BoardError(`暂不支持该飞书文档类型：${docType || '未知'}（支持多维表格、电子表格与云文档）`)
  }

  const items = dedupCandidates(rawCandidates, library)
  const previewId = randomUUID()
  const preview: FeishuPreview = {
    previewId,
    url: parsedUrl.href,
    docType: normType,
    title,
    token,
    tables,
    selectedTable,
    views,
    selectedView,
    sheets,
    selectedSheet,
    items,
    readyCount: items.filter(i => !i.duplicate).length,
    duplicateCount: items.filter(i => i.duplicate).length,
  }

  // 清理过期预览缓存
  const now = Date.now()
  for (const [k, v] of previews) if (now - v.at > PREVIEW_TTL_MS) previews.delete(k)
  previews.set(previewId, { at: now, preview })

  return preview
}

function safeFileName(name: string, idx: number, token: string): string {
  const ext = extname(name).toLowerCase()
  const validExt = VIDEO_EXT.test(ext) ? ext : '.mp4'
  const stem = name.slice(0, ext ? -ext.length : undefined).replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48)
  const tag = token.replace(/[^a-zA-Z0-9]/g, '').slice(-6) || 'vid'
  return `${String(idx + 1).padStart(3, '0')}_${stem || 'video'}_${tag}${validExt}`
}

function csvCell(s?: string) {
  const str = String(s ?? '')
  return /[",\r\n]/.test(str) ? `"${str.replaceAll('"', '""')}"` : str
}

async function runV4Command(args: string[], library: string): Promise<Record<string, unknown>> {
  const runner = process.env.CONTENT_RSI_V4_BOARD_V4_BIN
  const cmd = runner || process.execPath
  const cmdArgs = runner ? args : [...process.execArgv, V4_ENTRY, ...args]
  const res = await execFileAsync(cmd, cmdArgs, {
    timeout: 180_000,
    maxBuffer: 10 * 1024 * 1024,
    env: { ...process.env, CONTENT_RSI_V4_GAMES_DIR: library },
  })
  const text = res.stdout.trim()
  return text ? (JSON.parse(text) as Record<string, unknown>) : {}
}

export async function enqueueFeishuVideos(
  previewId: string,
  selectedIds: string[] | undefined,
  library: string,
): Promise<EnqueueResult> {
  const entry = previews.get(previewId)
  if (!entry || Date.now() - entry.at > PREVIEW_TTL_MS) {
    throw new BoardError('预览已过期，请重新粘贴飞书链接解析')
  }
  const { preview } = entry
  const picked = selectedIds?.length
    ? preview.items.filter(i => selectedIds.includes(i.id))
    : preview.items.filter(i => !i.duplicate)
  if (!picked.length) throw new BoardError('没有可加入队列的视频条目')

  const baseDir = dirname(library)
  const tag = ([preview.selectedTable || preview.token.slice(0, 12), preview.selectedView || preview.selectedSheet]
    .filter(Boolean).join('-').replace(/[^a-zA-Z0-9_-]/g, '')) || 'batch'
  const batchDir = resolve(baseDir, '选题', `飞书-${tag}`)
  const videoDir = resolve(batchDir, '视频')

  const inputs: Array<{ input: string; cand: VideoCandidate }> = []
  let downloaded = 0

  for (let i = 0; i < picked.length; i++) {
    const cand = picked[i]
    if (cand.kind === 'url') {
      inputs.push({ input: cand.value, cand })
      continue
    }
    if (!cand.baseToken || !cand.tableId || !cand.recordId || !cand.fileToken) {
      throw new BoardError(`附件 ${cand.value} 缺少下载定位信息`)
    }
    mkdirSync(videoDir, { recursive: true })
    const fileName = safeFileName(cand.value, i, cand.fileToken)
    const fullPath = resolve(videoDir, fileName)
    if (!fullPath.startsWith(videoDir + sep)) throw new BoardError('附件文件名非法')
    if (!existsSync(fullPath) || statSync(fullPath).size === 0) {
      await runLark([
        'base', '+record-download-attachment',
        '--base-token', cand.baseToken,
        '--table-id', cand.tableId,
        '--record-id', cand.recordId,
        '--file-token', cand.fileToken,
        '--output', './' + fileName,
        '--overwrite',
        '--as', 'user',
        '--json',
      ], videoDir, 180_000)
    }
    if (!existsSync(fullPath) || statSync(fullPath).size === 0) {
      throw new BoardError(`附件下载失败或为空：${cand.value}`)
    }
    downloaded++
    inputs.push({ input: fullPath, cand })
  }

  // 走 V4 官方 queue add，自动遵守工坊版本固定与固定样例预检
  const tmp = mkdtempSync(join(tmpdir(), 'v4-board-enqueue-'))
  let addRes: { added?: number; items?: string[]; skipped?: string[]; rejected?: Array<{ input: string; problem: string }>; version?: string; running?: boolean }
  try {
    const listFile = join(tmp, 'inputs.txt')
    writeFileSync(listFile, inputs.map(x => x.input).join('\n') + '\n', { mode: 0o600 })
    addRes = await runV4Command(['queue', 'add', '--file', listFile], library) as typeof addRes
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }

  // 落一份轻量标题映射，让看板能显示飞书里的中文原作名和批名
  const addedItems = addRes.items ?? []
  if (addedItems.length) {
    mkdirSync(batchDir, { recursive: true })
    writeFileSync(join(batchDir, 'meta.json'), JSON.stringify({ title: preview.title, url: preview.url, updatedAt: new Date().toISOString() }, null, 2) + '\n', { mode: 0o600 })
    const skippedSet = new Set(addRes.skipped ?? [])
    const rejectedSet = new Set((addRes.rejected ?? []).map(r => r.input))
    const accepted = inputs.filter(x => !skippedSet.has(x.input) && !rejectedSet.has(x.input))
    const csvPath = join(batchDir, '生产清单.csv')
    const header = '视图序号,名称,队列编号,飞书记录ID,视频链接,视频路径\n'
    const lines = accepted.map((x, idx) => [
      x.cand.rowNo,
      x.cand.title,
      addedItems[idx] ?? '',
      x.cand.recordId ?? '',
      x.cand.kind === 'url' ? x.input : '',
      x.cand.kind === 'attachment' ? x.input : '',
    ].map(csvCell).join(','))
    if (!existsSync(csvPath)) writeFileSync(csvPath, header + lines.join('\n') + '\n', { mode: 0o600 })
    else writeFileSync(csvPath, readFileSync(csvPath, 'utf8').trimEnd() + '\n' + lines.join('\n') + '\n', { mode: 0o600 })
  }

  // 队列没跑时自动拉起后台队列
  let startedQueue = false
  if (addedItems.length > 0 && !writer(join(library, '.queue'))) {
    await runV4Command(['queue', 'run', '--detach'], library)
    startedQueue = true
  }

  previews.delete(previewId)
  return {
    added: addRes.added ?? addedItems.length,
    items: addedItems,
    skipped: addRes.skipped ?? [],
    rejected: addRes.rejected ?? [],
    downloaded,
    startedQueue,
    version: addRes.version,
    batchLabel: preview.title,
  }
}
