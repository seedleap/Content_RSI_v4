import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { createDockClient, DockClientError, objectValue, type Command, type Query } from './dock'
import { createDockSession, dockRecovery, startDockGame } from './dock/bootstrap'
import { readPurchases, type Purchases } from '../server/shared/purchases'
import type { Session } from './useSession'

// 商店的唯一入口。商品和价格读随包的 commerce.json，付款由 App 收银台确认，到账以平台记录为准，
// 权益由房间写进玩法。页面不加币、不发货，也不自己判断付款是否成功。
type Stored = Purchases & { consume: readonly string[]; stale?: boolean; more?: boolean }
export type CatalogProduct = Readonly<{
  product_id: string; product_version: number; title: string; description?: string; icon_uri?: string
  price_platform_coins: number; enabled: boolean; reward: { params: { asset_id: string; amount: number } }
}>
/** available 可买，pending 上一笔还没有结论，owned 已付款正在生效，active 权益已在本局生效。消耗类商品没有后两种。 */
export type ProductState = 'available' | 'pending' | 'owned' | 'active'
export type Outcome = 'delivered' | 'owned' | 'cancelled' | 'failed' | 'refunded' | 'pending' | 'support' | 'unavailable' | 'unknown' | 'busy'
export type ShopStatus = 'idle' | 'loading' | 'ready' | 'buying' | 'error'

/** 按这一种游戏资源的缺口选档。只选商品，不发起购买；实际售价和可售状态由平台确认。 */
export function selectTopUp(gap: number, packs: readonly { id: string; amount: number }[]) {
  if (!Number.isFinite(gap) || gap <= 0) return
  const sorted = packs.filter(p => p.id && Number.isFinite(p.amount) && p.amount > 0)
    .sort((a, b) => a.amount - b.amount)
  return sorted.find(p => p.amount >= gap) ?? sorted[sorted.length - 1]
}

const messages: Record<Outcome, string[]> = {
  delivered: ['购买成功', 'Purchase complete', 'Compra concluída', 'Compra completada', 'Pembelian berhasil'],
  owned: ['已拥有', 'Already owned', 'Você já tem', 'Ya lo tienes', 'Sudah dimiliki'],
  cancelled: ['已取消，没有扣费', 'Cancelled. Nothing was charged', 'Cancelado. Nada foi cobrado', 'Cancelado. No se cobró nada', 'Dibatalkan. Tidak ada biaya'],
  failed: ['购买未成功，请稍后再试', 'Purchase failed. Try again later', 'A compra falhou. Tente mais tarde', 'La compra falló. Inténtalo más tarde', 'Pembelian gagal. Coba lagi nanti'],
  refunded: ['这笔购买已退款', 'This purchase was refunded', 'Esta compra foi reembolsada', 'Esta compra fue reembolsada', 'Pembelian ini telah direfund'],
  pending: ['处理中，到账后自动生效', 'Processing. It will arrive on its own', 'Processando. Chegará sozinho', 'Procesando. Llegará solo', 'Diproses. Akan masuk otomatis'],
  support: ['这笔购买需要客服处理，请勿重复购买', 'Contact support. Please do not buy again', 'Fale com o suporte. Não compre de novo', 'Contacta con soporte. No compres otra vez', 'Hubungi dukungan. Jangan beli lagi'],
  unavailable: ['当前无法购买，请在最新版 Loopit App 中打开', 'Open in the latest Loopit app to buy', 'Abra no app Loopit atualizado para comprar', 'Abre la última app de Loopit para comprar', 'Buka di aplikasi Loopit terbaru untuk membeli'],
  unknown: ['结果待确认，请刷新后再看', 'Not confirmed yet. Refresh to check', 'Ainda não confirmado. Atualize', 'Sin confirmar. Actualiza para ver', 'Belum terkonfirmasi. Muat ulang'],
  busy: ['请稍候', 'One moment', 'Um momento', 'Un momento', 'Tunggu sebentar'],
}
/** 购买结果的五语提示。没有扣费的说法只用在确定没有提交的结果上。 */
export function outcomeText(outcome: Outcome, language = document.documentElement.lang || navigator.language) {
  const index = ['zh', 'en', 'pt', 'es', 'id'].indexOf(language.slice(0, 2).toLowerCase())
  return messages[outcome][index < 0 ? 1 : index]
}

