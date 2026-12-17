// Keep the host-owned RoomKit intact. Wrap the transport before decoding so a
// late response cannot restore a seat or acknowledge a write after a timeout.
import { createDockSaveAdapter as roomAdapter, type DockSaveAdapterOptions, type DockSaveClient } from './room/persist.js'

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
