// 仅正式局跟踪跨帧动作及待确认回执，不保存输入和存档。
export type Attempt = 'idle' | 'live' | 'practice' | 'sent' | 'settled'
export type Progress = 'loading' | 'retrying' | 'failed' | 'ready'
export type Link = 'joining' | 'unreachable' | 'reconnecting' | 'offline' | 'invite' | undefined
// 首次进房连续失败这么多次后如实说连不上，后台照常重试，连上了自动转正式局。
export const unreachableAfter = 3
export const retryDelay = (failures: number) => Math.min(15000, 1200 * 2 ** Math.min(4, failures))
export type Message = { text: string; ms: number; key: string }

export function createPlay() {
  let online = false, attempt: Attempt = 'idle', pending = false
  let hint: Message | undefined
  const queue: Message[] = []
  const listeners = new Set<() => void>()
  let version = 0
  function change() {
    version++
    for (const listener of listeners) listener()
  }
  // 晚到的回执只解除等待，不改变此时正在进行的练习。
  function resolve(next: Attempt) {
    pending = false
    if (attempt === 'sent') attempt = next
    change()
  }
  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    snapshot: () => version,
    get attempt() { return attempt },
    get practice() { return attempt === 'practice' },
    get pending() { return pending },
    get message() { return queue[0] },
    get hint() { return hint },
    explain(text: string) {
      hint = { text, key: text, ms: 1800 }
      change()
    },
    connect(ready: boolean) {
      if (online === ready) return
      online = ready
      hint = undefined
      if (!ready) {
        if (attempt === 'live') attempt = 'practice'
        if (attempt === 'sent') pending = true
      }
      change()
    },
    begin() {
      if (attempt !== 'idle') return
      attempt = online && !pending ? 'live' : 'practice'
      change()
    },
    submit() {
      if (!online || attempt !== 'live' || pending) return false
      attempt = 'sent'
      change()
      return true
    },
    reject: () => resolve(online ? 'live' : 'practice'),
    confirm: () => resolve('settled'),
    finish() {
      if (attempt === 'sent') pending = true
      attempt = 'idle'
      change()
    },
    notify(text: string, ms = 2100, key = text) {
      if (!text || queue.length >= 7 || queue.some(m => m.key === key)) return
      queue.push({ text, ms, key })
      change()
    },
    dismiss(message: Message) {
      if (message === hint) hint = undefined
      else if (message === queue[0]) queue.shift()
      else return
      change()
    },
  }
}
