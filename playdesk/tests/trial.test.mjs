import http from 'node:http'
import { listen } from '../network.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { companion } from '../review-server.mjs'
import { start } from '../server.mjs'
import { tagFile } from '../tags.mjs'
import { claudeModels } from '../claude.mjs'

async function fixture(t,compat=false) {
  const dir = mkdtempSync(join(process.cwd(),'.playdesk-test-'))
  const root = join(dir,'games')
  const app = await start({root,data:join(dir,'data'),tagsPath:tagFile(dir),models:claudeModels,
    status:{claude:true},run:()=>assert.fail(),capture:async()=>null})
  const projects = ['0001','0002','0003'].map((id,i)=>({
    id,version:1,ready:true,status:'ready',model:claudeModels[0].id,provider:'claude',messages:[],
    text:'测试',effort:'high',tags:[],autoTags:[],batchFirst:i===2?'0003':'0001',
  }))
  const source = '<!doctype html><button>模拟试玩</button>'
  for (const p of projects) {
    app.desk.records.set(p.id,p)
    mkdirSync(join(root,p.id))
    writeFileSync(join(root,p.id,'index.html'),source)
  }
  // Model the legacy static routes on real ephemeral loopback ports to exercise CSP and frame ancestry.
  const legacy = http.createServer(async(req,res)=>{
    const path = req.url.split('?')[0]
    res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; frame-src http://127.0.0.1:*; frame-ancestors 'none'")
    if (path==='/api/events') return res.writeHead(200,{'Content-Type':'text/event-stream'}).write('data: []\n\n')
    const resources = {
      '/app.js':['app.js','text/javascript'], '/reviews':['reviews.html','text/html'],
      '/reviews.js':['reviews.js','text/javascript'], '/reviews.css':['reviews.css','text/css']
    }
    if (Object.hasOwn(resources,path)) {
      const [file,mime] = resources[path]
      return res.writeHead(200,{'Content-Type':mime+'; charset=utf-8'}).end(
        readFileSync('public/'+file,'utf8')
          .replace("location.port==='4317'","location.port==='"+new URL(desk).port+"'")
          .replace("reviews: '4318'", "reviews: '"+new URL(helper.origin).port+"'"))
    }
    const response = await fetch(app.origin+req.url,{method:req.method,
      headers:{origin:app.origin,'x-playdesk':'1'},body:req.method==='POST'?'{}':undefined})
    res.writeHead(response.status,{'Content-Type':response.headers.get('content-type') || 'text/plain'})
    if (path==='/api/state') return res.end(JSON.stringify({...await response.json(),activityAPI:false,materialAPI:false}))
    res.end(Buffer.from(await response.arrayBuffer()))
  })
  const desk = compat ? await listen(legacy) : app.origin
  const helper = await companion({dir,catalog:async()=>({root,projects}),deskPort:new URL(desk).port})
  const browser = await chromium.launch({channel:'chrome',headless:true,args:['--mute-audio']})
  const page = await browser.newPage()
  const errors = []
  page.on('pageerror',e=>errors.push(e.message))
  page.setDefaultTimeout(6000)
  t.after(async()=>{
    await browser.close()
    if (compat) { legacy.close(); legacy.closeAllConnections() }
    await helper.close()
    await app.close()
    assert.equal(readFileSync(join(root,'0001','index.html'),'utf8'),source)
    rmSync(dir,{recursive:true,force:true})
    assert.deepEqual(errors,[])
  })
  const rows = async()=> (await (await fetch(helper.origin+'/api/reviews')).json()).games.flatMap(g=>g.reviews)
  return {page,rows,desk,origin:helper.origin,projects,emit:app.desk.changed}
}