function parseStored(value: unknown): Stored {
  const { consume, stale, more } = objectValue(value)
  if (!Array.isArray(consume)) throw new Error('Malformed purchase record')
  return { ...readPurchases(value), consume: consume.map(String), stale: stale === true, more: more === true }
}
const stateRoute: Query<Stored> = { path: '/api/commerce/state', parse: parseStored }
const refreshRoute: Command<Record<string, never>, Stored> = { path: '/api/commerce/refresh', parse: parseStored }

type Platform = {
  /** 平台会话。没有 App 身份、绑定或网络时 ready 失败。 */
  connect(on: { stored(value: Stored): void; ready(): void; broken(error?: unknown): void }): {
    ready: Promise<void>; retry(): Promise<void>; destroy(): void
    session(): Pick<ReturnType<typeof createDockSession<Stored>>, 'refresh' | 'command' | 'purchaseProduct'> | undefined
  }
  catalog(): Promise<CatalogProduct[]>
}

const platform: Platform = {
  async catalog() {
    const response = await fetch(new URL('commerce.json', document.baseURI), { cache: 'no-store' })
    if (!response.ok) throw new Error('The catalog could not be loaded')
    return (await response.json()).products
  },
  connect(on) {
    let current: ReturnType<typeof createDockSession<Stored>> | undefined
    const app = startDockGame({
      language: document.documentElement.lang,
      mount(connection) {
        const client = createDockClient({ ...connection, storage: localStorage })
        const session = createDockSession<Stored>({
          client,
          // 每条写路由都要能恢复，否则平台会话会拒绝发送。
          resolve: saved => saved.path === refreshRoute.path ? dockRecovery(refreshRoute, receipt => on.stored(receipt.result)) : undefined,
          load: () => client.query(stateRoute),
          apply: on.stored,
          pause() {},
          status(state, error) { if (state === 'ready') on.ready(); else if (state !== 'loading') on.broken(error) },
        })
        return {
          ready: session.ready.then(() => { current = session }),
          prepareChange: reason => session.prepareChange(reason),
          destroy() { session.destroy(); if (current === session) current = undefined },
        }
      },
    })
    return { ready: app.ready, retry: app.retry, destroy: app.destroy, session: () => current }
  },
}

// 付款面板打开之前就被拒绝的错误，确定没有提交。其余错误的结果未知。
const closed = new Set(['COMMERCE_UNAVAILABLE', 'COMMERCE_BINDING_REQUIRED', 'NOT_AVAILABLE', 'NOT_SUPPORTED', 'UNKNOWN_MODULE',
  'UNKNOWN_ACTION', 'VERSION_MISMATCH', 'NO_BRIDGE_VERSION', 'PERMISSION_DENIED', 'AUTH_REQUIRED'])
const codeOf = (error: unknown) => String((error as { code?: unknown })?.code ?? '')

