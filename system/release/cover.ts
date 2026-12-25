import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, type Browser } from 'playwright'
import { openGame } from '../workshop/check.ts'
import { coverActor, draw } from '../workshop/codex.ts'
import { assertDigest, copySource, repo, sha } from '../workshop/files.ts'
import { cleanEnv, run, safeLine, type Report } from '../workshop/runtime.ts'
import { check } from './loopit.ts'

// The platform cover. Every accepted image is re-encoded to exactly this PNG.
export const coverSize = {width:1024, height:1536}
export const maxImageBytes = 20*1024*1024
export type CoverInfo = {title:string, description:string, readme:string}
// The image itself is unusable. Infrastructure failures are thrown as plain errors.
export class CoverRejected extends Error {}
const nonEnglishScript = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u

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

async function openBrowser(signal:AbortSignal) {
  const browser = await chromium.launch({channel:process.env.CONTENT_RSI_V4_BROWSER || 'chrome',headless:true,env:cleanEnv()})
  const stop = () => { void browser.close().catch(()=>{}) }
  signal.addEventListener('abort',stop,{once:true})
  return {browser, close:async () => { signal.removeEventListener('abort',stop); await browser.close() }}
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

// Up to `count` distinct 1080 × 1920 frames of the live first screen, oldest first.
// They are only references for the artist and are never uploaded.
export async function captureShots(source:string, folder:string, signal:AbortSignal, log:Report):Promise<string[]> {
  signal.throwIfAborted()
  check(!lstatSync(folder,{throwIfNoEntry:false}),'实机截图目录已存在')
  for (const dir of [source, join(source,'server')]) {
    if (!existsSync(join(dir,'node_modules'))) {
      await run('pnpm',['install','--offline','--frozen-lockfile','--ignore-scripts'],dir,signal,()=>{},
        {timeout:180000,env:{...cleanEnv(),CI:'true'}})
    }
  }
  log('正在本机启动游戏，截取实机画面')
  const local = openGame(source,signal,log)
  try {
    const url = await local.ready
    const {browser,close} = await openBrowser(signal)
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
        throw new Error(error || '游戏未就绪、房间未连接或仍有提示，无法截取实机画面')
      })
      const shots:string[] = [], seen = new Set<string>()
      for (let attempt=0; attempt<6 && shots.length<3; attempt++) {
        await page.waitForTimeout(shots.length ? 1500 : 500)
        if (error) throw new Error(error)
        if (!await page.evaluate(ready)) continue
        // References for an English cover. Non-English UI here would leak into the artwork.
        const {lang,text} = await page.evaluate(() => ({lang:document.documentElement.lang,text:document.body.innerText}))
        if (!/^en(?:-US)?$/i.test(lang) || nonEnglishScript.test(text))
          throw new Error('实机画面请使用英文或无字界面，检查 en-US 文案和 html.lang')
        const png = await page.screenshot({type:'png',scale:'device',timeout:10000})
        if (error) throw new Error(error)
        if (!await page.evaluate(ready) || !await hasContent(browser,png)) continue
        const digest = sha(png)
        if (seen.has(digest)) continue
        seen.add(digest)
        signal.throwIfAborted()
        mkdirSync(folder,{recursive:true,mode:0o700})
        const file = join(folder,'ref-'+String(shots.length+1).padStart(2,'0')+'.png')
        writeFileSync(file,png,{flag:'wx',mode:0o600})
        shots.push(file)
      }
      if (!shots.length) throw new Error('游戏首屏空白或状态不稳定，无法截取实机画面')
      log('已截取 '+shots.length+' 张实机画面')
      return shots
    } finally { await close() }
  } finally { await local.close() }
}

export function imageType(bytes:Buffer) {
  if (bytes.length > 24 && bytes.subarray(0,8).toString('hex') === '89504e470d0a1a0a') return 'image/png'
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length > 12 && bytes.toString('latin1',0,4) === 'RIFF' && bytes.toString('latin1',8,12) === 'WEBP') return 'image/webp'
}