test('真实输入启动，悬停和脚本不计，持续按住，5 秒空闲截断，下一次另起，离线补传',async t=>{
  const {page,origin,rows} = await fixture(t)
  await page.goto(origin+'/reviews?id=0002')
  const button = page.frameLocator('#stage iframe').locator('button')
  await button.waitFor()
  assert.equal(await page.inputValue('#batch'),'0001')
  await button.hover()
  await button.evaluate(b=>{
    b.click()
    window.dispatchEvent(new KeyboardEvent('keydown',{code:'KeyA'}))
    window.dispatchEvent(new PointerEvent('pointerdown'))
    parent.postMessage({action:'input',instance:'wrong',held:true},'*')
  })
  await page.click('#reload')
  await button.waitFor()
  assert.equal((await rows()).length,0)
  await page.selectOption('#who','member3')
  await button.click()
  await page.keyboard.down('a')
  await page.waitForTimeout(5250)
  assert.equal((await rows()).length,0)
  await page.keyboard.up('a')
  await page.waitForFunction(()=>document.querySelector('#timing').textContent.includes('1 段'),null,{timeout:7500})
  const [first] = await rows()
  console.log('长按约 5250 ms，静置后记录',first.durationMs,'ms')
  assert.ok(first.durationMs>=5100 && first.durationMs<6700)
  assert.equal(first.reason,'idle')
  assert.equal(first.reviewer,'member3')
  assert.equal(first.id,'0002')
  await button.click()
  await page.context().setOffline(true)
  await page.click('#full')
  await page.waitForFunction(()=>Object.keys(localStorage).some(k=>k.startsWith('playdesk.exit.')))
  assert.equal((await rows()).length,1)
  await page.context().setOffline(false)
  await page.waitForFunction(()=>!Object.keys(localStorage).some(k=>k.startsWith('playdesk.exit.')))
  assert.equal((await rows()).length,2)
  await page.click('#next')
  await button.click()
  await page.waitForSelector('#timing.active')
  await page.reload()
  await button.waitFor()
  assert.equal((await rows()).length,3)
  assert.ok((await rows()).some(row=>row.id==='0001'))
})

test('旧工作台与辅助端跨端口接入，主站返回写入，评价页回读，来源隔离',async t=>{
  const {page,desk,rows,origin} = await fixture(t,true)
  await page.goto(desk)
  await page.click('#playall')
  const game = page.frameLocator('#screen iframe').locator('button')
  await game.waitFor()
  assert.match(await page.getAttribute('#screen iframe','src'),/trial=/)
  await page.selectOption('[aria-label=试玩身份]','jieyu')
  await game.click()
  const saved = page.waitForResponse(r=>r.request().method()==='POST' && r.url()===origin+'/api/reviews')
  await page.click('#back')
  await saved
  await page.waitForFunction(()=>!Object.keys(localStorage).some(k=>k.startsWith('playdesk.exit.')))
  const [segment] = await rows()
  assert.equal(segment.reviewer,'jieyu')
  assert.equal((await rows()).length,1)
  await page.goto(desk+'/reviews?id='+segment.id)
  const ui = page.frameLocator('#reviewCompanion')
  await ui.frameLocator('#stage iframe').locator('button').waitFor()
  assert.equal(await ui.locator('#who').inputValue(),'jieyu')
  assert.match(await ui.locator('#timing').innerText(),/1 段/)
  await ui.locator('#comment').fill('另一端回读')
  await ui.locator('#save').click()
  await ui.locator('#notice:text("已保存")').waitFor()
  assert.equal((await rows()).length,2)
  const response = await fetch(origin+'/trial/bridge.html')
  assert.ok(response.headers.get('content-security-policy').includes('frame-ancestors '+desk))
})

test('原生工作台与评价同库，长拖动跨 5 秒、切换、关闭和新版本隔离',async t=>{
  const {page,desk,rows} = await fixture(t)
  await page.goto(desk)
  await page.click('#playall')
  const game = page.frameLocator('#screen iframe').locator('button')
  await game.waitFor()
  assert.equal(await page.locator('iframe[src*="bridge.html"]').count(),0)
  await page.selectOption('[aria-label=试玩身份]','tanhui')
  await game.hover()
  await page.mouse.down()
  await page.waitForTimeout(5100)
  assert.equal((await rows()).length,0)
  await page.mouse.up()
  const before = await page.innerText('#number')
  const posted = () => page.waitForResponse(r=>r.request().method()==='POST' && r.url()===desk+'/api/reviews')
  const save = posted()
  await page.click('#next')
  await save
  const [segment] = await rows()
  assert.equal(segment.id,before)
  assert.equal(segment.reviewer,'tanhui')
  assert.ok(segment.durationMs>=5000)
  await game.waitFor()
  const after = await page.innerText('#number')
  assert.notEqual(before,after)
  await game.click()
  const next = posted()
  await page.click('#reload')
  await next
  assert.equal((await rows()).find(r=>r.id===after).version,1)
  await page.goto(desk+'/reviews?id='+before)
  await page.waitForSelector('#timing')
  assert.match(await page.innerText('#timing'),/1 段/)
  await page.frameLocator('#stage iframe').locator('button').click()
  await page.waitForSelector('#timing.active')
  await page.close()
  for(let i=0;i<25 && (await rows()).length!==3;i++) await new Promise(resolve=>setTimeout(resolve,80))
  assert.equal((await rows()).length,3)
})

