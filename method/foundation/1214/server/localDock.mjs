// 本机模拟的平台：云存档、付费余额和收银台。只在作品有 public/commerce.json 时由 dev.mjs 启用，不进成品。
// 跑的是作品真实的 backend/src/handler.ts、src/dock 客户端和房间，这里只替代宿主。数据在内存里，重启清空。
// 导出的同名函数替代平台注入的 _shared/project_runtime.ts，行为按其约定。未模拟的接口直接报错。
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

export class HttpError extends Error {
  constructor(status, code, message = code) { super(message); this.status = status; this.code = code }
}
export function fail(code, message = code, status = 422) { throw new HttpError(status, code, message) }
export const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } })
export function textId(value, max = 256) {
  // eslint-disable-next-line no-control-regex
  if (typeof value !== 'string' || !value.length || value.length > max || /[\x00-\x1f\x7f]/.test(value)) fail('INVALID_INPUT')
  return value
}
export function integer(value, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail('INVALID_INPUT')
  return value
}
export function checkedJson(value) {
  const seen = JSON.stringify(value, (_key, entry) => {
    if (entry === undefined || typeof entry === 'function' || (typeof entry === 'number' && !Number.isFinite(entry))) fail('INVALID_INPUT', 'Expected finite JSON values')
    return entry
  })
  if (seen === undefined) fail('INVALID_INPUT', 'Expected finite JSON values')
  if (Buffer.byteLength(seen) > 65536) fail('CAPACITY_EXCEEDED', 'Record or receipt exceeds 64 KiB', 413)
  return JSON.parse(seen)
}
export const jsonCodec = { parse: checkedJson, encode: checkedJson }
export const jsonObjectCodec = {
  parse(value) {
    const checked = checkedJson(value)
    if (!checked || typeof checked !== 'object' || Array.isArray(checked)) fail('INVALID_INPUT')
    return checked
  },
  encode: checkedJson,
}
export const shapeCodec = parse => ({
  parse: value => parse(jsonObjectCodec.parse(value)),
  encode: value => checkedJson(parse(jsonObjectCodec.parse(value))),
})
export function playerUid(scope) {
  if (scope.principal.kind !== 'player') fail('FORBIDDEN', 'A player is required', 403)
  return scope.principal.uid
}
export const isServerCall = scope => scope.caller === 'server'
export function requireServerCall(scope) {
  if (!isServerCall(scope)) fail('FORBIDDEN', 'Only the game server can call this route', 403)
}
export async function requireSdk(context) {
  if (!context.sdk) fail('DEPENDENCY_UNAVAILABLE', 'CarmackDock data binding is not configured by the host', 503)
  return await context.sdk()
}

const projectId = 'local-game'
const token = uid => 'local.' + uid
const missing = name => new Proxy({}, { get(_target, key) {
  if (typeof key === 'symbol' || key === 'then') return undefined
  return () => fail('NOT_SIMULATED', `sdk.${name}.${key} 没有本机模拟，请在平台预览里验证`, 501)
} })

const defaultIndexes = [{
  name: 'base_score_v1',
  sourceTable: 'user_objects',
  collection: 'base_saves',
  memberKind: 'player',
  public: true,
  fields: [{ path: ['score'], direction: 'desc' }],
}]

function readPath(value, path) {
  let cur = value
  for (const key of path ?? []) {
    if (!cur || typeof cur !== 'object') return undefined
    cur = cur[key]
  }
  return cur
}

