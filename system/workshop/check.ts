import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { ChildProcess } from 'node:child_process'
import { checkConnection } from './connection.ts'
import { chromium } from 'playwright'
import { cleanEnv,run,safeLine,type Report } from './runtime.ts'
import { readListing } from '../release/listing.ts'
import { inspectSource } from '../release/loopit.ts'

export const desktopHint=/\bW[ /＋+·,-]*A[ /＋+·,-]*S[ /＋+·,-]*D\b|\b(?:mouse|keyboard|teclado|teclas? de flecha|space ?bar|arrow keys?|ratón|papan ketik|tombol panah)\b|方向键|空格键?|鼠标|键盘|按下?\s*[A-Z]\s*键/iu
// Catch help text in unopened menus as well. Plain key bindings are still allowed.
export const instructionInSource=/(?:\bW[ /＋+·,-]*A[ /＋+·,-]*S[ /＋+·,-]*D\b(?=.{1,50}(?:move|walk|移动|方向|mover|gerak))|按\s*(?:WASD|[A-Z]\s*(?:键|互动|使用))|方向键|空格(?:键|跳跃|投掷)|鼠标(?:左键|右键|滚轮)|\b(?:arrow keys|space ?bar to|press [A-Z] to|teclas de flecha|tombol panah)\b)/iu
function ensure(ok:unknown,msg:string):asserts ok {
  if (!ok) throw new Error(msg)
}
const source=(cwd:string,part:string)=>readFileSync(join(cwd,part),'utf8')
export function audit(cwd:string){
  for(const part of ['src/continuity.ts','src/RoomNotice.tsx','src/presence.ts','server/presence.ts',
    'server/shared/pose.ts','server/capacity.test.ts','server/dev.mjs','INTEGRATION.md'])
    ensure(existsSync(join(cwd,part)),'1214 底座缺少 '+part)
  ensure(source(cwd,'src/App.tsx').includes('data-lp-version="1214"'),'请保留 1214 底座的验收标记')
  for(const f of ['package.json','server/package.json','src/Game.tsx','src/useSession.ts','src/events.ts','server/rules.ts','server/shared/protocol.ts','server/rules.test.ts','public/colyseus.json','scripts/check-workshop.mjs'])
    ensure(existsSync(join(cwd,f)),'缺少底座文件 '+f)
  const build=JSON.parse(source(cwd,'package.json')).scripts
  ensure(build.build?.includes('check-workshop.mjs')&&build.prebuild?.includes('pnpm test'),'请保留底座构建与测试入口')
  const tests=readdirSync(join(cwd,'server')).filter(s=>s.endsWith('.test.ts')&&!['rules.test.ts','capacity.test.ts'].includes(s))
  ensure(tests.some(s=>/joinOrCreate|joinById|createRoom/.test(source(cwd,'server/'+s))),'缺少游戏专属的双端同步测试')
  ensure(!/type\s+Input\s*=\s*never\b/.test(source(cwd,'server/shared/protocol.ts')),'房间仍为空协议')
  const src=readdirSync(join(cwd,'src'),{recursive:true,encoding:'utf8'})
    .filter(f=>/\.[jt]sx?$/.test(f)&&!['events.ts','useSession.ts'].includes(f))
    .map(f=>source(cwd,'src/'+f).replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g,'')).join('\n')
  ensure(!instructionInSource.test(src),'玩法源码含电脑按键引导，请检查各语言的帮助和教程')
  for(const fn of ['firstAction','milestone'])ensure(new RegExp('\\b'+fn+'\\s*\\(').test(src),'未发现玩法调用 '+fn)
  ensure(/\buseGameReady\s*\(/.test(src),'未调用游戏就绪信号')
  const events=source(cwd,'src/events.ts')
  for(const name of ['enter_game','room_joined','first_core_action','round_or_milestone'])ensure(events.includes(name),'缺少底座事件 '+name)
  ensure(!/useGameReady\(\s*\{\s*ready:\s*false\s*\}\s*\)/.test(src),'游戏仍未就绪')
  // Check release materials before sealing the immutable snapshot, while a repair is possible.
  inspectSource(cwd)
  readListing(cwd)
}

