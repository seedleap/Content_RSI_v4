import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openGame } from './check.ts'
import { run, cleanEnv } from './runtime.ts'
import { assertDigest, copySource } from './files.ts'
import { readGame } from './ledger.ts'

export async function install(dir:string, signal:AbortSignal) {
  const pnpm = existsSync(join(dir, 'pnpm-lock.yaml'))
  const args = pnpm ? ['install','--frozen-lockfile','--prefer-offline']
    : [existsSync(join(dir,'package-lock.json')) ? 'ci' : 'install', '--no-audit', '--no-fund']
  await run(pnpm ? 'pnpm' : 'npm', [...args, '--ignore-scripts'], dir, signal, () => {},
    {timeout:180000, env:{...cleanEnv(), CI:'true'}})
}

// Never install dependencies into an archived build. Verify the copy before executing it.
// play and blind play both run a temporary copy, so the source itself is never touched.
export async function launch(source:string, digest:string, signal:AbortSignal) {
  signal.throwIfAborted()
  const tmp = mkdtempSync(join(tmpdir(), 'Content_RSI_v4-preview-'))
  let stop:(()=>Promise<void>)|undefined
  let closing:Promise<void>|undefined
  const close = () => closing ??= (async () => {
    try { await stop?.() } finally { rmSync(tmp,{recursive:true,force:true}) }
  })()
  try {
    copySource(source, tmp)
    assertDigest(tmp, digest)
    await install(tmp,signal)
    await install(join(tmp,'server'),signal)
    const game = openGame(tmp,signal,()=>{})
    stop = game.close
    const url = await game.ready
    void game.exit.then(close).catch(()=>{})
    signal.throwIfAborted()
    return {url,close}
  } catch (e) {
    await close()
    throw e
  }
}

export async function preview(dir:string, kind:'current', signal:AbortSignal) {
  if (kind!=='current') throw new Error('成品路径无效')
  const game=readGame(dir)
  if (!game.current || game.status!=='ready') throw new Error('还没有通过验收的成品')
  return launch(join(dir,kind),game.current.digest,signal)
}
