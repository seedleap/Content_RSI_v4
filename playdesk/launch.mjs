import { spawn, execFileSync } from 'node:child_process'
import { openSync, mkdirSync, closeSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { setTimeout as pause } from 'node:timers/promises'

const url = 'http://127.0.0.1:4317'
async function ready() {
  const res = await fetch(url + '/api/health', { redirect: 'error', signal: AbortSignal.timeout(1100) }).catch(
    () => null,
  )
  if (!res) return false
  if (!res.ok || (await res.json()).app !== 'playdesk') throw new Error('4317 端口被其他应用占用。')
  return true
}
if (!(await ready())) {
  const base = join(homedir(), 'Library', 'Application Support', 'Playdesk')
  mkdirSync(base, { recursive: true, mode: 0o700 })
  const log = openSync(join(base, 'service.log'), 'a', 0o600)
  const child = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', join(import.meta.dirname, 'server.mjs')],
    {
      cwd: import.meta.dirname,
      detached: true,
      stdio: ['ignore', log, log],
    },
  )
  closeSync(log)
  child.unref()
  const end = Date.now() + 100000
  while (!(await ready())) {
    if (Date.now() > end || child.exitCode !== null)
      throw new Error('启动失败，请查看 ' + join(base, 'service.log'))
    await pause(300)
  }
}
if (!process.argv.includes('--no-open')) execFileSync('/usr/bin/open', [url])
console.log(url)