test('旧服务合集不丢在制编号，指定目标等待就绪，自动更新保留进度与草稿',async t=>{
  const {page,desk,origin,projects,rows}=await fixture(t,true)
  const [one,two,three]=projects
  Object.assign(two,{status:'working',version:0,ready:false})
  Object.assign(three,{status:'error',ready:false,problem:'服务出现验证或访问限制 PRIVATE'})
  const plays=[]
  page.on('request',r=>{if(r.url().endsWith('/api/reviews/play')) plays.push(r.postDataJSON().id)})
  await page.route(origin+'/api/reviews',async route=>{
    if (route.request().method()!=='GET') return route.continue()
    const response=await route.fetch()
    const {catalog,...legacy}=await response.json()
    return route.fulfill({response,json:legacy})
  })
  await page.goto(desk+'/reviews?ids=0002,0003,0001&Id=0001&id=0002')
  const ui=page.frameLocator('#reviewCompanion')
  const stage=ui.locator('#stage')
  await stage.locator('.waiting').waitFor()
  assert.match(await stage.innerText(),/0002.*制作中/)
  assert.equal(await ui.locator('#inventory button').count(),3)
  assert.equal(await ui.locator('#save').isEnabled(),false)
  assert.equal(await ui.locator('#stage iframe').count(),0)
  await ui.locator('[data-id="0003"]').click()
  assert.match(await stage.innerText(),/验证或访问限制/)
  assert.doesNotMatch(await stage.innerText(),/PRIVATE/)
  await ui.locator('[data-id="0002"]').click()
  assert.deepEqual(plays,[])
  Object.assign(two,{status:'ready',version:1,ready:true})
  const game=ui.frameLocator('#stage iframe').locator('button')
  await game.waitFor({timeout:12500})
  await game.evaluate(el=>el.textContent='保留进度')
  const draft=ui.locator('#comment')
  await draft.fill('未发出的草稿')
  const poll=()=>draft.evaluate(el=>el.ownerDocument.dispatchEvent(new Event('visibilitychange')))
  Object.assign(three,{status:'ready',ready:true})
  await poll()
  await ui.locator('[data-id="0003"].ready').waitFor()
  assert.equal(await draft.evaluate(el=>el===el.ownerDocument.activeElement),true)
  assert.equal(await game.innerText(),'保留进度')
  two.status='working'
  await poll()
  await ui.locator('#update').waitFor()
  assert.equal(await ui.locator('#save').isEnabled(),false)
  Object.assign(two,{status:'ready',version:2})
  await poll()
  await ui.locator('#adopt').waitFor()
  assert.equal(await draft.inputValue(),'未发出的草稿')
  assert.equal(await game.innerText(),'保留进度')
  assert.deepEqual(plays,['0002'])
  await ui.locator('#adopt').click()
  await ui.locator('#previousDraft').waitFor()
  await game.waitFor()
  assert.equal(await draft.inputValue(),'')
  await ui.locator('#number').fill('9999')
  await ui.locator('#findGame button').click()
  assert.match(await stage.innerText(),/9999.*未找到/)
  assert.equal((await rows()).length,0)
  assert.equal(one.status,'ready')
})

test('原生状态、明确目标与端口失败，不能回落另一作品',async t=>{
  const {page,origin,projects}=await fixture(t)
  Object.assign(projects[2],{ready:false,status:'queued'})
  await page.goto(origin+'/reviews?id=0003')
  await page.waitForSelector('#stage .waiting')
  assert.match(await page.innerText('#stage'),/0003.*排队/)
  assert.equal(await page.inputValue('#batch'),'0003')
  assert.equal(await page.locator('#stage iframe').count(),0)
  await page.route(origin+'/api/reviews/play',r=>r.fulfill({json:{origin:'http://127.0.0.1:1'}}))
  await page.fill('#number','1')
  await page.click('#findGame button')
  await page.waitForSelector('#connection',{timeout:11000})
  assert.match(await page.innerText('#connection'),/端口 1/)
  assert.match(await page.innerText('#heading'),/0001/)
})

