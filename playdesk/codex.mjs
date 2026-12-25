import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { accessCommand } from './game-access.mjs'

export function codexArgs(disabled = [], access) {
  const args = [
    'app-server',
    '--stdio',
    '--disable',
    'memories',
    '--disable',
    'external_agent_memory_import',
    '-c',
    'project_doc_max_bytes=0',
    '-c',
    'skills.bundled.enabled=false',
  ]
  if (disabled.length) {
    const rules = disabled.map((name) => '{name=' + JSON.stringify(name) + ',enabled=false}')
    args.push('-c', 'skills.config=[' + rules.join(',') + ']')
  }
  if (access) {
    const { command, trust } = access
    args.push(
      '-c',
      'hooks.PreToolUse=[{hooks=[{type="command",command=' +
        JSON.stringify(command) +
        ',timeout=5,onFailure="block"}]}]',
    )
    if (trust)
      args.push(
        '-c',
        'hooks.state={' +
          JSON.stringify(trust.key) +
          '={enabled=true,trusted_hash=' +
          JSON.stringify(trust.currentHash) +
          '}}',
      )
  }
  return args
}

// Every turn owns a stdio process. Only a saved thread ID can resume an earlier turn.
export function rpc(cwd, disabled, access, launch = spawn) {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (
      /^(CODEX_(THREAD|TURN|INTERNAL|SHELL|SESSION|SANDBOX|APP_SERVER)|CLAUDECODE|CLAUDE_CODE_|GIT_(DIR|WORK_TREE))/.test(
        key,
      )
    )
      delete env[key]
  }
  env.PWD = cwd
  const child = launch('codex', codexArgs(disabled, access), { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] })
  let next = 0,
    failure,
    onEvent = () => {},
    onExit = () => {}
  const pending = new Map()
  function failed(error) {
    if (failure) return
    failure = error
    for (const task of pending.values()) task.reject(error)
    pending.clear()
    onExit(error)
  }
  child.on('error', () => failed(new Error('无法启动本机 Codex。')))
  child.once('exit', () => failed(new Error('Codex 会话已退出。')))
  child.stdin.on('error', failed)
  const send = (body) => child.stdin.write(JSON.stringify(body) + '\n')
  createInterface({ input: child.stdout }).on('line', (line) => {
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    if (msg.method) {
      if (msg.id != null) {
        // Never silently grant a request for extra privileges or credentials.
        send({ id: msg.id, error: { code: -32601, message: 'Interactive request unavailable' } })
      } else onEvent(msg.method, msg.params || {})
      return
    }
    const task = pending.get(msg.id)
    if (!task) return
    pending.delete(msg.id)
    if (msg.error) task.reject(new Error(msg.error.message))
    else task.resolve(msg.result)
  })
  function call(method, params, ms = 45000) {
    if (failure) return Promise.reject(failure)
    const id = ++next
    let timer
    return new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Codex 接口连接超时 · ' + method)), ms)
      pending.set(id, { resolve, reject })
      send({ id, method, params })
    }).finally(() => {
      pending.delete(id)
      clearTimeout(timer)
    })
  }
  return {
    call,
    handlers(event, exit) {
      onEvent = event
      onExit = exit
      if (failure) onExit(failure)
    },
    async init() {
      await call('initialize', {
        clientInfo: { name: 'playdesk', title: 'Playdesk', version: '1.0.0' },
        capabilities: { experimentalApi: true },
      })
      send({ method: 'initialized' })
      const { data } = await call('skills/list', { cwds: [cwd], forceReload: true })
      if (!data?.[0] || data[0].errors?.length) throw new Error('未能核对 Codex 技能列表。')
      return [...new Set(data[0].skills.filter((s) => s.enabled).map((s) => s.name))]
    },
    close() {
      child.stdin.end()
      child.kill('SIGTERM')
    },
  }
}

