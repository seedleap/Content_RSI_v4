// 选题表是本机的一份 CSV，人和 Claude 都可以直接改。脚本做两件容易手误的事：按词典校验并追加候选，给指定的选题备视频并回填。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { material } from '../../../../system/material/index.ts'
import { idOf, openMaterials } from '../../../../system/material/store.ts'
import { home } from '../../../../system/workshop/files.ts'
import { reviewLink } from '../../../../system/workshop/game.ts'
import { safeLine } from '../../../../system/workshop/runtime.ts'

const usage = `topics.ts add <候选.json>    校验分类并追加候选，JSON 是数组，每条的键就是列名
topics.ts prepare <编号>...    把这几条的视频备进素材库，回填素材编号和状态，不启动制作`
const file = resolve(process.env.CONTENT_RSI_V4_TOPICS_FILE || join(home,'选题/选题库.csv'))
const taxonomyDir = resolve(import.meta.dirname,'../taxonomy')
// 只用来建新表。建好以后以表里的表头为准，列可以增删、改顺序。
const columns = ['编号','采集日期','批次','链接','标题','平台','素材类型','play_type_l0','play_type_l1','play_type_l2','play_type_l3','theme_l0','theme_l1','theme_l2','theme_l3','theme_ip','vibe_primary','vibe_secondary','看点','时长','发布时间','播放量','点赞量','素材编号','状态']
const playCols = ['play_type_l0','play_type_l1','play_type_l2','play_type_l3'] as const
const themeCols = ['theme_l0','theme_l1','theme_l2','theme_l3'] as const
const mediaKinds = new Set(['游戏','非游戏'])
const states = {waiting:'备视频中',ready:'已备好',failed:'拿不到'}
type Table = {head:string[], rows:string[][]}

function parseCsv(text:string):string[][] {
  const rows:string[][] = []
  let row:string[] = []
  for (const [,quoted,plain,end] of text.replace(/^\uFEFF/,'').matchAll(/(?:"((?:[^"]|"")*)"|([^,\r\n]*))(,|\r?\n|\r|$)/g)) {
    row.push(quoted?.replaceAll('""','"') ?? plain)
    if (end!==',') { if (row.some(Boolean)) rows.push(row); row = [] }
  }
  return rows
}

function loadTaxonomy() {
  const table = (name:string) => {
    const rows = parseCsv(readFileSync(join(taxonomyDir,name),'utf8'))
    const head = (rows.shift() ?? []).map(s => s.trim())
    return {head,rows}
  }
  const cols = (t:{head:string[]}, names:string[], name:string) => names.map(col => {
    const i = t.head.indexOf(col)
    if (i < 0) throw new Error(`分类词典缺少列 ${col}：${name}`)
    return i
  })
  const key = (parts:string[]) => parts.join('\0')
  const playTable = table('play_type_v3.csv')
  const playIdx = cols(playTable,['l0_name','l1_name','l2_name','l3_name'],'play_type_v3.csv')
  const playTypes = new Set(playTable.rows.map(r => key(playIdx.map(i => (r[i] ?? '').trim()))))
  const themeTable = table('content_theme.csv')
  const themeIdx = cols(themeTable,['l0','l1','l2','l3'],'content_theme.csv')
  const themes = new Set(themeTable.rows.map(r => key(themeIdx.map(i => (r[i] ?? '').trim()))))
  const vibeTable = table('vibe.csv')
  const [vibeCol] = cols(vibeTable,['vibe'],'vibe.csv')
  const vibes = new Set(vibeTable.rows.map(r => (r[vibeCol] ?? '').trim()).filter(Boolean))
  return {playTypes,themes,vibes,key}
}

const clean = (value:unknown) => String(value ?? '').replace(/\s+/g,' ').trim()

function normalizeTuple(values:string[], fallback:string) {
  const out = [...values]
  for (let i = out.length - 1; i >= 0 && !out[i]; i--) out[i] = fallback
  return out
}