test('长拖拽和输入法跨两轮刷新，统计输入消息、请求与页面更新',async t=>{
  const {page,origin,rows,projects}=await fixture(t)
  Object.assign(projects[2],{ready:false,status:'working'})
  await page.addInitScript(()=>{
    window.inputs=0
    const post=MessagePort.prototype.postMessage
    MessagePort.prototype.postMessage=function(data,...args){
      if (data?.action==='input') inputs++
      return post.call(this,data,...args)
    }
  })
  let gets=0,plays=0
  page.on('request',r=>{
    if(r.url()===origin+'/api/reviews' && r.method()==='GET') gets++
    if(r.url()===origin+'/api/reviews/play') plays++
  })
  await page.goto(origin+'/reviews?id=0001')
  const b=page.frameLocator('#stage iframe').locator('button')
  await b.hover()
  const start=()=>page.evaluate(()=>{
    window.writes=0
    window.monitor ??= new MutationObserver(list=>writes+=list.length)
    for (const el of document.querySelectorAll('#inventory,.tools,#feedback,#scope,#fresh,#stage,#position'))
      monitor.observe(el,{subtree:true,childList:true,attributes:true,characterData:true})
  })
  await start()
  gets=0
  await page.mouse.down()
  const box=await b.boundingBox()
  await page.mouse.move(box.x+5,box.y+6,{steps:120})
  await page.waitForTimeout(16200)
  await page.mouse.up()
  await page.waitForTimeout(80)
  const drag={inputs:await b.evaluate(()=>inputs),gets,writes:await page.evaluate(()=>writes),reloads:plays-1}
  console.log('drag',drag)
  const edit=page.locator('#comment')
  await edit.fill('草稿中文测试')
  await edit.evaluate(el=>{
    el.setSelectionRange(2,4)
    el.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}))
  })
  await start()
  gets=0
  await page.waitForTimeout(16600)
  const ime={gets,writes:await page.evaluate(()=>writes),reloads:plays-1}
  console.log('IME',ime)
  assert.deepEqual(await edit.evaluate(el=>[el.value,el.selectionStart,el.selectionEnd,el===document.activeElement]),['草稿中文测试',2,4,true])
  assert.equal((await rows()).length,1)
  assert.ok((await rows())[0].durationMs>=16000)
  assert.deepEqual(drag,{inputs:2,gets:0,writes:0,reloads:0})
  assert.deepEqual(ime,{gets:0,writes:0,reloads:0})
  Object.assign(projects[2],{ready:true,status:'ready'})
  await edit.evaluate(el=>{
    el.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true}))
    el.blur()
  })
  await page.locator('#allGames').click()
  await page.locator('#inventory [data-id="0003"].ready').waitFor()
  assert.equal(gets,1)
  assert.equal(plays,1)
})

test('计时慢回执不占用评论通道，中文合成与下一条草稿不被迟到回包清空，失败可原标识重试',{timeout:15000},async t=>{
  const {page,origin,rows}=await fixture(t)
  const timing=Promise.withResolvers(), comment=Promise.withResolvers()
  const sent=[],priorities=[]
  await page.addInitScript(()=>{
    window.requests=[]
    const original=fetch
    window.fetch=(url,options)=>{
      if (url==='/api/reviews' && options?.body) requests.push(options.priority)
      return original(url,options)
    }
  })
  await page.route(origin+'/api/reviews',async route=>{
    const r=route.request()
    if (r.method()!=='POST') return route.continue()
    const data=r.postDataJSON()
    if (data.kind==='play') return timing.resolve(route)
    sent.push(data.token)
    if (sent.length===1) return comment.resolve(route)
    if (sent.length===2) return route.abort()
    await route.continue()
  })
  await page.goto(origin+'/reviews?id=0001')
  await page.frameLocator('#stage iframe').locator('button').click()
  const draft=page.locator('#comment')
  await draft.fill('第一条')
  await page.click('#save')
  const ack=await comment.promise
  await draft.fill('第二条评论')
  await draft.evaluate(el=>{
    el.setSelectionRange(1,3)
    el.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}))
  })
  await ack.continue()
  await page.waitForSelector('#saved:text("上一条已保存")')
  assert.equal((await rows()).length,1)
  await (await timing.promise).continue()
  await page.waitForFunction(()=>!Object.keys(localStorage).some(k=>k.startsWith('playdesk.exit.')))
  assert.deepEqual(await draft.evaluate(el=>[el.value,el.selectionStart,el.selectionEnd,el===document.activeElement]),['第二条评论',1,3,true])
  priorities.push(...await page.evaluate(()=>requests))
  assert.deepEqual(priorities,['low','high'])
  await draft.evaluate(el=>el.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true})))
  await page.click('#save')
  await page.waitForSelector('#saved:text("未确认")')
  assert.equal(await draft.inputValue(),'第二条评论')
  await page.click('#save')
  await page.waitForSelector('#feedback p:text("第二条评论")')
  assert.equal(sent[1],sent[2])
  assert.equal((await rows()).length,3)
})