export async function codexCatalog(cwd, connect = rpc) {
  const probe = connect(cwd, [])
  try {
    const disabled = await probe.init()
    const models = []
    let cursor
    do {
      const page = await probe.call('model/list', { cursor, includeHidden: false })
      for (const m of page.data) {
        const levels = m.supportedReasoningEfforts.map((x) => x.reasoningEffort)
        if (!m.hidden && !models.some((x) => x.id === m.model)) {
          models.push({
            provider: 'codex',
            id: m.model,
            name: m.displayName || m.model,
            levels: levels.length ? levels : ['default'],
            default: levels.length ? m.defaultReasoningEffort : 'default',
          })
        }
      }
      cursor = page.nextCursor
    } while (cursor)
    return { models, disabled }
  } finally {
    probe.close()
  }
}

// Only trust our own exact session flag for this process. Do not edit user or project hook trust.
async function projectHook(client, command, params) {
  const { data } = await client.call('hooks/list', params)
  const hook = data[0]?.hooks.find(
    (h) =>
      h.source === 'sessionFlags' &&
      h.eventName === 'preToolUse' &&
      h.handlerType === 'command' &&
      h.command === command &&
      !h.matcher &&
      !h.async &&
      h.enabled,
  )
  if (!hook?.key || !hook.currentHash || (params.threadId && hook.trustStatus !== 'trusted'))
    throw new Error('未能核对 Codex 跨游戏访问限制，已暂停派发。')
  return hook
}

export async function runCodex(job, disabled, connect = rpc) {
  const { cwd, model, effort, prompt, session, signal, saveSession, update } = job
  const command = accessCommand(cwd, job.data)
  let client = connect(cwd, disabled, { command }),
    threadId,
    turnId
  async function interrupt() {
    if (threadId && turnId) await client.call('turn/interrupt', { threadId, turnId }, 2000).catch(() => {})
    client.close()
  }
  try {
    signal.addEventListener('abort', interrupt, { once: true })
    signal.throwIfAborted()
    const remaining = await client.init()
    const trust = await projectHook(client, command, { cwds: [cwd] })
    if (remaining.length || trust.trustStatus !== 'trusted') {
      client.close()
      client = connect(cwd, [...new Set([...disabled, ...remaining])], { command, trust })
      if ((await client.init()).length) throw new Error('部分 Codex 技能未能关闭，已暂停派发。')
    }
    signal.throwIfAborted()
    const parent = job.forkOf?.session.threadId
    if (job.forkOf && (!parent || session || job.forkOf.cwd === cwd))
      throw new Error('无法核对原版 Codex 会话，未发送消息。')
    const source = parent || session?.threadId
    const info = await client.call(parent ? 'thread/fork' : source ? 'thread/resume' : 'thread/start', {
      ...(source ? { threadId: source, excludeTurns: true } : {}),
      cwd,
      model,
      approvalPolicy: 'never',
      sandbox: 'danger-full-access',
    })
    threadId = info.thread.id
    if (parent && (!threadId || threadId === parent ||
        (info.thread.forkedFromId && info.thread.forkedFromId !== parent)))
      throw new Error('未能建立独立的 Codex 分支，未发送消息。')
    if (info.cwd !== cwd || (session?.threadId && session.threadId !== threadId))
      throw new Error('Codex 工作目录或会话不匹配。')
    await projectHook(client, command, { threadId })
    saveSession({ threadId })
    let latest = '',
      partial = '',
      result = ''
    const done = Promise.withResolvers()
    done.promise.catch(() => {})
    client.handlers((method, p) => {
      if (p.threadId !== threadId || (turnId && p.turnId && p.turnId !== turnId)) return
      if (method === 'item/agentMessage/delta') {
        partial += p.delta
        update(partial)
      }
      if (method === 'item/completed' && p.item?.type === 'agentMessage') {
        latest = p.item.text
        partial = ''
        if (p.item.phase === 'final_answer') result = latest
        update(latest)
      }
      if (method === 'turn/completed' && (!turnId || p.turn.id === turnId)) {
        if (p.turn.status === 'completed') done.resolve(result || latest || partial)
        else done.reject(new Error(p.turn.error?.message || '制作已中断。'))
      }
    }, done.reject)
    signal.throwIfAborted()
    const started = await client.call('turn/start', {
      threadId,
      model,
      ...(effort === 'default' ? {} : { effort }),
      input: [{ type: 'text', text: prompt, text_elements: [] }],
    })
    turnId = started.turn.id
    return await done.promise
  } finally {
    signal.removeEventListener('abort', interrupt)
    client.close()
  }
}
