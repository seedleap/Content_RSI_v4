import { clipName } from './public/preview-kit/formats.js'
import { DatabaseSync } from 'node:sqlite'
import { writeFileSync, mkdirSync, lstatSync, readdirSync, copyFileSync, constants, rmSync } from 'node:fs'
import { basename, join, extname } from 'node:path'
import { Busy, checkPrompt } from './claude.mjs'
import { autoTags, customTags, tagStore } from './tags.mjs'
import { copyGame } from './fork-files.mjs'
import { inputStamp, planRetry, publicRecovery, recheck, waits } from './recovery.mjs'

export class InputError extends Error {}
function requireThat(ok, msg) {
  if (!ok) throw new InputError(msg)
}
export const active = (p) => ['queued', 'working', 'stopping'].includes(p.status)
function forkable(p) {
  return (
    p.status === 'ready' &&
    p.ready &&
    !p.pending &&
    !!(p.provider === 'claude'
      ? p.session?.sessionId && p.session.established && p.session.slotId != null
      : p.session?.threadId)
  )
}
export const movieName = /^[0-9a-f-]{36}\.(?:mov|webm|mp4|m4v|mkv|avi)$/i

function newFolder(root, records) {
  const taken = [...readdirSync(root), ...records.keys()]
  let n = taken.reduce((n, s) => (/^\d{1,9}$/.test(s) ? Math.max(n, Number(s)) : n), 0)
  while (true) {
    const id = String(++n).padStart(4, '0')
    try {
      mkdirSync(join(root, id), { mode: 0o700 })
      return id
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
    }
  }
}

export function entry(cwd) {
  if (!lstatSync(cwd, { throwIfNoEntry: false })?.isDirectory()) return null
  for (const folder of ['dist', 'build', '.', 'public']) {
    const dir = join(cwd, folder)
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue
    const file = lstatSync(join(dir, 'index.html'), { throwIfNoEntry: false })
    if (file?.isFile() && file.size && file.nlink === 1) return folder
  }
  return null
}

function readableError(e) {
  if (e.code === 'ENOENT') return '找不到本地项目或素材，请检查文件夹。'
  return String(e.message || e)
    .replace(/(bearer\s+|sk-)[a-z0-9._-]+/gi, '[已隐去]')
    .slice(0, 420)
}

