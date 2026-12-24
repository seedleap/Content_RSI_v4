// Keep the host-owned RoomKit intact. Wrap the transport before decoding so a
// late response cannot restore a seat or acknowledge a write after a timeout.
import { createDockSaveAdapter as roomAdapter, createSaver as roomSaver, type DockSaveAdapterOptions,
  type DockSaveClient, type ManagedSaver, type SaverOptions } from './room/persist.js'

export const SAVE_REQUEST_MS = 8_000
const record = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)

export function createDockSaveAdapter<T>(dock: DockSaveClient, options: DockSaveAdapterOptions<T>) {
  const loadPath = options.loadPath ?? '/api/base/save/load'
  // RoomKit creates a single operation ID for each load / save. Retries must
  // reuse that ID, with the same payload, even when the first reply was lost.
  return roomAdapter<T>({
    async command(path, input, request) {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const raw = await Promise.race([
          dock.command(path, input, request),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Cloud save request timed out')), SAVE_REQUEST_MS)
          }),
        ])
        const result = record(raw) && Object.hasOwn(raw, 'result') ? raw.result : raw
        if (!record(result)) throw new Error('Missing cloud save receipt')
        // The host may return objects created in another JS realm. Only copy
        // validated fields into local objects before RoomKit checks prototypes.
        if (path === loadPath) {
          const { epoch, save } = result
          if (!Object.hasOwn(result, 'epoch') || !Number.isSafeInteger(epoch) || Number(epoch) <= 0 ||
              !Object.hasOwn(result, 'save') ||
              (save !== null && (!record(save) || !Object.hasOwn(save, 'data') || !record(save.data)))) {
            throw new Error('Missing save or invalid cloud save lease')
          }
          return { result: { epoch, save: save === null ? null : { ...save } } }
        }
        if (typeof result.stale !== 'boolean') throw new Error('Missing cloud save acknowledgement')
        return { result: { stale: result.stale } }
      } finally {
        clearTimeout(timer)
      }
    },
  }, options)
}

export const saveRetryDelay = (failures: number) => Math.min(30_000, 2_000 * 2 ** Math.min(4, failures))

// 玩家还在房间时，读档和写档失败都一直重试，不放弃也不打扰玩家。重试沿用同一份内容和操作号，
// 不会重复写入。flush() 表示玩家离开，此后交回 RoomKit 按有限次数收尾，不会拖住房间销毁。
export function createSaver<T>(options: SaverOptions<T>): ManagedSaver {
  const clock = options.clock ?? {
    now: Date.now, setTimeout: (run: () => void, ms: number): unknown => setTimeout(run, ms),
    clearTimeout: (timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  }
  let left = false
  const waiting = new Set<() => void>()
  const pause = (ms: number) => new Promise<void>(resolve => {
    const wake = () => { clock.clearTimeout(timer); waiting.delete(wake); resolve() }
    const timer = clock.setTimeout(wake, ms)
    waiting.add(wake)
  })
  async function keep<R>(phase: 'load' | 'save', request: () => Promise<R>): Promise<R> {
    for (let failures = 0; ; failures++) {
      try { return await request() } catch (error) {
        if (left) throw error
        try { options.onError?.(error, phase) } catch { /* 上报出错不影响重试 */ }
        await pause(saveRetryDelay(failures))
        if (left) throw error
      }
    }
  }
  const saver = roomSaver<T>({
    ...options,
    load: () => keep('load', () => options.load()),
    save: (snapshot, meta) => meta.reason === 'flush' ? options.save(snapshot, meta)
      : keep('save', () => options.save(snapshot, meta)),
  })
  return {
    ...saver,
    flush() {
      left = true
      for (const wake of [...waiting]) wake()
      return saver.flush()
    },
  }
}
