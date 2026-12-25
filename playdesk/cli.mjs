import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { checkPrompt } from './claude.mjs'
import { autoTags, customTags, privateDir, tagFile, tagStore } from './tags.mjs'
import { exportGame, locate } from './game-export.mjs'
import { recoveryInfo } from './public/reviews.js'

export async function request(path, data, origin = 'http://127.0.0.1:4317') {
  check(/^http:\/\/127\.0\.0\.1:\d+$/.test(origin), '只允许本机工作台。')
  const res = await fetch(origin + '/api/' + path, {
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
    ...(data && {
      method: 'POST',
      headers: { Origin: origin, 'X-Playdesk': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    }),
  })
  const result = await res.json()
  if (!res.ok) throw Error(result.error || '工作台请求失败 ' + res.status)
  return result
}

function check(ok, message) {
  if (!ok) throw Error(message)
}
function fields(value, names) {
  check(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every((key) => names.includes(key)), '仅接受字段 ' + names.join(', '))
}

async function input(stdin) {
  let raw = ''
  const decoder = new TextDecoder('utf-8', { fatal: true })
  for await (const part of stdin) {
    raw += typeof part === 'string' ? part : decoder.decode(part, { stream: true })
    check(raw.length <= 32_000_000, '输入过长。')
  }
  try {
    return JSON.parse((raw + decoder.decode()).replace(/^\uFEFF/, ''))
  } catch {
    throw Error('请从 stdin 传入 UTF-8 JSON。')
  }
}

function validate(batch, models, expect) {
  fields(batch, ['token', 'tags', 'rows'])
  const { rows, token } = batch
  check(typeof token === 'string' && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(token),
    '请提供显式 UUID token。')
  check(Array.isArray(rows) && rows.length, 'rows 不能为空。')
  if (expect !== undefined) check(String(rows.length) === expect, '实际行数 ' + rows.length + '，与 --expect 不符。')
  const common = customTags(batch.tags)
  const specs = rows.map((row, i) => {
    try {
      fields(row, ['model', 'effort', 'text', 'tags'])
      const { model, effort, text } = row
      const m = models.find((item) => item.id === model)
      check(m, '未知 model，请运行 models。')
      check(m.levels.includes(effort), 'effort 可选 ' + m.levels.join(', '))
      check(typeof text === 'string' && text.trim() && text.trim().length <= 50000 && text.isWellFormed(),
        'text 须为非空文字，最多 50000 字。')
      if (m.provider === 'claude') checkPrompt(text.trim())
      return { model, effort, text, tags: customTags([...common, ...customTags(row.tags)]) }
    } catch (error) {
      throw Error('第 ' + (i + 1) + ' 行 ' + error.message)
    }
  })
  const payload = { token: token.toLowerCase(), rows: specs }
  check(JSON.stringify(payload).length <= 8_000_000, '批次超过工作台请求上限。')
  return payload
}

async function submit(api, dir, payload, summary) {
  const { token, rows } = payload
  const store = tagStore(tagFile(dir))
  try {
    const digest = createHash('sha256').update(JSON.stringify(rows)).digest('hex')
    const previous = store.reserve(token, digest)
    let ids = previous
    if (!ids) {
      try {
        ;({ ids } = await api('batch', payload))
        check(Array.isArray(ids) && ids.length === rows.length && new Set(ids).size === rows.length &&
          ids.every((id) => typeof id === 'string' && /^\d{4,}$/.test(id)), '返回编号异常。')
        const projects = new Map((await api('state')).projects.map((p) => [p.id, p]))
        check(ids.every((id, i) => {
          const p = projects.get(id), row = rows[i]
          return p && p.text === row.text.trim() && p.model === row.model && p.effort === row.effort
        }), '返回项目与输入不符，请核对 UUID。')
        store.finish(token, rows, ids)
      } catch (error) {
        throw Error(error.message + ' 批次 ' + token + ' 可能已受理。请仅以原 UUID 和原输入重试。')
      }
    }
    return { ...summary, replay: !!previous, ids, rows: summary.rows.map((r, i) => ({ ...r, id: ids[i] })) }
  } finally {
    store.close()
  }
}

const str = { type: 'string' }
const commands = {
  uuid: {}, models: {}, batch: { 'dry-run': { type: 'boolean' }, expect: str },
  list: { batch: str, tag: { ...str, multiple: true }, status: str, model: str, effort: str },
  chat: { 'dry-run': {type:'boolean'}, send: {type:'boolean'} },
  status: {}, locate: {}, export: {}, tags: {}, reviews: {},
}

export async function cli(argv, { api = request, stdin = process.stdin, dir = privateDir } = {}) {
  const [command, ...args] = argv
  if (!command || command === '--help') return { commands: Object.keys(commands), usage: 'CLI-READY.md' }
  if (command === 'reviews') {
    const { reviewCommand } = await import('./review-cli.mjs')
    return reviewCommand(args, { api, dir, read: () => input(stdin) })
  }
  check(Object.hasOwn(commands, command), '未知命令，参见 CLI-READY.md。')
  const { positionals: pos, values: opt } = parseArgs({ args, options: commands[command], allowPositionals: true })
  if (['uuid', 'models', 'batch', 'list'].includes(command)) check(!pos.length, '不接受位置参数。')
  if (command === 'uuid') return { token: randomUUID() }
  const state = await api('state')
  check(state.local && Array.isArray(state.projects) && Array.isArray(state.models), '请连接本机 Playdesk。')
  if (command === 'chat') {
    check(pos.length===1 && !!opt['dry-run']!==!!opt.send,'用法 chat 编号 --dry-run 或 --send，参见 CHAT-READY.md。')
    const {chatCommand}=await import('./chat-cli.mjs')
    return chatCommand({id:pos[0],input:await input(stdin),state,api,dir,dryRun:!opt.send})
  }
  if (command === 'models') return { models: state.models, status: state.status, tagAPI: !!state.tagAPI }
  if (command === 'batch') {
    const payload = validate(await input(stdin), state.models, opt.expect)
    const summary = {
      dryRun: !!opt['dry-run'], token: payload.token, count: payload.rows.length,
      rows: payload.rows.map(({ model, effort, text, tags }, i) =>
        ({ row: i + 1, model, effort, chars: text.trim().length, tags })),
    }
    return summary.dryRun ? summary : submit(api, dir, payload, summary)
  }
  const byId = (id) => {
    const project = state.projects.find((p) => p.id === id)
    check(project && /^\d{4,}$/.test(id), '请给出有效的完整作品编号。')
    return project
  }
  if (command === 'locate' || command === 'export') {
    check(pos.length === 1, '请指定一个编号。')
    const p = byId(pos[0])
    const game = locate(state.root, p)
    if (command === 'locate') return game
    return exportGame(game, join(dir, 'exports'), async () => {
      const next = (await api('state')).projects.find((item) => item.id === p.id)
      check(next?.status === 'ready' && next.ready && next.version === p.version && next.started === p.started,
        '导出时任务发生变化，请稍后重试。')
    })
  }
  let store
  try {
    const readOnly = command !== 'tags' || pos[0] === 'get'
    if (!state.tagAPI && existsSync(join(dir, 'tags.sqlite')))
      store = tagStore(tagFile(dir, { readOnly }), undefined, { readOnly })
    function view(p) {
      const { id, model, effort, status, ready, version, created, device } = p
      const { tags = [], batch } = state.tagAPI ? p : store?.read(id) || {}
      const guidance = recoveryInfo(p)
      return { id, model, effort, status, ready, version, created, device, batch, tags, autoTags: autoTags(p),
        ...(guidance && {guidance}), ...(p.recovery && {recovery:p.recovery}) }
    }
    if (command === 'list') {
      if (opt.batch) opt.batch = opt.batch.toLowerCase()
      const projects = state.projects.map(view).filter((p) =>
        ['batch', 'status', 'model', 'effort'].every((k) => opt[k] === undefined || opt[k] === p[k]) &&
        (opt.tag || []).every((t) => [...p.tags, ...p.autoTags].includes(t.normalize())))
      return { count: projects.length, projects }
    }
    if (command === 'status') {
      check(pos.length, '请指定作品编号。')
      return { projects: pos.map((id) => view(byId(id))) }
    }
    const [action, id, ...values] = pos
    const p = view(byId(id))
    if (action === 'get' && !values.length) return p
    check(['set', 'add', 'remove'].includes(action) && (values.length || action === 'set'),
      '用法 tags get|add|remove|set 编号 [标签…]')
    const clean = customTags(values)
    const tags = customTags(action === 'add' ? [...p.tags, ...clean] :
      action === 'remove' ? p.tags.filter((tag) => !clean.includes(tag)) : clean)
    if (state.tagAPI) return view(await api(id + '/tags', { tags, expected: p.tags }))
    store ??= tagStore(tagFile(dir))
    store.edit(id, tags, p.tags)
    return { ...p, tags }
  } finally {
    store?.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await cli(process.argv.slice(2))
    console.log(typeof result === 'string' ? result : JSON.stringify(result))
  } catch (error) {
    console.error(JSON.stringify({ error: error.message }))
    process.exitCode = 1
  }
}