/** 一个作品的记录、操作回执和付费余额。 */
export function createStore(clock = Date.now, indexDefs = defaultIndexes) {
  const rows = new Map(), operations = new Map(), balances = new Map(), assets = new Map()
  const place = key => [key.table ?? 'objects', key.collection, key.id].join('|')
  const copy = value => value && structuredClone(value)

  function session({ uid, server = false, readOnly = false }) {
    const actor = uid ? 'user:' + uid : 'workload:colyseus'
    const scope = Object.freeze({ projectId, ...(server ? { caller: 'server' } : {}),
      principal: uid ? { kind: 'player', uid } : { kind: 'workload', name: 'colyseus' } })
    const operation = key => operations.get(JSON.stringify([actor, key.action, key.id]))
    const state = {
      now: async () => clock(),
      collection(name, definition) {
        const table = definition.table ?? 'objects'
        const key = id => ({ ...(table === 'objects' ? {} : { table }), collection: name, id: textId(id).toLowerCase() })
        const decode = row => ({ ...copy(row), value: definition.codec.parse(row.value) })
        const encode = value => checkedJson(definition.codec.encode(definition.codec.parse(definition.codec.encode(value))))
        return {
          name, table, key, schemaVersion: definition.schemaVersion,
          async get(id) { const row = rows.get(place(key(id))); return row ? decode(row) : null },
          async list(query, page, columns = {}) {
            const filter = definition.filter(definition.query.parse(query))
            const items = [...rows.values()].filter(row => row.ref.key.collection === name && (row.ref.key.table ?? 'objects') === table &&
              Object.entries(columns).every(([column, value]) => row.columns?.[column] === value) &&
              Object.entries(filter).every(([field, value]) => isDeepStrictEqual(row.value[field], value)))
            return { items: items.slice(0, page.limit).map(decode) }
          },
          create: (id, value, columns) => ({ kind: 'create', key: key(id), value: encode(value), ...(columns ? { columns } : {}) }),
          replace: (before, value) => ({ kind: 'replace', before: before.ref, value: encode(value), columns: before.columns }),
        }
      },
    }
    const atomic = {
      async getOperation(key, codec = jsonCodec) {
        const found = operation(key)
        return found ? { ...copy(found.receipt), result: codec.parse(found.receipt.result) } : null
      },
      async run(input, codecOrPlan, maybePlan) {
        const plan = typeof codecOrPlan === 'function' ? codecOrPlan : maybePlan
        const codec = typeof codecOrPlan === 'function' ? jsonCodec : codecOrPlan
        textId(input.key.id, 128); textId(input.key.action, 64)
        const digest = JSON.stringify([input.key, checkedJson(input.payload)])
        for (let attempt = 0; attempt < 3; attempt++) {
          const previous = operation(input.key)
          if (previous) {
            if (previous.digest !== digest) fail('OPERATION_CONFLICT', 'Operation key already used for another intent', 409)
            return { ...copy(previous.receipt), result: codec.parse(previous.receipt.result) }
          }
          if (readOnly) fail('READ_ONLY', 'Game server loads cannot write; use a save command', 403)
          const reads = new Map()
          const changes = await plan({ nowMs: clock(), async get(collection, id) {
            const row = await collection.get(id)
            reads.set(place(collection.key(id)), row?.ref.version ?? null)
            return row
          } })
          for (const write of changes.writes) reads.set(place(write.key ?? write.before.key), write.kind === 'create' ? null : write.before.version)
          // 提交时核对读过的版本，和平台一样冲突后重算。
          if ([...reads].some(([at, version]) => (rows.get(at)?.ref.version ?? null) !== version)) continue
          const changed = changes.writes.map(write => {
            const key = write.key ?? write.before.key, ref = { key, version: (write.before?.version ?? 0) + 1 }
            rows.set(place(key), { ref, value: write.value, ...(write.columns ? { columns: write.columns } : {}) })
            return ref
          })
          const receipt = { operation: input.key, committedAtMs: clock(), changed, result: checkedJson(codec.encode(codec.parse(codec.encode(changes.result)))) }
          operations.set(JSON.stringify([actor, input.key.action, input.key.id]), { digest, receipt: copy(receipt) })
          return { ...receipt, result: codec.parse(receipt.result) }
        }
        return fail('VERSION_CONFLICT', 'Concurrent update; retry the same operation', 409)
      },
    }
    const indexes = {
      async top(name, options = {}) {
        const def = indexDefs.find(entry => entry?.name === name)
        if (!def || def.public === false) fail('NOT_FOUND', 'Index not found: ' + String(name), 404)
        const limit = integer(options?.limit ?? 20, 1, 100)
        const table = def.sourceTable ?? 'user_objects'
        const excluded = Array.isArray(options?.excludePlayers) ? new Set(options.excludePlayers) : null
        const matched = []
        for (const row of rows.values()) {
          if ((row.ref.key.table ?? 'objects') !== table || row.ref.key.collection !== def.collection) continue
          const userId = row.columns?.user_id
          if (def.memberKind === 'player' && (!userId || excluded?.has(userId))) continue
          if (def.groupBy && !isDeepStrictEqual(readPath(row.value, def.groupBy), options?.group)) continue
          const nums = []
          let valid = true
          for (const field of def.fields ?? []) {
            const v = readPath(row.value, field.path)
            if (typeof v !== 'number' || !Number.isFinite(v)) { valid = false; break }
            nums.push(v)
          }
          if (valid) matched.push({ row, userId, nums })
        }
        matched.sort((a, b) => {
          for (let i = 0; i < (def.fields?.length ?? 0); i++) {
            if (a.nums[i] !== b.nums[i]) return def.fields[i].direction === 'asc' ? a.nums[i] - b.nums[i] : b.nums[i] - a.nums[i]
          }
          return a.row.ref.key.id < b.row.ref.key.id ? -1 : a.row.ref.key.id > b.row.ref.key.id ? 1 : 0
        })
        return {
          definition: def.name,
          items: matched.slice(0, limit).map(({ row, userId, nums }) => ({
            memberId: def.memberKind === 'player' ? userId : row.ref.key.id,
            sourceId: row.ref.key.id,
            ...(userId ? { userId } : {}),
            values: nums.map(n => String(n)),
          })),
          member: null,
          nextCursor: null,
        }
      },
    }
    return { scope, state, atomic, indexes, gameplay: server ? denied : gameplay(uid), participants: missing('participants'),
      invitations: missing('invitations'), assets: missing('assets'), leaderboard: missing('leaderboard'), notifications: missing('notifications') }
  }

  const balance = (uid, asset) => balances.get(uid + '|' + asset) ?? { count: 0, version: 0 }
  function move(uid, asset, delta) {
    const now = balance(uid, asset)
    if (now.count + delta < 0) fail('INSUFFICIENT_BALANCE', 'Not enough balance', 422)
    balances.set(uid + '|' + asset, { count: now.count + delta, version: now.version + 1 })
  }
  // 房间身份不能碰付费余额。平台上旧宿主同样返回 503。
  const closed = async () => fail('DEPENDENCY_UNAVAILABLE', 'CarmackDock game-asset host is not configured', 503)
  const denied = { getBalances: closed, prepare: closed, apply: closed, getReceipt: closed, rejectOffer: closed }
  function gameplay(uid) {
    const at = id => uid + '|' + id
    const reply = (id, found) => ({ protocol_version: 1, env: 'dev', project_id: projectId, user_id: uid, operation_id: id, ...copy(found) })
    const known = id => assets.get(at(id)) ?? { status: 'not_found', changes: [] }
    const checked = id => /^[A-Za-z0-9_.-]{1,128}$/.test(id) ? id : fail('INVALID_INPUT', 'Invalid asset operation ID')
    return {
      async getBalances(ids) {
        return { protocol_version: 1, balances: ids.map(asset_id => {
          const { count, version } = balance(uid, asset_id)
          return { asset_id, type: 'balance', balance: count, version: String(version) }
        }) }
      },
      async getReceipt(id) { return reply(id, known(checked(id))) },
      async prepare(id, command) {
        const found = known(checked(id))
        if (found.status !== 'not_found') {
          if (!isDeepStrictEqual(found.command, command)) fail('OPERATION_CONFLICT', 'Operation already belongs to another command', 409)
          return reply(id, found)
        }
        if (!['spend_balance', 'reward_balance', 'buy_item'].includes(command.command_key)) fail('INVALID_INPUT')
        assets.set(at(id), { status: 'prepared', command: copy(command), command_key: command.command_key, changes: [] })
        return reply(id, known(id))
      },
      async apply(id) {
        const found = known(checked(id))
        if (found.status === 'applied') return reply(id, found)
        if (found.status !== 'prepared') fail('NOT_FOUND', 'Prepare the operation first', 404)
        const { command } = found
        if (command.command_key === 'buy_item') {
          move(uid, command.cost.asset_id, -command.cost.amount)
          move(uid, command.item.asset_id, command.item.amount)
        } else move(uid, command.asset_id, command.command_key === 'spend_balance' ? -command.amount : command.amount)
        assets.set(at(id), { ...found, status: 'applied', committed_at: new Date(clock()).toISOString() })
        return reply(id, known(id))
      },
      async rejectOffer(id, offer) {
        if (known(checked(id)).status === 'not_found')
          assets.set(at(id), { status: 'rejected', code: 'PRICE_CHANGED', command: { command_key: 'reject_offer', command_version: 1, ...offer }, changes: [] })
        return reply(id, known(id))
      },
    }
  }
  return { session, balance, credit: (uid, asset, amount) => move(uid, asset, amount), rows }
}