function validateAndNormalize(item:Record<string,unknown>, tax:ReturnType<typeof loadTaxonomy>):{fields:Record<string,string>} | {problem:string} {
  const fields:Record<string,string> = {}
  for (const [name,value] of Object.entries(item)) if (name!=='编号') fields[name] = clean(value)

  if (fields['素材类型'] && !mediaKinds.has(fields['素材类型'])) {
    return {problem:`素材类型无效：${fields['素材类型']}（只允许“游戏”或“非游戏”）`}
  }

  const playRaw = playCols.map(k => fields[k] ?? '')
  if (playRaw.some(Boolean)) {
    const play = normalizeTuple(playRaw,'Unknown')
    if (!tax.playTypes.has(tax.key(play))) {
      return {problem:`play_type_v3 无效：${play.join(' | ')}（请对照 taxonomy/play_type_v3.csv 的 l0_name–l3_name）`}
    }
    playCols.forEach((k,i) => { fields[k] = play[i] })
  }

  const themeRaw = themeCols.map(k => fields[k] ?? '')
  if (themeRaw.some(Boolean)) {
    const theme = normalizeTuple(themeRaw,'unknow')
    if (!tax.themes.has(tax.key(theme))) {
      return {problem:`content_theme 无效：${theme.join(' | ')}（请对照 taxonomy/content_theme.csv 的 l0–l3）`}
    }
    themeCols.forEach((k,i) => { fields[k] = theme[i] })
  }

  const primary = fields['vibe_primary'] ?? ''
  const secondaryRaw = fields['vibe_secondary'] ?? ''
  if (primary && !tax.vibes.has(primary)) {
    return {problem:`vibe_primary 无效：${primary}（请对照 taxonomy/vibe.csv）`}
  }
  if (secondaryRaw) {
    if (!primary) return {problem:'填了 vibe_secondary 时必须先填 vibe_primary'}
    const list = secondaryRaw.split(/[;；]/).map(s => s.trim()).filter(Boolean)
    if (!list.length) return {problem:`vibe_secondary 无有效值：${secondaryRaw}`}
    if (list.length > 2) return {problem:`vibe_secondary 最多 2 个，当前 ${list.length} 个`}
    const seen = new Set<string>([primary])
    for (const label of list) {
      if (!tax.vibes.has(label)) return {problem:`vibe_secondary 无效：${label}（请对照 taxonomy/vibe.csv）`}
      if (seen.has(label)) return {problem:`vibe_secondary 重复或与 vibe_primary 相同：${label}`}
      seen.add(label)
    }
    fields['vibe_secondary'] = list.join('; ')
  }

  return {fields}
}

function open():Table {
  if (!existsSync(file)) return {head:[...columns],rows:[]}
  let text:string
  try { text = new TextDecoder('utf-8',{fatal:true}).decode(readFileSync(file)) }
  catch { throw new Error('选题表不是 UTF-8 编码，请在表格软件里另存为 CSV UTF-8：'+file) }
  const rows = parseCsv(text)
  const head = (rows.shift() ?? []).map(name => name.trim())
  for (const name of ['编号','链接']) if (!head.includes(name)) throw new Error('选题表的表头里没有“'+name+'”列，或不是逗号分隔：'+file)
  // 没有表头的格子也留着，免得和后来新增的列错位。
  while (rows.some(r => r.length>head.length)) head.push('')
  return {head,rows}
}

