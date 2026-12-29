// 选题表是本机的一份 CSV，人和 Claude 都可以直接改。脚本只做两件容易手误的事：追加候选，给指定的选题备视频并回填。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { material } from '../../../../system/material/index.ts'
import { idOf, openMaterials } from '../../../../system/material/store.ts'
import { home } from '../../../../system/workshop/files.ts'
import { reviewLink } from '../../../../system/workshop/game.ts'
import { safeLine } from '../../../../system/workshop/runtime.ts'

const usage = `topics.ts add <候选.json>    追加候选，JSON 是数组，每条的键就是列名
topics.ts prepare <编号>...    把这几条的视频备进素材库，回填素材编号和状态，不启动制作`
const file = resolve(process.env.CONTENT_RSI_V4_TOPICS_FILE || join(home,'选题/选题库.csv'))
// 只用来建新表。建好以后以表里的表头为准，列可以增删、改顺序。
const columns = ['编号','采集日期','批次','链接','标题','平台','类型','方向','时长','发布时间','播放量','点赞量','备注','素材编号','状态']
const states = {waiting:'备视频中',ready:'已备好',failed:'拿不到'}
type Table = {head:string[], rows:string[][]}

function open():Table {
  if (!existsSync(file)) return {head:[...columns],rows:[]}
  let text:string
  try { text = new TextDecoder('utf-8',{fatal:true}).decode(readFileSync(file)) }
  catch { throw new Error('选题表不是 UTF-8 编码，请在表格软件里另存为 CSV UTF-8：'+file) }
  const rows:string[][] = []
  let row:string[] = []
  for (const [,quoted,plain,end] of text.matchAll(/(?:"((?:[^"]|"")*)"|([^,\r\n]*))(,|\r?\n|\r|$)/g)) {
    row.push(quoted?.replaceAll('""','"') ?? plain)
    if (end!==',') { if (row.some(Boolean)) rows.push(row); row = [] }
  }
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
  const t = open(), known = t.head.length, fresh:string[][] = []
  const seen = new Map(t.rows.map(row => [keyOf(read(t,row,'链接')),row]))
  const skipped:{链接:string, row:string[]}[] = [], rejected:{链接:string, problem:string}[] = []
  const today = new Date().toLocaleDateString('sv-SE')
  for (const item of items) {
    let 链接 = String(item?.链接 ?? '')
    try { 链接 = reviewLink(链接) } catch (e) { rejected.push({链接,problem:(e as Error).message}); continue }
    const same = seen.get(idOf(链接))
    if (same) { skipped.push({链接,row:same}); continue }
    const row:string[] = []
    for (const [name,value] of Object.entries({采集日期:today,批次:today,状态:'候选',...item,链接})) {
      const text = String(value ?? '').replace(/\s+/g,' ').trim()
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
