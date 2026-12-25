import { parseArgs } from 'node:util'
import { openReviews, projectList, playable } from './reviews.mjs'

import { activityStats, newToken } from './review-events.mjs'

const str = { type:'string' }
const filters = { id:str, version:str, reviewer:str, tag:{ ...str, multiple:true }, batch:str, current:{ type:'boolean' } }
const commands = { list:filters, get:filters, export:{ ...filters, format:str }, save:{}, rename:{} }

function csv(rows) {
  const fields = ['id','version','reviewer','name','internal','kind','comment','started','durationMs','reason','updated','token','legacy']
  const quote = value => {
    let s = String(value ?? '')
    if (/^\s*[=+@-]|^[\t\r\n]/.test(s)) s = "'" + s
    return '"' + s.replaceAll('"','""') + '"'
  }
  return '\uFEFF' + [fields.join(','), ...rows.map(r => fields.map(k => quote(r[k])).join(','))].join('\r\n')
}

export async function reviewCommand(args, { api, dir, read }) {
  const [action = 'list', ...rest] = args
  if (!Object.hasOwn(commands,action)) throw Error('用法 reviews list|get|export|save|rename，参见 REVIEW-READY.md')
  const { values:opt, positionals:pos } = parseArgs({ args:rest, options:commands[action], allowPositionals:true })
  if (action === 'rename') {
    if (pos.length !== 2) throw Error('请指定内部成员 ID 和显示名。')
    const db = openReviews(dir)
    try { return db.rename(...pos) } finally { db.close() }
  }
  if (action === 'get') {
    if (pos.length !== 1 || opt.id) throw Error('用法 reviews get 编号 [--version 版本]')
    opt.id = pos[0]
  } else if (pos.length) throw Error('不接受位置参数。')
  if (opt.version && !/^[1-9]\d*$/.test(opt.version)) throw Error('版本必须为正整数。')
  if (opt.format && !['csv','json'].includes(opt.format)) throw Error('导出格式可选 json 或 csv。')
  const input = action === 'save' ? await read() : null
  const state = await api('state')
  if (!state.local || !Array.isArray(state.projects)) throw Error('请连接本机工作台。')
  const db = openReviews(dir, action !== 'save')
  try {
    if (action === 'save') {
      if (input?.score != null) throw Error('已关闭评分，请发送评论。')
      return db.append({...input,kind:'comment',token:input?.token ?? newToken()}, state.projects.find(p => p.id === input?.id))
    }
    const projects = projectList(state,dir)
    if (opt.id && !projects.some(p => p.id === opt.id)) throw Error('请指定完整作品编号。')
    const picked = new Map(projects.filter(p =>
      (!opt.id || p.id === opt.id) &&
      (!opt.batch || p.batch === opt.batch.toLowerCase() || p.batchFirst === opt.batch) &&
      (opt.tag || []).every(tag => [...p.tags,...p.autoTags].includes(tag.normalize()))
    ).map(p => [p.id,p]))
    const versions = new Map()
    const include = (p,version) => {
      if (opt.version && +opt.version !== version) return false
      if (opt.current && (!playable(p) || p.version !== version)) return false
      const key = p.id + '/' + version
      if (!versions.has(key)) versions.set(key, {id:p.id,version,rows:[]})
      return versions.get(key)
    }
    for (const p of picked.values()) if (playable(p)) include(p,p.version)
    const reviews = []
    for (const row of db.timeline()) {
      const p = picked.get(row.id)
      if (!p) continue
      const group = include(p,row.version)
      if (!group) continue
      group.rows.push(row)
      if (!opt.reviewer || opt.reviewer === row.reviewer) reviews.push(row)
    }
    if (opt.format === 'csv') return csv(reviews)
    const games = [...versions.values()].map(({id,version,rows}) => {
      const p = picked.get(id)
      return { id, version, current:playable(p) && p.version === version, batchFirst:p.batchFirst,
        stats:activityStats(rows), ...(opt.reviewer ? { reviewed:rows.some(r=>r.reviewer === opt.reviewer && r.kind!=='play') } : {}) }
    })
    return { members:db.members(), count:reviews.length, reviews, games }
  } finally { db.close() }
}