test('在途刷新不能打断合成或替换画面，空闲合并，内容未变不写 DOM',{timeout:15000},async t=>{
  const {page,origin,projects}=await fixture(t)
  const late=Promise.withResolvers()
  await page.goto(origin+'/reviews?id=0001')
  await page.frameLocator('#stage iframe').locator('button').waitFor()
  await page.route(origin+'/api/reviews',route=>late.resolve(route),{times:1})
  projects[0].version=2
  await page.click('#refresh')
  const r=await late.promise
  const draft=page.locator('#comment')
  await draft.fill('还在输入')
  await draft.evaluate(el=>{
    window.beforeFrame=document.querySelector('#stage iframe')
    el.setSelectionRange(1,2)
    el.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}))
  })
  await r.continue()
  await page.waitForTimeout(250)
  assert.equal(await draft.isEditable(),true)
  assert.equal(await page.isVisible('#update'),false)
  await draft.evaluate(el=>{
    el.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true}))
    el.blur()
  })
  await page.waitForSelector('#adopt')
  assert.equal(await draft.inputValue(),'还在输入')
  assert.ok(await page.evaluate(()=>window.beforeFrame===document.querySelector('#stage iframe')))
  await page.evaluate(()=>{
    window.writes=0
    new MutationObserver(m=>writes+=m.length).observe(document.body,{childList:true,subtree:true,attributes:true})
  })
  await Promise.all([page.waitForResponse(origin+'/api/reviews'),page.click('#refresh')])
  await page.waitForTimeout(100)
  assert.equal(await page.evaluate(()=>writes),0)
})

test('主站 SSE 跳过无关作品，持续操作时合并本作更新',async t=>{
  const {page,desk,emit}=await fixture(t)
  await page.goto(desk)
  await page.click('[data-id="0001"] .actions [data-act="play"]')
  const button=page.frameLocator('#screen iframe').locator('button')
  await button.hover()
  await page.waitForTimeout(1000)
  const reads=[]
  page.on('request',r=>{
    if (r.method()==='GET' && r.url().startsWith(desk+'/api/')) reads.push(new URL(r.url()).pathname)
  })
  emit('0002')
  await page.waitForTimeout(900)
  assert.deepEqual(reads,[])
  await page.mouse.down()
  for(let n=0;n<6;n++){ emit('0001'); await page.waitForTimeout(220) }
  assert.deepEqual(reads,[])
  await page.mouse.up()
  await page.click('#question')
  await page.waitForTimeout(1200)
  assert.deepEqual(reads,['/api/0001'])
})

test('实际静音媒体播放时合并刷新，密集滚轮仅发送首尾采样',{timeout:15000},async t=>{
  const {page,origin,rows}=await fixture(t)
  await page.addInitScript(()=>{
    window.counts={wheel:0,events:0}
    addEventListener('wheel',()=>counts.wheel++,{passive:true})
    const post=MessagePort.prototype.postMessage
    MessagePort.prototype.postMessage=function(data,...args){
      if(data?.action==='input') counts.events++
      return post.call(this,data,...args)
    }
  })
  await page.goto(origin+'/reviews?id=0001')
  const b=page.frameLocator('#stage iframe').locator('button')
  await b.waitFor()
  let gets=0
  page.on('request',r=>{if (r.method()==='GET' && r.url()===origin+'/api/reviews') gets++})
  await page.evaluate(async()=>{
    const video=document.createElement('video')
    video.id='demo'
    video.muted=true
    document.body.append(video)
    const canvas=document.createElement('canvas')
    video.srcObject=canvas.captureStream(2)
    canvas.getContext('2d').fillRect(0,0,20,20)
    await video.play()
    for(let i=0;i<4;i++) dispatchEvent(new Event('online'))
  })
  await page.waitForTimeout(500)
  assert.equal(gets,0)
  await Promise.all([page.waitForResponse(origin+'/api/reviews'),page.evaluate(()=>document.querySelector('#demo').pause())])
  assert.equal(gets,1)
  await b.hover()
  for(let i=0;i<30;i++) await page.mouse.wheel(0,i%2?1:-1)
  await page.waitForTimeout(250)
  const result=await b.evaluate(()=>counts)
  console.log('wheel',result,'media idle requests',gets)
  assert.ok(result.wheel>10 && result.events>0 && result.events<result.wheel)
  await page.waitForSelector('#timing.active')
  await page.waitForFunction(()=>document.querySelector('#timing').textContent.includes('1 段'),null,{timeout:7500})
  const [segment]=await rows()
  assert.equal(segment.reason,'idle')
  assert.ok(segment.durationMs>0 && segment.durationMs<3000)
})