// Decode in an empty browser tab, accept only a portrait 2:3 picture with real
// content, flatten transparency and re-encode it. Metadata is dropped.
export async function normalizeCover(bytes:Buffer, signal:AbortSignal):Promise<Buffer> {
  signal.throwIfAborted()
  const type = imageType(bytes)
  if (!type) throw new CoverRejected('封面需为 PNG、JPEG 或 WebP 图片')
  if (bytes.length > maxImageBytes) throw new CoverRejected('封面图片超过 20 MB')
  const {browser,close} = await openBrowser(signal)
  let result:{error:string}|{png:string}
  try {
    const page = await browser.newPage()
    result = await page.evaluate(async ({data,type,width,height}) => {
      const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0))
      let frame:ImageBitmap
      try { frame = await createImageBitmap(new Blob([bytes],{type})) }
      catch { return {error:'封面图片无法解码'} }
      const w = frame.width, h = frame.height, ratio = width/height
      if (Math.abs(w/h/ratio-1) > 0.04) return {error:'封面需为 2:3 竖版，当前为 '+w+'×'+h}
      if (w < 768 || h < 1152 || w > 8192 || h > 8192)
        return {error:'封面尺寸 '+w+'×'+h+' 不符，需至少 768×1152 且边长不超过 8192'}
      const sw = Math.min(w,Math.round(h*ratio)), sh = Math.min(h,Math.round(w/ratio))
      const canvas = new OffscreenCanvas(width,height)
      const ctx = canvas.getContext('2d')!
      ctx.fillStyle = '#000'
      ctx.fillRect(0,0,width,height)
      ctx.imageSmoothingEnabled = true
      ctx.imageSmoothingQuality = 'high'
      ctx.drawImage(frame,(w-sw)/2,(h-sh)/2,sw,sh,0,0,width,height)
      const px = ctx.getImageData(0,0,width,height).data
      const buckets = new Uint32Array(4096)
      let changed = 0
      for (let i=0; i<px.length; i+=4) {
        if (Math.abs(px[i]-px[0]) + Math.abs(px[i+1]-px[1]) + Math.abs(px[i+2]-px[2]) > 42) changed++
        buckets[(px[i]>>4)<<8 | (px[i+1]>>4)<<4 | px[i+2]>>4]++
      }
      const total = width*height
      const colors = buckets.filter(n => n >= total/10000).length
      if (changed < total*0.05 || colors < 24) return {error:'封面画面近乎空白或颜色过少'}
      const out = new Uint8Array(await (await canvas.convertToBlob({type:'image/png'})).arrayBuffer())
      let text = ''
      for (let i=0; i<out.length; i+=0x8000) text += String.fromCharCode(...out.subarray(i,i+0x8000))
      return {png:btoa(text)}
    }, {data:bytes.toString('base64'),type,...coverSize})
  } finally { await close() }
  if ('error' in result) throw new CoverRejected(result.error)
  const png = Buffer.from(result.png,'base64')
  check(imageType(png)==='image/png' && png.readUInt32BE(16)===coverSize.width &&
    png.readUInt32BE(20)===coverSize.height && png.length<=10*1024*1024,'封面转换失败')
  return png
}

export function spellTitle(raw:string) {
  const title = raw.trim().replace(/\s+/g,' ')
  const chars = [...title]
  const spelled = chars.map(ch => ch===' ' ? '[SPACE]' : ch).join('-')
  const letters = chars.filter(ch => ch!==' ').length
  return '"'+title+'" (spelled exactly: '+spelled+'; '+letters+' letters, '+chars.length+' total characters including spaces)'
}