function save({head,rows}:Table) {
  const line = (row:string[]) => head.map((_,i) => /[",\r\n]/.test(row[i] ?? '') ? '"'+row[i].replaceAll('"','""')+'"' : row[i] ?? '').join(',')
  mkdirSync(dirname(file),{recursive:true})
  // 带 BOM，Excel 打开中文才不乱码。
  writeFileSync(file+'.tmp','\uFEFF'+[head,...rows].map(line).join('\r\n')+'\r\n')
  renameSync(file+'.tmp',file)
}

const read = (t:Table, row:string[], name:string) => row[t.head.indexOf(name)] ?? ''
function write(t:Table, row:string[], name:string, value:string) {
  if (!t.head.includes(name)) t.head.push(name)
  row[t.head.indexOf(name)] = value
}
// 同一条视频的不同写法是同一个编号，和素材库一致。
const keyOf = (link:string) => { try { return idOf(reviewLink(link)) } catch { return } }

function add(path:string) {
  const items = JSON.parse(readFileSync(resolve(path),'utf8')) as Record<string,unknown>[]
  if (!Array.isArray(items)) throw new Error('候选需要是 JSON 数组，每条的键就是列名')
  const tax = loadTaxonomy()
  const t = open(), known = t.head.length, fresh:string[][] = []
  const seen = new Map(t.rows.map(row => [keyOf(read(t,row,'链接')),row]))
  const skipped:{链接:string, row:string[]}[] = [], rejected:{链接:string, problem:string}[] = []
  const today = new Date().toLocaleDateString('sv-SE')
  for (const item of items) {
    let 链接 = String(item?.链接 ?? '')
    try { 链接 = reviewLink(链接) } catch (e) { rejected.push({链接,problem:(e as Error).message}); continue }
    const same = seen.get(idOf(链接))
    if (same) { skipped.push({链接,row:same}); continue }
    const checked = validateAndNormalize(item,tax)
    if ('problem' in checked) { rejected.push({链接,problem:checked.problem}); continue }
    const row:string[] = []
    for (const [name,text] of Object.entries({采集日期:today,批次:today,状态:'候选',...checked.fields,链接})) {
      // 网上来的标题以这些符号开头时，表格软件会当成公式。
      if (name!=='编号') write(t,row,name,/^[=+@-]/.test(text) ? "'"+text : text)
    }
    seen.set(idOf(链接),row)
    t.rows.push(row)
    fresh.push(row)
  }
  // 用户手工加的行没有编号时一起补上。
  let last = Math.max(0,...t.rows.map(row => Number(read(t,row,'编号').match(/^T(\d+)$/)?.[1] ?? 0)))
  for (const row of t.rows) if (!read(t,row,'编号')) write(t,row,'编号','T'+String(++last).padStart(4,'0'))
  save(t)
  return {file,added:fresh.map(row => read(t,row,'编号')),total:t.rows.length,
    skipped:skipped.map(({链接,row}) => ({链接,编号:read(t,row,'编号')})),rejected,newColumns:t.head.slice(known)}
}

async function prepare(ids:string[], signal:AbortSignal) {
  const store = openMaterials(), t = open()
  const links = ids.map(id => {
    const row = t.rows.find(r => read(t,r,'编号')===id)
    if (!row) throw new Error('选题表里没有 '+id)
    try { return reviewLink(read(t,row,'链接')) } catch (e) { throw new Error(id+'：'+(e as Error).message) }
  })
  // 备视频要几分钟，期间用户可能改了表，所以每次都重新读，只改这几条的这几格。
  const fill = () => {
    const now = open(), items = []
    for (const row of now.rows.filter(r => ids.includes(read(now,r,'编号')))) {
      const key = keyOf(read(now,row,'链接')), m = key && store.get(key)
      if (!m) continue
      write(now,row,'素材编号',m.id)
      write(now,row,'状态',states[m.state])
      if (m.duration && !read(now,row,'时长')) write(now,row,'时长',String(Math.round(m.duration)))
      items.push({编号:read(now,row,'编号'),素材编号:m.id,状态:states[m.state],video:store.video(m.id),problem:m.problem})
    }
    save(now)
    return {file,page:store.page,items}
  }
  const log = (text:string) => console.error(safeLine(text))
  await material(['add',...links],signal,log)
  fill()
  try { await material(['run',...new Set(links.map(idOf))],signal,log) }
  catch (e) { fill(); throw e }
  return fill()
}

process.umask(0o077)
const controller = new AbortController()
for (const event of ['SIGINT','SIGTERM','SIGHUP'] as const) process.once(event,() => { process.exitCode = 130; controller.abort() })
try {
  const [command,...args] = process.argv.slice(2)
  if (!args.length || (command!=='add' && command!=='prepare') || (command==='add' && args.length>1)) throw new Error(usage)
  console.log(JSON.stringify(command==='add' ? add(args[0]) : await prepare(args,controller.signal),null,2))
} catch (e) {
  process.exitCode ||= 1
  console.error((e as Error).message)
}