/** 与 React 无关的商店状态机。平台会话一次只接受一个请求，这里排队执行。 */
export function createShop(host: Platform = platform) {
  /** 还没有结论的购买，按商品记下当时的份数。到账前同一商品不再下单，避免重复付款。 */
  type Waiting = Readonly<Record<string, { outcome: 'pending' | 'support' | 'unknown'; units: number }>>
  type State = { status: ShopStatus; products: CatalogProduct[]; stored?: Stored; waiting: Waiting }
  let state: State = { status: 'idle', products: [], waiting: {} }
  let link: ReturnType<Platform['connect']> | undefined
  let writable = false, disposed = false, buying = false
  let queue: Promise<unknown> = Promise.resolve()
  const listeners = new Set<() => void>()
  function set(next: Partial<State>) {
    if (disposed) return
    state = { ...state, ...next }
    for (const listener of listeners) listener()
  }
  function exclusive<T>(work: () => Promise<T>): Promise<T> {
    const task = queue.then(work, work)
    queue = task.catch(() => {})
    return task
  }
  const lasting = (product: CatalogProduct) => !state.stored?.consume.includes(product.reward.params.asset_id)
  function units(id: string) {
    const product = state.products.find(p => p.product_id === id)
    const held = product && (lasting(product) ? state.stored?.owned : state.stored?.granted)
    return held?.[product.reward.params.asset_id] ?? 0
  }
  const keep = (test: (id: string) => boolean) => Object.fromEntries(Object.entries(state.waiting).filter(([id]) => test(id)))
  function connect() {
    return link ??= host.connect({
      stored(value) {
        set({ stored: value })
        set({ waiting: keep(id => units(id) <= state.waiting[id].units) })
      },
      ready() { writable = true },
      broken() { writable = false },
    })
  }
  async function ensure() {
    if (disposed) return
    const app = connect()
    try { await app.ready } catch { await app.retry() }
    return app.session()
  }
  // 核销到账的份数并存下最新权益。没有变化时不写。
  async function settle() {
    const session = link?.session()
    for (let i = 0; session && i < 10 && (state.stored?.stale || state.stored?.more); i++)
      await session.command(refreshRoute, {}, { refresh: false })
  }
  /** 重新读取平台记录，不会重复付款。manual 为假表示后台自动刷新，不解除结果不明的购买。 */
  function refresh(manual = true) {
    return exclusive(async () => {
      if (!buying) set({ status: 'loading' })
      try {
        const connected = link !== undefined
        const session = await ensure()
        if (connected) await session?.refresh()
        await settle()
        // 玩家亲自刷新后仍没到账，结果不明的购买可以再试。处理中和待客服的仍等平台结论。
        set({ status: 'ready', waiting: keep(id => !manual || state.waiting[id].outcome !== 'unknown') })
        return true
      } catch {
        set({ status: 'error' })
        return false
      }
    })
  }
  let loading: Promise<unknown> | undefined
  const load = () => loading ??= host.catalog().then(products => { set({ products: products.filter(p => p.enabled) }) })
    .catch(() => { set({ status: 'error' }) }).finally(() => { loading = undefined })
  /** 打开商店：读商品目录并同步权益。重复调用会刷新。 */
  async function open() {
    await Promise.all([load(), refresh()])
  }
  async function buy(id: string): Promise<Outcome> {
    if (buying) return 'busy'
    buying = true
    set({ status: 'buying' })
    try {
      // 余额不够时会从商店外直接购买，这时商品表可能还没读过。
      if (!state.products.length) await load()
      const product = state.products.find(p => p.product_id === id)
      if (!product) return 'unavailable'
      return await exclusive(async (): Promise<Outcome> => {
        let session: Awaited<ReturnType<typeof ensure>>
        try {
          session = await ensure()
          if (session && !writable && !state.waiting[id]) await session.refresh()
        } catch { return state.waiting[id]?.outcome ?? 'unavailable' }
        if (!session) return 'unavailable'
        if (lasting(product) && units(id)) return 'owned'
        if (state.waiting[id]) {
          // 再看一眼是否已到账，不另下一单。
          await session.refresh().then(settle).catch(() => {})
          return state.waiting[id]?.outcome ?? 'delivered'
        }
        const held = units(id)
        const wait = (outcome: 'pending' | 'support' | 'unknown') => {
          set({ waiting: { ...state.waiting, [id]: { outcome, units: held } } })
          return outcome
        }
        try {
          const { status } = await session.purchaseProduct({ request_id: crypto.randomUUID(), product_id: id, product_version: product.product_version })
          if (status === 'delivered' || status === 'refunded') {
            // 款已付、货已到。核销失败不改变这个结果，下次打开或刷新会接着做。
            await settle().catch(() => {})
            return status
          }
          return status === 'closed' || status === 'cancelled' ? 'cancelled' : status === 'needs_repair' ? wait('support')
            : status === 'pending' ? wait('pending') : 'failed'
        } catch (error) {
          const code = codeOf(error)
          // 重读平台记录，让会话恢复可用。读不到就等玩家刷新。
          await session.refresh().then(settle).catch(() => {})
          if (error instanceof DockClientError && code === 'PURCHASE_NOT_SUBMITTED') return 'failed'
          if (closed.has(code)) return 'unavailable'
          return units(id) > held ? 'delivered' : wait('unknown')
        }
      })
    } finally {
      buying = false
      set({ status: writable || state.waiting[id] ? 'ready' : 'error' })
    }
  }
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    snapshot: () => state,
    open, refresh, buy,
    destroy() {
      disposed = true
      listeners.clear()
      link?.destroy()
      link = undefined
    },
  }
}