export function readCoverTemplate() {
  return readFileSync(join(repo,'method/prompts/cover.md'),'utf8')
}
export function coverPrompt(info:CoverInfo, shots:number, template=readCoverTemplate()) {
  const values:Record<string,string> = {
    title:info.title.trim(), title_spelling:spellTitle(info.title), description:info.description.trim(),
    // Keep the excerpt inside its fence.
    readme:[...info.readme.trim()].slice(0,1800).join('').replace(/`{3,}/g,"'''"), shot_count:String(shots),
  }
  return template.replace(/\{\{(\w+)\}\}/g,(_,key:string) => {
    check(Object.hasOwn(values,key),'封面提示词含未知占位符 '+key)
    return values[key]
  })
}

const output = 'cover.png'
const report = '{"ok":true,"file":"'+output+'","text":"<画面上的全部文字>"}'
const words = (text:string) => text.normalize('NFKC').toLowerCase()
  .replace(/[\u2018\u2019\u02bc`´]/g,"'").replace(/[\u201c\u201d]/g,'"').replace(/\s+/g,' ').trim()

// The artist reads its own picture back. Both accounts publish in English, so every
// reported word must be English and the exact title must be there. This is a
// self-check by the model, not OCR.
export function checkReport(result:string, title:string) {
  let reply:{ok?:unknown,file?:unknown,text?:unknown}|undefined
  for (const line of result.trim().split(/\r?\n/).reverse()) {
    const candidate = line.trim().replace(/^`+(?:json)?|`+$/g,'')
    if (!candidate.startsWith('{')) continue
    try { reply = JSON.parse(candidate); break } catch { /* keep looking */ }
  }
  if (reply?.ok!==true || reply.file!==output || typeof reply.text!=='string' || !reply.text.trim())
    throw new CoverRejected('未按要求回报画面上的全部文字')
  const text = reply.text
  if (/[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(text))
    throw new CoverRejected('画面文字含非英文字符：'+safeLine(text).slice(0,120))
  if (!words(text).includes(words(title)))
    throw new CoverRejected('画面标题与英文标题 '+spellTitle(title)+' 不一致，回报为：'+safeLine(text).slice(0,120))
}
type Deps = {shoot:typeof captureShots, engine:typeof draw, normalize:typeof normalizeCover}

// Fresh session in an empty studio: the reference shots and one output file.
// A rejected picture gets one redraw in the same session.
export async function generateCover(source:string, digest:string, info:CoverInfo, signal:AbortSignal, log:Report,
  deps:Deps={shoot:captureShots,engine:draw,normalize:normalizeCover}, turn:<T>(work:()=>Promise<T>)=>Promise<T> = work => work()) {
  signal.throwIfAborted()
  const template = readCoverTemplate()
  coverPrompt(info,1,template)
  const temp = mkdtempSync(join(tmpdir(),'Content_RSI_v4-cover-'))
  try {
    const game = join(temp,'game'), studio = join(temp,'studio')
    copySource(source,game)
    assertDigest(game,digest)
    mkdirSync(studio,{mode:0o700})
    // 截图要在本机跑游戏，按重活排队。绘制在云端，不占名额。
    const shots = await turn(() => deps.shoot(game,join(studio,'refs'),signal,log))
    check(shots.length>=1 && shots.length<=3,'实机截图数量异常')
    let thread:string|undefined, reason = ''
    for (let attempt=0; attempt<2; attempt++) {
      const file = join(studio,output)
      rmSync(file,{force:true})
      log(attempt ? '由原会话重画一次封面' : '正在根据实机画面和游戏信息绘制封面')
      const prompt = attempt
        ? '上一张封面不合格：'+reason+'。按原要求重新生成 1 张 2:3 竖版封面，画面文字只用英文，标题拼写为 '+
          spellTitle(info.title)+'。覆盖保存为当前目录的 '+output+'，核对后输出单行 JSON：'+report
        : coverPrompt(info,shots.length,template)
      const reply = await deps.engine({cwd:studio,actor:coverActor,thread,prompt,signal,log,
        images:thread ? undefined : shots, onThread:id => { thread ??= id }})
      thread = reply.id
      signal.throwIfAborted()
      try {
        const entry = lstatSync(file,{throwIfNoEntry:false})
        if (!entry?.isFile() || !entry.size || entry.size > maxImageBytes)
          throw new CoverRejected('当前目录没有生成 '+output+' 图片文件')
        checkReport(reply.result,info.title)
        return {png:await deps.normalize(readFileSync(file),signal), threadId:thread}
      } catch (e) {
        if (!(e instanceof CoverRejected)) throw e
        reason = safeLine(e.message)
        log('封面不合格：'+reason)
      }
    }
    throw new Error('AI 封面两次均不合格：'+reason)
  } finally { rmSync(temp,{recursive:true,force:true}) }
}
