import { appendFileSync, readFileSync } from 'node:fs'

// One JSON line per call of the blind player's tools: how many screenshots of the game
// went back to the session and how many fingers touched it, or why a call failed. The
// tools write it, the workshop reads it after the blind session to judge whether it played.
export type Play = {session:string, tool:string, frames?:number, touches?:number, error?:string}

export function notePlay(file:string, entry:Play) {
  appendFileSync(file, JSON.stringify({at: new Date().toISOString(), ...entry}) + '\n', {mode: 0o600})
}

const count = (v:unknown) => Number.isSafeInteger(v) && (v as number) > 0 ? v as number : 0

// Only lines of the given blind session count. An earlier, stopped attempt may share the file.
export function played(file:string, session:string) {
  let text = ''
  try { text = readFileSync(file, 'utf8') } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  let calls = 0, frames = 0, touches = 0, error:string|undefined
  for (const line of text.split('\n')) {
    let r:Play
    try { r = JSON.parse(line) } catch { continue }
    if (!r || typeof r !== 'object' || r.session !== session) continue
    calls++
    if (typeof r.error === 'string') { error = r.error; continue }
    frames += count(r.frames)
    touches += count(r.touches)
  }
  return {calls, frames, touches, error}
}
