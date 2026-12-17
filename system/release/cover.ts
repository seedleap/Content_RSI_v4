import { existsSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { chromium, type Browser } from 'playwright'
import { openGame } from '../workshop/check.ts'
import { cleanEnv, run, safeLine, type Report } from '../workshop/runtime.ts'

const nonEnglishScript=/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u

function ready() {
  const stage = document.querySelector<HTMLElement>(
    '[data-game-stage][data-control-mode="live"][data-lp-link="online"]:not([data-paused="true"])')
  if (!stage?.checkVisibility({checkOpacity:true, checkVisibilityCSS:true}) ||
    !stage.offsetWidth || !stage.offsetHeight || document.fonts.status !== 'loaded' ||
    document.querySelector('[data-lp-notice], vite-error-overlay')) return false
  // 1214's pinned runtime stores useGameReady separately from the room connection.
  const registry = Reflect.get(window, Symbol.for('seedleap.loopit.game-ready.v1'))
  return registry?.get(document)?.ready === true
}

// Read the actual screenshot in an isolated, empty tab. The PNG written to disk
// is always the original browser output, with no scaling, cropping or overlays.
async function hasContent(browser:Browser, png:Buffer) {
  const reader = await browser.newPage()
  try {
    return await reader.evaluate(async base64 => {
      const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0))
      const frame = await createImageBitmap(new Blob([bytes], {type:'image/png'}))
      const ctx = new OffscreenCanvas(frame.width,frame.height).getContext('2d')!
      ctx.drawImage(frame,0,0)
      const pixels = ctx.getImageData(0,0,frame.width,frame.height).data
      let changed = 0
      for (let i=0; i<pixels.length; i+=4) {
        if (Math.abs(pixels[i]-pixels[0]) + Math.abs(pixels[i+1]-pixels[1]) +
            Math.abs(pixels[i+2]-pixels[2]) > 42 && ++changed >= 200) return true
      }
      return false
    }, png.toString('base64'))
  } finally { await reader.close() }
}

export async function captureCover(source:string, destination:string, signal:AbortSignal, log:Report):Promise<void> {
  signal.throwIfAborted()
  if (lstatSync(destination,{throwIfNoEntry:false})) throw new Error('封面已存在，停止自动截图')
  for (const dir of [source, join(source,'server')]) {
    if (!existsSync(join(dir,'node_modules'))) {
      await run('pnpm',['install','--offline','--frozen-lockfile','--ignore-scripts'],dir,signal,()=>{},
        {timeout:180000,env:{...cleanEnv(),CI:'true'}})
    }
  }
  log('正在本机启动游戏，等待首屏就绪')
  const local = openGame(source,signal,log)
  try {
    const url = await local.ready
    const browser = await chromium.launch({channel:process.env.CONTENT_RSI_V4_BROWSER || 'chrome',headless:true,env:cleanEnv()})
    const stop = () => { void browser.close().catch(()=>{}) }
    signal.addEventListener('abort',stop,{once:true})
    try {
      signal.throwIfAborted()
      const page = await browser.newPage({
        viewport:{width:360,height:640}, deviceScaleFactor:3, isMobile:true, hasTouch:true,
        locale:'en-US', serviceWorkers:'block'
      })
      const context = page.context()
      await context.route('**/*', route => /^http:\/\/(127\.0\.0\.1|localhost):\d+\//.test(route.request().url())
        ? route.continue() : route.abort())
      // The local room and the preview page listen on different loopback ports.
      await context.routeWebSocket('**/*', socket => {
        if (/^ws:\/\/(127\.0\.0\.1|localhost):\d+\//.test(socket.url())) socket.connectToServer()
        else void socket.close()
      })
      let error = ''
      page.on('pageerror', e => { error ||= safeLine(e.message) })
      const response = await page.goto(url,{waitUntil:'load',timeout:45000})
      if (!response?.ok()) throw new Error('本机游戏首屏加载失败')
      await page.waitForFunction(ready,undefined,{timeout:50000}).catch(() => {
        signal.throwIfAborted()
        throw new Error(error || '游戏未就绪、房间未连接或仍有提示，无法截取封面')
      })
      for (let attempt=0; attempt<3; attempt++) {
        await page.waitForTimeout(500)
        if (error) throw new Error(error)
        if (!await page.evaluate(ready)) continue
        const {lang,text}=await page.evaluate(()=>({lang:document.documentElement.lang,text:document.body.innerText}))
        if (!/^en(?:-US)?$/i.test(lang) || nonEnglishScript.test(text))
          throw new Error('封面首屏请使用英文或无字画面，检查 en-US 文案和 html.lang')
        const png = await page.screenshot({type:'png',scale:'device',timeout:10000})
        if (error) throw new Error(error)
        if (!await page.evaluate(ready) || !await hasContent(browser,png)) continue
        signal.throwIfAborted()
        mkdirSync(dirname(destination),{recursive:true})
        writeFileSync(destination,png,{flag:'wx',mode:0o600})
        log('已从本机游戏首屏截取 1080 × 1920 封面')
        return
      }
      throw new Error('游戏首屏空白或状态不稳定，无法截取封面')
    } finally { signal.removeEventListener('abort',stop); await browser.close() }
  } finally { await local.close() }
}