/**
 * 在 Game 里调用一次。applied 传 view 里的 purchasesOf 结果，即房间已生效的权益。
 * 打开商店界面时调用 open()，购买按钮调用 buy(商品编号)，按返回值用 outcomeText 提示。
 */
export function useCommerce(game: Session, applied: Purchases | undefined) {
  const [shop] = useState(() => createShop())
  const state = useSyncExternalStore(shop.subscribe, shop.snapshot)
  useEffect(() => shop.destroy, [shop])
  // 断线时房间视图为空，保留最近一次已生效的权益，商店不会闪回未拥有。
  const [effective, setEffective] = useState(applied)
  useEffect(() => { if (applied) setEffective(applied) }, [applied])

  // 房间报出权益说明平台已核实这位玩家。避开开局，补上次离开前没核销完的购买。
  // 游客和外部浏览器没有这一步，点开商店时才连接平台。
  const known = applied !== undefined && game.canAct
  useEffect(() => {
    if (!known) return
    const timer = window.setTimeout(() => { if (shop.snapshot().status === 'idle') void shop.refresh(false) }, 1500)
    return () => window.clearTimeout(timer)
  }, [known, shop])
  // 收银台或后台回来后再看一次处理中的购买。
  const { paused } = game
  useEffect(() => { if (!paused && Object.keys(shop.snapshot().waiting).length) void shop.refresh(false) }, [paused, shop])

  // 平台记录比房间新时提醒房间重读，直到房间生效。只提醒，不传数量。
  const stored = state.stored
  const turn = game.room.turn, me = game.room.me?.sessionId
  const behind = !!stored && !!applied && applied.rev < stored.rev && game.room.phase === 'playing' && (!turn || turn === me)
  const { register } = game
  useEffect(() => {
    if (!behind) return
    let timer = 0
    const ask = (wait: number) => {
      register({ type: '__commerce' } as never)
      timer = window.setTimeout(() => ask(Math.min(30_000, wait * 2)), wait)
    }
    ask(3000)
    return () => window.clearTimeout(timer)
  }, [behind, stored?.rev, register])

  const products = useMemo(() => state.products.map(product => {
    const asset = product.reward.params.asset_id
    const consumable = stored?.consume.includes(asset) ?? false
    const status: ProductState = !consumable && effective?.owned[asset] ? 'active' : !consumable && stored?.owned[asset] ? 'owned'
      : state.waiting[product.product_id] ? 'pending' : 'available'
    return { id: product.product_id, title: product.title, description: product.description ?? '', price: product.price_platform_coins,
      // 构建把 public/assets/… 复制到成品的 assets/…，页面按成品路径读取。
      icon: product.icon_uri && new URL(product.icon_uri.replace(/^public\//, ''), document.baseURI).href,
      asset, consumable, state: status }
  }), [state.products, state.waiting, stored, effective])

  // 试玩和断线练习不付款。付款开始后切后台或断线不影响这一笔。
  const { track, canAct } = game
  const actions = useMemo(() => ({
    open() {
      track('gameplay_shop_open', 'shop')
      return shop.open()
    },
    async buy(id: string): Promise<Outcome> {
      if (!canAct) return 'busy'
      const price = shop.snapshot().products.find(p => p.product_id === id)?.price_platform_coins ?? null
      track('gameplay_purchase_start', 'shop', { product: id, price })
      const outcome = await shop.buy(id)
      track('gameplay_purchase_result', 'shop', { product: id, price, outcome })
      return outcome
    },
    refresh: () => shop.refresh(),
  }), [shop, track, canAct])
  return { status: state.status, canBuy: canAct && state.status !== 'buying', products, owned: effective?.owned ?? {}, ...actions }
}
export type Commerce = ReturnType<typeof useCommerce>