export function openGame(cwd:string,signal:AbortSignal,log:Report,probe=false) {
  let controller:ChildProcess|undefined
  const link = (action:'drop'|'online') => new Promise<void>((resolve,reject)=>{
    const child=controller
    if(!child?.connected) return reject(new Error('本地网络验收通道未就绪'))
    const done=(error?:Error)=>{
      clearTimeout(timer)
      child.off('message',ack)
      if(error)reject(error)
      else resolve()
    }
    const ack=(message:unknown)=>{
      if((message as {link?:string})?.link===action)done()
    }
    const timer=setTimeout(()=>done(new Error('本地网络切换超时，请保留 1214 的 server/dev.mjs')),4000)
    child.on('message',ack)
    child.send(action,error=>{if(error)done(error)})
  })
  const local=new AbortController()
  const both=AbortSignal.any([signal,local.signal])
  let ok!:(url:string)=>void,fail!:(err:Error)=>void
  const ready=new Promise<string>((resolve,reject)=>{ok=resolve;fail=reject})
  const timeout=setTimeout(()=>{fail(new Error('预览服务启动超时'));local.abort()},45000)
  const exit=run(process.execPath,['server/dev.mjs'],cwd,both,line=>{
    if(!line.startsWith('{'))return
    let url=''
    try{url=String(JSON.parse(line).url)}catch{return}
    if(/^http:\/\/(127\.0\.0\.1|localhost):\d+\/$/.test(url)){clearTimeout(timeout);ok(url)}
  },{
    ...(probe?{env:{...cleanEnv(),CONTENT_RSI_V4_PROBE:'1'},onIpc:(child:ChildProcess)=>{controller=child}}:{}),
    error:s=>{if(/error/i.test(s))log(safeLine(s))},timeout:60*60*1000}).then(()=>{
    fail(new Error('预览服务已退出'))
  },e=>{fail(e)}).finally(()=>clearTimeout(timeout))
  return {ready,link,close:async()=>{local.abort();await exit},exit}
}
export async function smoke(cwd:string,signal:AbortSignal,log:Report){
  const local=openGame(cwd,signal,log,true)
  try{
    const url=await local.ready
    const browser=await chromium.launch({channel:process.env.CONTENT_RSI_V4_BROWSER||'chrome',headless:true,env:cleanEnv()})
    const stop=()=>void browser.close().catch(()=>{})
    signal.addEventListener('abort',stop,{once:true})
    try{
      signal.throwIfAborted()
      const errors:string[]=[]
      async function client(locale:string){
        const page=await browser.newPage({locale,viewport:{width:400,height:650},hasTouch:true,isMobile:true})
        page.on('pageerror',e=>errors.push(e.message))
        await page.goto(url,{waitUntil:'domcontentloaded',timeout:48000})
        await page.locator('[data-game-stage][data-control-mode="live"]').waitFor({state:'attached',timeout:50000})
        await page.locator('html[lang="'+(locale==='fr-FR'?'en-US':locale)+'"]').waitFor({state:'attached',timeout:6000})
        const visible=await page.locator('body').innerText()
        ensure(!desktopHint.test(visible),locale+' 仍有键盘或鼠标引导')
        const width=await page.locator('html').evaluate(el=>el.scrollWidth)
        ensure(width<=403,locale+' 触屏页面超出视口')
        return page
      }
      const a=await client('zh-CN')
      log('首位玩家已单独进入对局')
      const b=await client('en-US')
      for(const page of [a,b])await page.locator('[data-state-players="2"][data-control-mode="live"]').waitFor({state:'attached',timeout:15000})
      ensure(errors.length===0,'预览脚本报错 '+errors.join(' ').slice(0,250))
      const labels=await Promise.all([a,b].map(async page=>{
        await page.waitForFunction(()=>{
          const heads=[...document.querySelectorAll<HTMLElement>('[data-lp-head]:not([hidden])')]
          return heads.length===2 && heads.every(el=>{
            const r=el.getBoundingClientRect()
            return el.innerText.trim() && r.width && r.height && r.bottom>0 && r.top<innerHeight &&
              r.right>0 && r.left<innerWidth && getComputedStyle(el).visibility==='visible' && +getComputedStyle(el).opacity>0
          })
        },undefined,{timeout:10000})
        return page.locator('[data-lp-head]').evaluateAll(nodes=>nodes.map(el=>({
          id:el.getAttribute('data-lp-head'),own:el.getAttribute('data-own')==='true',name:el.textContent,
        })))
      }))
      for(const [i,rows] of labels.entries()){
        const own=rows.find(row=>row.own)
        ensure(own?.id && labels[1-i].some(row=>!row.own && row.id===own.id && row.name===own.name),'两端角色昵称或身份不一致')
      }
      log('双方均显示自己和对方的头顶昵称，身份一致')
      await b.close()
      await a.locator('[data-lp-head][data-own=false]').waitFor({state:'detached',timeout:25000})
      for(const locale of ['pt-BR','es-ES','id-ID','fr-FR']){
        const other=await client(locale)
        await other.close()
      }
      ensure(errors.length===0,'语言切换测试发现异常 '+errors.join(' ').slice(0,250))
      log('五种语言及英语回退通过首屏检查，未见桌面按键引导')
      await a.close()
      await checkConnection(browser,url,local.link,log)
    }finally{ signal.removeEventListener('abort',stop);await browser.close() }
  }finally{await local.close()}
}
export async function verify(cwd:string,signal:AbortSignal,log:Report){
  audit(cwd)
  const build=async(args:string[])=>{
    const last:string[]=[]
    try{
      await run('pnpm',args,cwd,signal,s=>{
        if(!s.trim())return
        last.push(safeLine(s));if(last.length>12)last.shift()
        if(/^(ok \d|not ok|Workshop entry checked|# pass|# fail|.*error TS\d+)/.test(s))log(safeLine(s))
      },{env:{...cleanEnv(),CI:'true'},timeout:600000})
    }catch(e){throw new Error(last.join('\n')||String(e))}
  }
  log('安装锁定依赖')
  await build(['install','--prefer-offline','--frozen-lockfile'])
  log('运行类型检查、房间测试、前后端构建')
  await build(['build'])
  for(const f of ['dist/index.html','dist/.vite/loopit-modules.json','dist/loopit-project-metadata.json'])ensure(existsSync(join(cwd,f)),'未找到 '+f)
  await smoke(cwd,signal,log)
}