/** 用作品自己的 handler 应答一次请求。 */
export function createHost(handler, store = createStore()) {
  return async function call(path, { method = 'GET', body, uid, server = false } = {}) {
    const url = new URL(path, 'http://local.invalid')
    const request = new Request(url, { method, ...(method === 'POST' ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}) })
    try {
      return await handler(request, { projectId, path: url.pathname, sdk: async () => store.session({ uid, server, readOnly: server && method === 'GET' }) })
    } catch (error) {
      if (!(error instanceof HttpError)) console.error('[local dock]', error)
      const { status = 500, code = 'INTERNAL_ERROR' } = error instanceof HttpError ? error : {}
      return json({ error: { code, message: status === 500 ? 'Internal server error' : error.message } }, status)
    }
  }
}

// 替代宿主注入页面的全局对象：登录身份和收银台。金额与商品以 commerce.json 为准，不产生真实扣款。
function host(bridge) {
  const query = new URLSearchParams(location.search), key = 'loopit.local.uid'
  let uid = query.get('local_uid')
  try {
    uid ??= localStorage.getItem(key)
    if (!/^[1-9][0-9]{0,18}$/.test(uid ?? '')) uid = String(1000000000 + crypto.getRandomValues(new Uint32Array(1))[0])
    localStorage.setItem(key, uid)
    localStorage.setItem('colyseus-auth-token', 'local.' + uid)
  } catch { uid ??= '1' }
  // 照安卓 App 的顺序来：收银台打开时网页变成不可见，结果先返回，面板收起后网页才恢复。
  function background(hidden) {
    if (hidden) {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
    } else {
      delete document.hidden
      delete document.visibilityState
    }
    document.dispatchEvent(new Event('visibilitychange'))
  }
  function requestDockPurchase({ productId, productVersion }) {
    background(true)
    return new Promise((resolve, reject) => {
      const panel = document.createElement('div')
      panel.dataset.localCheckout = productId
      panel.style.cssText = 'position:fixed;inset:auto 0 0;z-index:2147483647;padding:16px;background:#16181d;color:#fff;font:15px/1.5 system-ui;display:grid;gap:8px'
      const text = document.createElement('div')
      text.textContent = 'Local test checkout · ' + productId + ' · nothing is charged'
      panel.append(text)
      const row = document.createElement('div')
      row.style.cssText = 'display:flex;gap:8px'
      panel.append(row)
      for (const [name, act] of [['Confirm', 'confirm'], ['Cancel', 'closed'], ['Decline', 'rejected'], ['Error', 'error']]) {
        const button = document.createElement('button')
        button.textContent = name
        button.dataset.localPay = act
        button.style.cssText = 'flex:1;padding:12px;border:0;border-radius:8px;font:inherit;color:#111;background:' + (act === 'confirm' ? '#7ee787' : '#d0d7de')
        button.onclick = async () => {
          panel.remove()
          if (act === 'error') return reject(Object.assign(new Error('Local test error'), { code: 'LOCAL_TEST_ERROR' }))
          if (act !== 'confirm') return resolve({ status: act })
          try {
            const reply = await fetch(bridge + '/purchase', { method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ uid, productId, productVersion }) })
            const result = await reply.json()
            reply.ok ? resolve(result) : reject(Object.assign(new Error(result.error.message), { code: result.error.code }))
          } catch (error) { reject(error) }
        }
        row.append(button)
      }
      document.body.append(panel)
    }).finally(() => setTimeout(background, 300, false))
  }
  window.__LoopitRuntime__ = { exports: {
    leapBridgeAuth: { getAuthInfo: async () => ({ data: { userId: uid, token: 'local.' + uid } }) }, requestDockPurchase,
  } }
}

