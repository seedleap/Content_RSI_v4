// One foreground action at a time. Practice is sticky until its presentation finishes.
// This object never holds an input, a balance or a copy of a player save.
export type Attempt = 'idle' | 'live' | 'practice' | 'sent' | 'settled'
export type Link = 'joining' | 'reconnecting' | 'matching' | 'offline' | 'invite' | undefined
export const retryDelay = (failures: number) => Math.min(15000, 1200 * 2 ** Math.min(4, failures))
export type Message = { text: string; ms: number; key: string }

export function createPlay() {
  let online = false, attempt: Attempt = 'idle', pending = false
  let current: Message | undefined, hint: Message | undefined
  const queue: Message[] = []
  const listeners = new Set<() => void>()
  let version = 0
  function change() {
    version++
    for (const listener of listeners) listener()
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
    get message() { return current },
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
    begin(eligible = true) {
      if (attempt !== 'idle') return
      attempt = online && eligible && !pending ? 'live' : 'practice'
      change()
    },
    submit() {
      if (!online || attempt !== 'live' || pending) return false
      attempt = 'sent'
      change()
      return true
    },
    reject() {
      pending = false
      if (attempt === 'sent') attempt = online ? 'live' : 'practice'
      change()
    },
    // Only called on a server receipt or an authoritative rejection.
    confirm() {
      pending = false
      if (attempt === 'sent') attempt = 'settled'
      change()
    },
    finish() {
      if (attempt === 'sent') pending = true
      attempt = 'idle'
      change()
    },
    notify(text: string, ms = 2100, key = text) {
      if (!text || current?.key === key || queue.some(m => m.key === key)) return
      const message = { text, ms, key }
      if (!current) current = message
      else if (queue.length < 6) queue.push(message)
      change()
    },
    dismiss(message: Message) {
      if (message === hint) { hint = undefined; change(); return }
      if (message !== current) return
      current = queue.shift()
      change()
    },
  }
}
