// 房间写给本人的付费权益，两端共用。view.ts 会被官方房间检查单独加载，只能引用 server/shared 里的文件。
export type Counts = Readonly<Record<string, number>>
export type Purchases = Readonly<{
  rev: number
  /** 当前拥有的永久商品及份数。退款后会减少，所以每次按整份覆盖。 */
  owned: Counts
  /** 消耗类商品累计到账的份数，只增不减。用 claim 换算成本次该发的数量。 */
  granted: Counts
}>

/** 读取一份权益快照，格式不对时抛出。 */
export function readPurchases(raw: unknown): Purchases {
  const { rev, owned, granted } = (raw ?? {}) as Record<string, unknown>
  const counts = (value: unknown): value is Counts => !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.values(value).every(n => Number.isSafeInteger(n) && (n as number) >= 0)
  if (!Number.isSafeInteger(rev) || !counts(owned) || !counts(granted)) throw new Error('Malformed purchase record')
  return { rev: rev as number, owned: { ...owned }, granted: { ...granted } }
}

let last: { raw: string; value?: Purchases } = { raw: '' }
/** 在 view.ts 的 toView 里调用，取房间已对本人生效的权益，再传给 useCommerce。没有时返回 undefined。 */
export function purchasesOf(state: unknown, sessionId: string): Purchases | undefined {
  const raw = (state as { details?: { get(id: string): { purchases?: string } | undefined } } | undefined)?.details?.get(sessionId)?.purchases
  if (!raw) return
  // 每次状态更新都会调用，内容没变时返回同一个对象。
  if (last.raw !== raw) {
    try { last = { raw, value: readPurchases(JSON.parse(raw)) } } catch { last = { raw } }
  }
  return last.value
}