export class Desk {
  constructor({ root, data, models, run, changed = () => {}, capture = async () => {}, tagsPath }) {
    this.root = root
    this.data = data
    this.models = models
    this.run = run
    this.changed = changed
    this.capture = capture
    this.jobs = new Map()
    this.timers = new Map()
    this.captures = new Set()
    for (const dir of [root, data, join(data, 'clips'), join(data, 'covers')])
      mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(join(data, 'playdesk.sqlite'))
    this.db.exec('CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, body TEXT NOT NULL)')
    this.db.exec('CREATE TABLE IF NOT EXISTS batches(token TEXT PRIMARY KEY, ids TEXT NOT NULL)')
    this.records = new Map(
      this.db
        .prepare('SELECT * FROM projects ORDER BY CAST(id AS INTEGER)')
        .all()
        .map((r) => [r.id, JSON.parse(r.body)]),
    )
    this.upsert = this.db.prepare('INSERT OR REPLACE INTO projects VALUES (?,?)')
    this.labels = tagStore(tagsPath || join(data, 'tags.sqlite'), this.db)
    this.batches = new Map()
    for (const row of this.db.prepare('SELECT token, ids FROM batches').iterate())
      this.indexBatch(row.token, JSON.parse(row.ids))
  }
  indexBatch(token, ids) {
    for (const id of ids) this.batches.set(id, { token, first: ids[0] })
  }
  editTags(p, params) {
    try {
      requireThat(Array.isArray(params?.tags), '请提供标签列表。')
      this.labels.edit(p.id, params.tags, params.expected)
    } catch (error) {
      throw new InputError(error.code ? '标签保存失败，请重试。' : error.message)
    }
    this.changed(p.id)
  }
  save(p) {
    this.upsert.run(p.id, JSON.stringify(p))
    this.changed(p.id)
  }
  cwd(p) {
    return join(this.root, p.id)
  }
  cover(p) {
    return join(this.data, 'covers', p.id + '.jpg')
  }
  project(id) {
    const p = this.records.get(id)
    requireThat(p, '找不到这款游戏。')
    return p
  }
  public(p, detail = false, local = true) {
    const { session, pending, clip, messages, ...view } = p
    const batch = this.batches.get(p.id)
    return {
      ...view,
      ...publicRecovery(p),
      tags: this.labels.read(p.id).tags,
      canFork: forkable(p),
      autoTags: [...autoTags(p), ...(p.forkedFrom ? ['分支来源:' + p.forkedFrom] : [])],
      batch: local ? batch?.token : undefined,
      batchFirst: batch?.first,
      ...(detail ? { messages, live: this.jobs.get(p.id)?.live, sent: !!session?.sent } : {}),
    }
  }
  recover() {
    for (const p of this.records.values()) {
      if (this.jobs.has(p.id) || this.timers.has(p.id)) continue
      const r = p.pending?.recovery
      if (p.status === 'queued' && r?.attemptedSend) {
        p.status='halted'
        p.problem='发送结果未确认，请先核对原会话，禁止自动补发。'
        this.save(p)
      } else if (p.status === 'queued' && r?.attempts && r.phase==='waiting') this.schedule(p,r.nextAt)
      else if (p.status === 'queued') this.launch(p)
      else if (p.status === 'working' && p.session?.sent && p.session.termId && p.provider === 'claude') {
        if (r) {
          if (!r.attemptedSend || !p.session.sentAt || !(r.checks < waits.length)) {
            p.status='halted'
            p.problem='原运行已中断，无法继续自动核对。请检查原会话，禁止重发。'
            this.save(p)
            continue
          }
          r.phase='checking'
          r.checks++
          delete r.nextAt
        }
        this.launch(p, true)
      }
      else if (active(p)) {
        p.status = 'halted'
        p.problem = r ? '上次运行中断，文件已保留。请核对原会话的发送和交付状态。' :
          '上次运行中断，文件已保留。可以在对话中继续。'
        this.save(p)
      }
    }
  }
  model(row) {
    const m = this.models.find((m) => m.id === row.model)
    requireThat(m && m.levels.includes(row.effort), '所选模型或推理强度不可用，请重新选择。')
    return { model: m.id, provider: m.provider, effort: row.effort }
  }
  checkText(text, provider) {
    requireThat(typeof text === 'string' && text.length <= 50000, '请检查输入内容。')
    if (provider === 'claude') {
      try {
        checkPrompt(text)
      } catch (e) {
        throw new InputError(e.message)
      }
    }
  }
  clipPath(clip) {
    requireThat(typeof clip === 'string' && clipName.test(clip), '素材编号不正确。')
    const path = join(this.data, 'clips', clip)
    requireThat(lstatSync(path, { throwIfNoEntry: false })?.isFile(), '视频找不到了，请重新添加。')
    return path
  }
  batch({ rows, token, tags }, device) {
    requireThat(typeof token === 'string' && /^[a-f0-9-]{36}$/.test(token), '批次标识无效。')
    const last = this.db.prepare('SELECT ids FROM batches WHERE token=?').get(token)
    if (last) return JSON.parse(last.ids)
    requireThat(Array.isArray(rows) && rows.length, '请先添加创意。')
    let labels
    try {
      const common = customTags(tags)
      labels = rows.map((row) => customTags([...common, ...customTags(row?.tags)]))
    } catch (error) {
      throw new InputError(error.message)
    }
    const specs = rows.map((row) => {
      const original = row.source ? this.project(row.source) : row
      const text = String(row.text ?? original.text ?? '').trim(),
        clip = original.clip || null
      const opts = this.model(row)
      this.checkText(text, opts.provider)
      requireThat(text || clip, '每行至少写一句话或添加一份素材。')
      if (clip) this.clipPath(clip)
      const libraryId = clip && typeof row.libraryId === 'string' && /^[a-z0-9][a-z0-9_-]{0,95}$/i.test(row.libraryId) ? row.libraryId : undefined
      return { text, clip, ...(libraryId ? { libraryId } : {}), filename: clip ? String(original.filename || '视频').slice(0, 250) : '', ...opts }
    })
    const made = []
    for (const [i,spec] of specs.entries()) {
      const id = newFolder(this.root, this.records)
      const p = {
        ...spec,
        id,
        device,
        created: Date.now(),
        favorite: false,
        played: false,
        ready: false,
        version: 0,
        screenshot: 0,
        messages: [],
        status: spec.text ? 'queued' : 'answered',
        pending: spec.text ? { text: spec.text } : null,
        problem: spec.text ? '' : '素材已保存。在对话框输入想法后开始制作。',
      }
      if (p.clip) {
        p.asset = 'reference' + extname(p.clip)
        copyFileSync(join(this.data, 'clips', p.clip), join(this.cwd(p), p.asset), constants.COPYFILE_FICLONE)
      }
      p.messages.push({ role: 'user', text: spec.text, file: p.filename })
      const initialTags = labels[i]
      if (p.pending && p.provider === 'claude' && !initialTags.includes('关闭自动恢复') &&
          (initialTags.includes('杰宇') || initialTags.includes('自动恢复')))
        p.pending.recovery={phase:'initial',attempts:0,checks:0,attemptedSend:false,stamp:inputStamp(p,this.cwd(p))}
      made.push(p)
    }
    return this.commitBatch(token, made, labels)
  }
  fork({ parents, rows, token }, device) {
    requireThat(typeof token === 'string' && /^[a-f0-9-]{36}$/.test(token), '批次标识无效。')
    const last = this.db.prepare('SELECT ids FROM batches WHERE token=?').get(token)
    if (last) return JSON.parse(last.ids)
    requireThat(
      Array.isArray(parents) && parents.length && Array.isArray(rows) && rows.length,
      '请选择原版并填写分支消息。',
    )
    const seen = new Set()
    const specs = parents.flatMap((ref) => {
      requireThat(
        typeof ref?.id === 'string' && /^\d{4,}$/.test(ref.id) && !seen.has(ref.id),
        '原版编号无效或重复。',
      )
      seen.add(ref.id)
      const p = this.project(ref.id)
      requireThat(
        forkable(p) && p.version === ref.version && entry(this.cwd(p)),
        p.id + ' 的状态或版本已变化，请重新选择可试玩的原版。',
      )
      return rows.map((row) => {
        requireThat(typeof row?.text === 'string' && row.text.trim(), '每行都需要一条分支消息。')
        const opts = this.model(row.models?.[p.provider] ?? row)
        requireThat(opts.provider === p.provider, 'Claude 和 Codex 无法跨服务继承会话，请选择原服务的模型。')
        this.checkText(row.text, opts.provider)
        return { p, opts, text: row.text }
      })
    })
    const created = [],
      made = []
    try {
      for (const { p, opts, text } of specs) {
        const id = newFolder(this.root, this.records)
        const target = join(this.root, id)
        created.push(target)
        const stamp = copyGame(this.cwd(p), target)
        requireThat(entry(target), p.id + ' 缺少可复制的网页入口。')
        // Messages are for display only. Only pending.text goes to the provider.
        const inherited = p.messages.slice(p.messages.findLastIndex((m) => m.role === 'system') + 1)
        made.push({
          id,
          ...opts,
          text,
          device,
          created: Date.now(),
          favorite: false,
          played: false,
          clip: p.clip,
          filename: p.filename,
          asset: p.asset,
          forkedFrom: p.id,
          forkVersion: p.version,
          ready: false,
          version: 0,
          screenshot: 0,
          messages: [...inherited, { role: 'user', text }],
          status: 'queued',
          pending: { text, forkStamp: stamp },
          problem: '',
        })
      }
      return this.commitBatch(
        token,
        made,
        made.map(() => []),
      )
    } catch (err) {
      for (const dir of created) {
        if (!this.records.has(basename(dir))) rmSync(dir, { recursive: true, force: true })
      }
      if (err instanceof InputError) throw err
      throw new InputError('分支复制失败，请检查可用空间、文件权限和项目内的链接。')
    }
  }
  commitBatch(token, made, labels) {
    const ids = made.map((p) => p.id)
    this.db.exec('BEGIN')
    try {
      for (const p of made) this.upsert.run(p.id, JSON.stringify(p))
      this.db.prepare('INSERT INTO batches VALUES (?,?)').run(token, JSON.stringify(ids))
      ids.forEach((id, i) => this.labels.init(id, labels[i], token))
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
    this.indexBatch(token, ids)
    for (const p of made) {
      this.records.set(p.id, p)
      if (p.pending) this.launch(p)
      else this.changed(p.id)
    }
    return ids
  }
  chat(p, row) {
    requireThat(!active(p), '这款游戏还在制作，结束后可继续发送。')
    requireThat(![...this.jobs.values()].some((j) => j.forking === p.id), '正在分叉原会话，请稍后再发送。')
    const text = String(row.text || '').trim(),
      opts = this.model(row)
    this.checkText(text, opts.provider)
    if (p.forkedFrom && !p.version) requireThat(opts.provider === p.provider, '请先在原服务完成分叉。')
    const attachments = row.videos || []
    requireThat(Array.isArray(attachments) && (text || attachments.length), '请输入消息或添加素材。')
    requireThat(lstatSync(this.cwd(p)).isDirectory(), '游戏目录已变更。')
    const videos = attachments.map(({ clip, filename }, i) => ({
      source: this.clipPath(clip),
      name: String(filename || '视频').slice(0, 250),
      asset: 'reference-' + (p.messages.length + 1) + '-' + (i + 1) + '-' + clip.slice(0, 8) + extname(clip),
    }))
    for (const video of videos)
      copyFileSync(
        video.source,
        join(this.cwd(p), video.asset),
        constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL,
      )
    const message = { role: 'user', text, file: videos.map((v) => v.name).join('\n') }
    if (!text) {
      p.messages.push(message)
      this.save(p)
      return
    }
    if (opts.provider !== p.provider) {
      delete p.session
      p.messages.push({ role: 'system', text: '已切换到新会话，沿用项目文件，不转发之前的对话。' })
    }
    Object.assign(p, opts, {
      status: 'queued',
      pending: {
        text,
        settingsChanged: p.model !== opts.model || p.effort !== opts.effort,
        forkStamp: p.pending?.forkStamp,
      },
      problem: '',
    })
    p.messages.push(message)
    this.save(p)
    this.launch(p)
  }
  resume(p) {
    requireThat(!active(p) && p.pending, '没有待继续的任务。')
    requireThat(!p.pending.recovery?.attemptedSend, '可能已发送，请先核对原会话，不能重放这条输入。')
    delete p.pending.recovery // a deliberate manual turn gets no fresh automatic budget
    p.status = 'queued'
    p.problem = ''
    this.save(p)
    this.launch(p)
  }
  stop(p) {
    requireThat(active(p), '本轮已结束。')
    clearTimeout(this.timers.get(p.id))
    this.timers.delete(p.id)
    const job = this.jobs.get(p.id)
    p.problem = ''
    p.status = job ? 'stopping' : 'halted'
    this.save(p)
    job?.control.abort()
  }
  schedule(p, at) {
    if (this.timers.has(p.id)) return
    const pending=p.pending
    const timer=setTimeout(()=>{
      if (this.timers.get(p.id)!==timer) return
      this.timers.delete(p.id)
      if (p.status==='queued' && p.pending===pending) this.launch(p)
    }, Math.max(0,at-Date.now()))
    this.timers.set(p.id,timer)
  }
  async launch(p, reconnect = false) {
    if (this.jobs.has(p.id) || this.timers.has(p.id)) return
    const recovery=p.pending?.recovery
    const id = p.id,
      control = new AbortController(),
      job = { control, live: '' }
    this.jobs.set(id, job)
    p.status = 'working'
    p.problem = ''
    if (!reconnect) p.started = Date.now()
    this.save(p)
    try {
      requireThat(lstatSync(this.cwd(p)).isDirectory(), '游戏目录已变更。')
      if (recovery && !reconnect) {
        requireThat(!recovery.attemptedSend, '发送结果未确认，请先核对原会话。')
        if (recovery.attempts) {
          recheck(p,this.cwd(p))
          requireThat(this.model(p).provider==='claude','原模型不可用，已停止自动恢复。')
          recovery.phase='retrying'
          delete recovery.nextAt
          this.save(p)
        }
      }
      // Attachments stay in the project directory. Never synthesize a prompt from their names.
      const prompt = p.pending.text
      if (!prompt?.trim() && !reconnect) {
        p.pending = null
        p.status = 'answered'
        p.problem = '素材已保存。在对话框输入想法后开始制作。'
        return
      }
      let forkOf
      if (p.forkedFrom && !p.version && !p.session) {
        const source = this.project(p.forkedFrom)
        requireThat(
          forkable(source) && source.version === p.forkVersion && p.provider === source.provider,
          '原版版本已变化，未发送消息。请从当前版本重新 Fork。',
        )
        job.forking = source.id
        forkOf = { cwd: this.cwd(source), session: { ...source.session } }
      }
      const answer = await this.run({
        id,
        root: this.root,
        data: this.data,
        firstTurn: p.version === 0 && !p.messages.some((m) => m.role === 'assistant'),
        cwd: this.cwd(p),
        prompt,
        forkOf,
        forkStamp: p.pending.forkStamp,
        settingsChanged: p.pending.settingsChanged,
        provider: p.provider,
        model: p.model,
        effort: p.effort,
        signal: control.signal,
        session: p.session,
        reconnect,
        ...(recovery && {
          recovering:recovery.attempts>0 && !reconnect,
          beforePrompt: link=>{
            control.signal.throwIfAborted()
            requireThat(!recovery.attemptedSend && !reconnect,'已尝试发送，禁止重复投递。')
            if (recovery.attempts) recheck({...p,session:{...p.session,termId:undefined}},this.cwd(p))
            recovery.attemptedSend=true
            recovery.phase='dispatch'
            p.session={...link}
            this.save(p) // durable fence even if the prompt HTTP reply is lost
          },
          reserveCheck: ()=>{
            if (!recovery.attemptedSend || recovery.checks>=waits.length) return null
            const ms=waits[recovery.checks++]
            recovery.phase='checking'
            recovery.nextAt=Date.now()+ms
            this.save(p)
            return ms
          },
          checked: ()=>{
            recovery.phase='observing'
            delete recovery.nextAt
            this.save(p)
          },
        }),
        update: (text) => {
          job.live = text
          this.changed(id)
        },
        saveSession: (value) => {
          if (forkOf) {
            const key = p.provider === 'claude' ? 'sessionId' : 'threadId'
            requireThat(value?.[key] && value[key] !== forkOf.session[key], '未能建立独立的分支会话。')
          }
          delete job.forking
          p.session = { ...value }
          this.save(p)
        },
      })
      control.signal.throwIfAborted()
      p.messages.push({ role: 'assistant', model: p.model, effort: p.effort, text: answer || '本轮已结束。' })
      p.ready = !!entry(this.cwd(p))
      p.status = p.ready ? 'ready' : 'answered'
      p.problem = p.ready ? '' : '暂时没有网页入口，可以继续对话。'
      p.pending = null
      p.version++
      if (p.ready) {
        const version = p.version
        const capture = Promise.resolve()
          .then(() => this.capture(p))
          .then((image) => {
            if (!image || p.version !== version) return
            writeFileSync(this.cover(p), image)
            p.screenshot = version
            this.save(p)
          })
          .catch(() => {})
          .finally(() => this.captures.delete(capture))
        this.captures.add(capture)
      }
    } catch (e) {
      if (control.signal.aborted) p.status = 'halted'
      else if (e instanceof Busy && !reconnect && !recovery?.attemptedSend) {
        p.status = 'queued'
        if (recovery) recovery.phase='busy'
        p.problem = e.message || '正在等待可用会话，消息尚未发送。'
        this.schedule(p,Date.now()+30000)
      } else if (!reconnect && planRetry(p,this.cwd(p),e)) {
        p.status='queued'
        p.problem='输入框超时，尚未发送，等待核对原会话。'
        this.schedule(p,recovery.nextAt)
      } else {
        p.status = 'error'
        p.problem = readableError(e)
        if (recovery?.attemptedSend && !p.session?.established)
          p.problem+=' 发送结果未确认，禁止重发，请核对原会话。'
      }
    } finally {
      this.jobs.delete(id)
      this.save(p)
    }
  }
  async close() {
    await Promise.allSettled(this.captures)
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    this.db.close()
  }
}