export async function createLocalDock(root) {
  if (typeof registerHooks !== 'function') throw new Error('本机模拟内购需要 Node.js 22.16 或更高版本')
  registerHooks({ resolve: (specifier, context, next) => specifier.endsWith('/_shared/project_runtime.ts')
    ? { url: import.meta.url, format: 'module', shortCircuit: true } : next(specifier, context) })
  const { default: handler } = await import(pathToFileURL(join(root, 'backend/src/handler.ts')).href)
  let indexDefs = defaultIndexes
  try {
    const parsed = JSON.parse(readFileSync(join(root, 'backend/dock.indexes.json'), 'utf8'))
    if (Array.isArray(parsed?.indexes)) indexDefs = parsed.indexes
  } catch { /* 缺少自定义索引文件时沿用默认 base_score_v1 */ }
  const store = createStore(Date.now, indexDefs), call = createHost(handler, store), base = '/__local_dock'
  const catalog = () => readFileSync(join(root, 'public/commerce.json'))
  const answer = async (path, options) => {
    const reply = await call(path, options), value = await reply.json()
    if (!reply.ok) throw new Error(value.error.code + ': ' + value.error.message)
    return value
  }
  const read = async request => {
    let text = ''
    for await (const chunk of request) text += chunk
    return text ? JSON.parse(text) : {}
  }
  async function route(request) {
    const url = new URL(request.url, 'http://' + request.headers.host)
    if (url.pathname === '/dock-binding.json') return json({ schemaVersion: 1, projectId,
      commerce: { schema_version: 2, manifest_hash: createHash('sha256').update(catalog()).digest('hex') },
      formal: { functionUrl: url.origin + base } })
    if (url.pathname === base + '/purchase' && request.method === 'POST') {
      const { uid, productId, productVersion } = await read(request)
      const product = JSON.parse(catalog()).products.find(entry => entry.product_id === productId && entry.enabled)
      if (!product || String(product.product_version) !== String(productVersion))
        return json({ error: { code: 'PRODUCT_CHANGED', message: 'Reopen the shop to see the current product' } }, 409)
      store.credit(uid, product.reward.params.asset_id, product.reward.params.amount)
      return json({ status: 'delivered', requestId: randomUUID() })
    }
    if (!url.pathname.startsWith(base + '/api/')) return
    const uid = /^Bearer local\.([1-9][0-9]*)$/.exec(request.headers.authorization ?? '')?.[1]
    if (!uid) return json({ error: { code: 'UNAUTHORIZED', message: 'Sign in first' } }, 401)
    return call(url.pathname.slice(base.length) + url.search,
      { method: request.method, uid, ...(request.method === 'POST' ? { body: await read(request) } : {}) })
  }
  return {
    /** 与线上 Runner 注入的接口相同：房间带服务端身份调用同一份 handler。 */
    services: { projectData: {
      load: ({ path, uid, query }) => answer(path + (query ? '?' + new URLSearchParams(query) : ''), { uid, server: true }),
      save: ({ path, uid, input, operationId }) => answer(path, { method: 'POST', uid, server: true, body: { operationId, input } }),
    } },
    /** 线上由网关核实登录。本机按页面带来的模拟身份入座，没有身份的客户端仍是游客。 */
    rooms: server => ({ define(name, Room) {
      Room.onAuth = async credential => {
        const uid = /^local\.([1-9][0-9]*)$/.exec(credential ?? '')?.[1]
        return uid ? { kind: 'user', uid } : { kind: 'guest' }
      }
      return server.define(name, Room)
    } }),
    plugin: {
      name: 'local-dock',
      configureServer(web) {
        web.middlewares.use((request, response, next) => {
          route(request).then(async reply => {
            if (!reply) return next()
            response.writeHead(reply.status, Object.fromEntries(reply.headers))
            response.end(await reply.text())
          }).catch(next)
        })
      },
      transformIndexHtml: () => [{ tag: 'script', injectTo: 'head-prepend', children: `(${host})(${JSON.stringify(base)})` }],
    },
  }
}
