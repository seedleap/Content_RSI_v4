import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { readFileSync,writeFileSync,mkdtempSync,mkdirSync,rmSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { mediaFrames,followDesk } from '../media-compat.mjs'
import { companion } from '../review-server.mjs'
import { listen } from '../network.mjs'

test('素材服务只按数字编号查询本机工作台，并保留前导零', async t => {
  const root = mkdtempSync(join(process.cwd(), '.playdesk-test-'))
  mkdirSync(join(root, '0007'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const request = globalThis.fetch
  const lookups = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    lookups.push([url.href, options.redirect])
    return Response.json({ id: '0007', version: 1, messages: [] })
  })
  const app = await mediaFrames({ gameRoot: root })
  t.after(app.close)
  const manifest = id => request(app.origin + '/api/materials/' + id + '/1/manifest')
  assert.equal((await manifest('0007')).status, 200)
  assert.equal((await manifest('other')).status, 404)
  assert.deepEqual(lookups, [['http://127.0.0.1:4317/api/0007', 'error']])
})

async function fixture(t) {
  const dir=mkdtempSync(join(process.cwd(),'.playdesk-test-'))
  const root=join(dir,'games'), game=join(root,'0001')
  mkdirSync(game,{recursive:true})
  const movie=join(game,'reference.mp4')
  execFileSync('ffmpeg',['-nostdin','-loglevel','error','-f','lavfi','-i','testsrc2=size=144x256:rate=10','-t','3','-an','-c:v','libx264','-threads','1','-movflags','+faststart',movie])
  const png={name:'样例.png',mimeType:'image/png',buffer:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')}
  writeFileSync(join(game,'reference-3-1-cccccccc.png'),png.buffer)
  const p={id:'0001',model:'mock',provider:'codex',effort:'high',ready:false,status:'answered',
    version:1,filename:'示例.mp4',asset:'reference.mp4',tags:[],autoTags:[],text:'## 长指令\n**模拟**\n'+'长'.repeat(4000),
    messages:[{role:'user',file:'示例.mp4',text:'## 用户'},{role:'assistant',model:'mock',text:'**助手** <img onerror=bad>'},
      {role:'user',file:'样例.png',text:'追加'}]}
  const posts=[]
  let media,review
  const desk=http.createServer((req,res)=>{
    const send=(type,body)=>res.writeHead(200,{'Content-Type':type+'; charset=utf-8',
      'Content-Security-Policy':"default-src 'self'; frame-src http://127.0.0.1:*; img-src 'self' blob:; style-src 'self' 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'"}).end(body)
    if (req.method!=='GET') {
      posts.push(req.url)
      return res.writeHead(400,{'Content-Type':'application/json'}).end('{"error":"模拟拦截"}')
    }
    if (req.url==='/api/events') return res.writeHead(200,{'Content-Type':'text/event-stream'}).write('data: []\n\n')
    if (req.url==='/api/state') return send('application/json',JSON.stringify({local:false,tagAPI:true,reviewAPI:true,
      models:[{id:'mock',name:'Mock',provider:'codex',levels:['high'],default:'high'}],projects:[p],status:{}}))
    if (req.url==='/api/0001') return send('application/json',JSON.stringify(p))
    const path=req.url.split('?')[0]
    const file=path==='/'?'index.html':path==='/reviews'?'reviews.html':path.slice(1)
    if (!['index.html','reviews.html','reviews.js','reviews.css','app.js','style.css','mark.svg','scene.svg'].includes(file))
      return res.writeHead(404).end()
    const body=readFileSync('public/'+file,'utf8').replace("media: '4319'", "media: '"+new URL(media.origin).port+"'")
      .replace("reviews: '4318'", "reviews: '"+new URL(review.origin).port+"'")
    return send(file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':file.endsWith('.svg')?'image/svg+xml':'text/html',body)
  })
  const origin=await listen(desk)
  const deskPort=new URL(origin).port
  media=await mediaFrames({deskPort,lookup:async()=>p,gameRoot:root})
  const opts={dir,catalog:async()=>({root,projects:[]}),deskPort}
  review=await companion(opts)
  const browser=await chromium.launch({channel:'chrome',headless:true,args:['--mute-audio','--disable-background-networking',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],env:{...process.env,HOME:dir,TMPDIR:dir}})
  const page=await browser.newPage()
  page.setDefaultTimeout(6000)
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  page.on('console',m=>{if(/violates.*policy/i.test(m.text()))errors.push(m.text())})
  t.after(async()=>{
    await browser.close()
    desk.close();desk.closeAllConnections()
    media.close()
    await review.close()
    rmSync(dir,{recursive:true,force:true})
    assert.deepEqual(errors,[])
  })
  return {page,origin,media,review,opts,png:join(game,'reference-3-1-cccccccc.png'),movie,posts,dir}
}

async function preview(page,selector,kind) {
  const target=page.locator(selector+' .materialHost iframe').first()
  const frame=target.contentFrame()
  await frame.locator('.pk-card').first().click()
  await page.waitForSelector(selector+' iframe.expanded')
  const box=await target.boundingBox()
  const size=page.viewportSize()
  assert.ok(box.width>=size.width-2 && box.height>=size.height-2 && Math.abs(box.x)<2 && Math.abs(box.y)<2,JSON.stringify(box))
  const el=frame.locator('.pk-stage '+kind)
  await el.waitFor()
  if(kind==='video') {
    const result=await el.evaluate(async v=>{
      if(v.readyState<1) await new Promise(r=>v.onloadedmetadata=r)
      await v.play()
      v.pause()
      const seek=new Promise(r=>v.onseeked=r)
      v.currentTime=1.7
      await seek
      return [v.muted,v.paused,v.currentTime,v.videoWidth,v.videoHeight,getComputedStyle(v).objectFit]
    })
    assert.deepEqual(result,[true,true,1.7,144,256,'contain'])
  } else assert.equal(await el.evaluate(async i=>{await i.decode();return i.naturalWidth}),1)
  await page.keyboard.press('Control+Enter')
  await frame.locator('.pk-close').click()
  await page.waitForSelector(selector+' iframe.expanded',{state:'detached'})
}

test('旧主站视频与选图、草稿、再做一版、对话附件、原始指令和 Markdown，全程不提交',async t=>{
  const {page,origin,media,movie,png,posts}=await fixture(t)
  await page.addInitScript(()=>localStorage.setItem('playdesk.drafts',JSON.stringify([
    {text:'## 草稿',model:'mock',effort:'high',link:'',missingVideo:true,filename:'old.mp4'}])))
  await page.goto(origin)
  await page.waitForSelector('#rows .attachment')
  assert.equal(await page.inputValue('#rows textarea'),'## 草稿')
  await page.click('.promptMarkdown summary')
  assert.equal(await page.innerText('.promptMarkdown h2'),'草稿')
  await page.setInputFiles('#file',[movie,png])
  await preview(page,'.task:nth-child(2)','img')
  await preview(page,'.task:nth-child(1)','video')
  await page.click('#submit')
  await page.waitForSelector('#toast:text("仅能提交视频")')
  assert.deepEqual(posts,[])
  await page.click('.inspectPrompt')
  assert.equal(await page.innerText('.promptSheet h2'),'长指令')
  await preview(page,'.promptSheet','video')
  await page.click('.promptSheet button')
  await page.click('[data-act=copy]')
  await preview(page,'.task:last-child','video')
  await page.click('.card .cover')
  assert.equal(await page.innerText('#messages h2'),'用户')
  assert.equal(await page.innerText('#messages strong'),'助手')
  assert.equal(await page.locator('#messages img').count(),0)
  await preview(page,'#messages .message:first-child','video')
  await preview(page,'#messages .message:last-child','img')
  await page.setInputFiles('#chatfile',[png,movie])
  await preview(page,'#chatclips .attachment:first-child','img')
  await preview(page,'#chatclips .attachment:last-child','video')
  await page.fill('#question','保留草稿')
  await page.click('#send')
  await page.waitForSelector('#toast:text("仅能提交视频")')
  assert.equal(await page.inputValue('#question'),'保留草稿')
  await page.click('#back')
  assert.deepEqual(posts,[])
  await page.setViewportSize({width:390,height:844})
  await preview(page,'.task:nth-child(1)','video')
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
  for(const path of ['/api/state','/api/clip','/api/materials/0001/1/../settings.json','/materials/server.mjs','/api/materials/0001/2/main','/api/materials/0002/1/main'])
    assert.equal((await fetch(media.origin+path)).status,404)
  assert.equal((await fetch(media.origin+'/gallery',{method:'POST'})).status,405)
  assert.equal((await fetch(media.origin+'/api/materials/0001/1/main',{headers:{origin:'https://invalid.example'}})).status,403)
  assert.equal((await fetch(media.origin+'/api/materials/0001/1/main',{headers:{range:'bytes=30-67'}})).status,206)
})

test('原 4318 占用时不动，释放后续接，主站原生后兼容进程退出',async t=>{
  const {page,origin,review,media,opts}=await fixture(t)
  let mode='legacy'
  const stop=await followDesk({health:async()=>mode,media,port:Number(new URL(review.origin).port),options:opts,interval:100,checkEvery:100,drain:150})
  t.after(stop)
  await sleep(240)
  assert.equal((await fetch(review.origin+'/reviews')).status,200)
  await review.close()
  await page.goto(origin+'/reviews?batch=0001')
  await page.frameLocator('#reviewCompanion').locator('#empty').waitFor({timeout:10500})
  assert.equal((await fetch(review.origin+'/reviews')).status,200)
  mode='native'
  await sleep(550)
  for(const url of [review.origin+'/reviews',media.origin+'/gallery']) await assert.rejects(fetch(url))
})

test('新版原生素材接口保存和追加 PNG，仅使用空提示隔离库',async t=>{
  const {start}=await import('../server.mjs')
  const {randomUUID}=await import('node:crypto')
  const dir=mkdtempSync(join(process.cwd(),'.playdesk-test-'))
  const root=join(dir,'games')
  const model={id:'mock',name:'Mock',provider:'codex',levels:['high'],default:'high'}
  let jobs=0
  const app=await start({root,data:join(dir,'data'),models:[model],status:{},
    capture:async()=>null,run:()=>{jobs++;throw Error('不应启动生成')}})
  t.after(async()=>{await app.close();rmSync(dir,{recursive:true,force:true})})
  const post=async(path,body,extra={})=>{
    const r=await fetch(app.origin+'/api/'+path,{method:'POST',headers:{origin:app.origin,'x-playdesk':'1',...extra},body})
    assert.equal(r.status,200)
    return r.json()
  }
  const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')
  const {clip}=await post('clip',image,{'x-extension':'png'})
  assert.match(clip,/\.png$/)
  const row={model:'mock',effort:'high',text:'',filename:'示例.png',clip}
  const {ids:[id]}=await post('batch',JSON.stringify({token:randomUUID(),rows:[row]}))
  await post(id+'/chat',JSON.stringify({model:'mock',effort:'high',text:'',videos:[{clip,filename:'追加.png'}]}))
  const base=app.origin+'/api/materials/'+id+'/0/'
  const {items}=await(await fetch(base+'manifest')).json()
  assert.deepEqual(items.map(i=>i.slot),['main','m1-1'])
  for(const item of items) assert.deepEqual(Buffer.from(await(await fetch(base+item.slot)).arrayBuffer()),image)
  assert.equal(jobs,0)
})
