import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer as createVite } from 'vite'
import { chromium, type Request } from 'playwright'
import { openGame } from './check.ts'
import { run, cleanEnv, safeLine } from './runtime.ts'
import { assertDigest, copySource } from './files.ts'
import { readGame } from './ledger.ts'
import { packageCache } from './sandbox.ts'

async function install(dir:string, signal:AbortSignal, offline=false, cache:Record<string,string>={}) {
  const pnpm = existsSync(join(dir, 'pnpm-lock.yaml'))
  const args = pnpm ? ['install','--frozen-lockfile','--prefer-offline']
    : [existsSync(join(dir,'package-lock.json')) ? 'ci' : 'install', '--no-audit', '--no-fund']
  if (offline) args.push('--offline')
  await run(pnpm ? 'pnpm' : 'npm', [...args, '--ignore-scripts'], dir, signal, () => {},
    {timeout:180000, env:{...cleanEnv(), CI:'true', ...cache}})
}

// Never install dependencies into an archived build. Verify the copy before executing it.
async function launch(source:string, kind:'prototype'|'current', digest:string, signal:AbortSignal, cache:Record<string,string>={}) {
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
    let url:string
    if (kind === 'prototype') {
      if (!existsSync(join(tmp,'index.html'))) throw new Error('原型缺少 index.html')
      if (existsSync(join(tmp,'package.json'))) await install(tmp,signal,true,cache)
      const web = await createVite({
        configFile:false, envFile:false, root:tmp, logLevel:'error', appType:'mpa',
        server:{host:'127.0.0.1', port:0, open:false, hmr:false, cors:false, fs:{allow:[tmp]}}
      })
      stop = () => web.close()
      await web.listen()
      if (!web.resolvedUrls?.local[0]) throw new Error('无法获取原型地址')
      url = web.resolvedUrls.local[0]
    } else {
      await install(tmp,signal)
      await install(join(tmp,'server'),signal)
      const game = openGame(tmp,signal,()=>{})
      stop = game.close
      url = await game.ready
      void game.exit.then(close).catch(()=>{})
    }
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
  return launch(join(dir,kind),kind,game.current.digest,signal)
}

// Validate the same archive format used by preview without exposing the user's
// normal browser profile or allowing the prototype to contact remote services.
// The offline install reads the package caches the session filled in its draft.
export async function probePrototype(source:string, digest:string, signal:AbortSignal, draft?:string):Promise<void> {
  const cache = draft ? Object.fromEntries(Object.entries(packageCache(draft)).filter(([,dir]) => existsSync(dir))) : {}
  const local = await launch(source, 'prototype', digest, signal, cache)
  try {
    const browser = await chromium.launch({channel:process.env.CONTENT_RSI_V4_BROWSER || 'chrome', headless:true, env:cleanEnv()})
    const stop = () => { void browser.close().catch(() => {}) }
    signal.addEventListener('abort', stop, {once:true})
    try {
      signal.throwIfAborted()
      const page = await browser.newPage({
        locale:'zh-CN', viewport:{width:400,height:650}, hasTouch:true, isMobile:true, serviceWorkers:'block'
      })
      const origin = new URL(local.url).origin
      const errors = new Set<string>()
      const failed = (req:Request) => {
        const url = new URL(req.url())
        if (req.resourceType() === 'script' && url.origin === origin)
          errors.add('本机脚本加载失败 ' + url.pathname)
      }
      const context = page.context()
      await context.route('**/*', route => new URL(route.request().url()).origin === origin
        ? route.continue() : route.abort())
      await context.routeWebSocket('**/*', socket => socket.close())
      page.on('pageerror', e => errors.add(safeLine(e.message)))
      page.on('requestfailed', failed)
      page.on('response', r => { if (r.status() >= 400) failed(r.request()) })
      const response = await page.goto(new URL('/index.html',local.url).href, {waitUntil:'load',timeout:20000})
      if (!response?.ok()) throw new Error('原型 index.html 加载失败')
      const visible = await page.waitForFunction(() => {
        if (document.querySelector('vite-error-overlay')) return false
        return [document.body, ...document.body.querySelectorAll('*')].some(el => {
          if (!el.checkVisibility({checkOpacity:true, checkVisibilityCSS:true})) return false
          const r = el.getBoundingClientRect()
          if (!r.width || !r.height || r.bottom<=0 || r.right<=0 || r.top>=innerHeight || r.left>=innerWidth) return false
          if (el instanceof HTMLCanvasElement) return el.width>0 && el.height>0
          if (el instanceof HTMLImageElement) return el.naturalWidth>0
          return el.matches('svg,video,input,button') ||
            [...el.childNodes].some(n => n.nodeType===Node.TEXT_NODE && n.textContent?.trim())
        })
      }, undefined, {timeout:5000}).catch(e => {
        if (e.name !== 'TimeoutError') throw e
        return false
      })
      if (visible) await page.waitForTimeout(500)
      signal.throwIfAborted()
      if (errors.size) throw new Error('原型启动异常 ' + [...errors].join(' / ').slice(0,500))
      if (!visible) throw new Error('原型首屏无可见内容或画布')
    } finally {
      signal.removeEventListener('abort', stop)
      await browser.close()
    }
  } finally { await local.close() }
}
