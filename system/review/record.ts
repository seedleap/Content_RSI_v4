import { appendFileSync, readFileSync } from 'node:fs'

// One JSON line per viewer call: how many review frames went back to the production
// session, or why none did. The viewer writes it, the workshop reads it after round one.
export type Viewing = {tool:string, frames?:number, from?:number, to?:number, duration?:number, error?:string}

export function noteViewing(file:string, entry:Viewing) {
  appendFileSync(file, JSON.stringify({at: new Date().toISOString(), ...entry}) + '\n', {mode: 0o600})
}

const finite = (v:unknown):v is number => typeof v === 'number' && Number.isFinite(v)

// undefined means the turn ran without a viewer record (an older production).
export function viewed(file:string) {
  let text:string
  try { text = readFileSync(file, 'utf8') } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw e
  }
  let calls = 0, frames = 0, duration = 0, error:string|undefined
  const spans:[number, number][] = []
  for (const line of text.split('\n')) {
    let r:Viewing
    try { r = JSON.parse(line) } catch { continue }
    if (!r || typeof r !== 'object') continue
    calls++
    if (typeof r.error === 'string') { error = r.error; continue }
    if (Number.isSafeInteger(r.frames) && r.frames! > 0) frames += r.frames!
    if (finite(r.duration)) duration = Math.max(duration, r.duration)
    if (r.tool === 'review_watch' && finite(r.from) && finite(r.to) && r.to > r.from) spans.push([r.from, r.to])
  }
  // Seconds of the review that were actually played, overlaps counted once.
  let played = 0, end = -Infinity
  for (const [from, to] of spans.sort((a, b) => a[0] - b[0])) {
    if (to > end) { played += to - Math.max(from, end); end = to }
  }
  return {calls, frames, played, duration, error}
}
