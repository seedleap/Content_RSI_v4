import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {chromium} from 'playwright-core'
import {start} from '../server.mjs'
import {claudeModels} from '../claude.mjs'
import {InputNotReady} from '../recovery.mjs'
import {recoveryInfo,reviewCatalog} from '../public/reviews.js'
import {projectList} from '../reviews.mjs'

test('旧目录原因与新版错误均脱敏，进行中的恢复不显示终局错误',()=>{
  const access={id:'0075',status:'error',problem:'Claude 出现验证或访问限制 PRIVATE'}
  assert.doesNotMatch(JSON.stringify(reviewCatalog([access])),/PRIVATE/)
  assert.match(recoveryInfo({status:'error',reason:'服务报告验证或访问限制'}).hint,/操作者/)
  assert.match(recoveryInfo({status:'queued',recovery:{phase:'waiting',attempts:1}}).label,/自动恢复中/)
  assert.match(recoveryInfo({status:'working',recovery:{phase:'checking',checks:1}}).hint,/不会重发/)
  assert.match(recoveryInfo({status:'error',problem:'等待 Claude 输入框超时，未发送任务。',recovery:{attempts:3}}).hint,/用完/)
  const stale={status:'queued',problem:'输入框超时，尚未发送，等待核对原会话。'}
  assert.equal(recoveryInfo(stale).label,'排队中')
  assert.equal(reviewCatalog([{...stale,recovery:{phase:'waiting',attempts:1}}],false)[0].guidance.label,'排队中')
  const state={tagAPI:true,projects:[{...stale,recovery:{phase:'checking',checks:1}}]}
  assert.equal(reviewCatalog(projectList(state))[0].guidance.label,'排队中')
  assert.equal(reviewCatalog(projectList({...state,recoveryAPI:true}))[0].guidance.label,'核对中')
  assert.match(recoveryInfo({status:'halted',recovery:{phase:'waiting',attemptedSend:false}}).hint,/已停止，尚未发送/)
  assert.match(recoveryInfo({status:'error',problem:'Claude 服务报告速率限制',recovery:{checks:3}}).hint,/速率受限/)
})

test('工作台与评价页显示待处理原因，不触发继续、试玩或制作',async t=>{
  const dir=mkdtempSync(join(process.cwd(),'.playdesk-test-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const app=await start({root:join(dir,'games'),data:join(dir,'data'),models:claudeModels,status:{claude:true},run:()=>assert.fail()})
  t.after(()=>app.close())
  const p={id:'0075',model:claudeModels[0].id,provider:'claude',effort:'high',status:'error',version:0,
    text:'模拟',messages:[],ready:false,problem:'Claude 出现验证或访问限制，已停止本轮。请检查本机服务。'}
  app.desk.records.set(p.id,p)
  const browser=await chromium.launch({channel:'chrome',headless:true,args:['--mute-audio','--disable-background-networking']})
  t.after(()=>browser.close())
  const page=await browser.newPage()
  page.setDefaultTimeout(5000)
  const errors=[],posts=[]
  page.on('pageerror',e=>errors.push(e.message))
  page.on('request',r=>{ if(r.method()==='POST') posts.push(new URL(r.url()).pathname) })
  await page.goto(app.origin)
  await page.locator('[data-id="0075"] .recoveryHint').waitFor()
  await page.click('[data-id="0075"] .cardTitle')
  await page.locator('#jobline:text("核对原会话")').waitFor()
  assert.equal(await page.locator('[data-act="resume"]').count(),0)
  await page.goto(app.origin+'/reviews?id=0075')
  await page.waitForSelector('#stage .waiting')
  assert.match(await page.innerText('#stage'),/验证或访问限制.*操作者/)
  assert.equal(await page.locator('#stage iframe').count(),0)
  assert.deepEqual(posts,[])
  assert.deepEqual(errors,[])
})

test('模拟新建杰宇批次显示受理、恢复及停止入口，退避中不提供重复发送',async t=>{
  const dir=mkdtempSync(join(process.cwd(),'.playdesk-test-'))
  const calls=[]
  const app=await start({root:join(dir,'games'),data:join(dir,'data'),models:claudeModels,
    status:{claude:true},async run(job){
      calls.push(job.prompt)
      job.saveSession({slotId:'mock',sessionId:'mock',established:false})
      throw new InputNotReady()
    }})
  t.after(async()=>{await app.close();rmSync(dir,{recursive:true,force:true})})
  const browser=await chromium.launch({channel:'chrome',headless:true,args:['--mute-audio','--disable-background-networking']})
  t.after(()=>browser.close())
  const page=await browser.newPage()
  page.setDefaultTimeout(5000)
  const posts=[]
  page.on('request',r=>{if(r.method()==='POST') posts.push(new URL(r.url()).pathname)})
  await page.goto(app.origin)
  await page.locator('#rows textarea').first().fill('测试输入')
  await page.fill('#batchTags','实验，杰宇')
  await page.click('#submit')
  await page.waitForSelector('#toast:text("已提交 1 款游戏")')
  const card=page.locator('.card[data-id="0001"]')
  await card.locator('.status:text("自动恢复中")').waitFor()
  assert.equal(await card.locator('.liveText').innerText(),'自动恢复中')
  assert.doesNotMatch(await card.innerText(),/等待空闲/)
  assert.match(await card.innerText(),/尚未发送/)
  await card.locator('.cardTitle').click()
  await page.waitForSelector('#jobline:has-text("自动恢复中")')
  assert.ok(await page.isVisible('#jobline [data-act="stop"]'))
  assert.ok(await page.isDisabled('#send'))
  assert.equal(await page.locator('[data-act="resume"]').count(),0)
  await page.goto(app.origin+'/reviews?id=0001')
  await page.waitForSelector('#stage .waiting:has-text("自动恢复中")')
  assert.deepEqual(calls,['测试输入'])
  assert.deepEqual(posts,['/api/batch'])
})

test('同一阶段贯穿进度条、徽标、详情及评价页，旧服务不显示恢复',async t=>{
  const dir=mkdtempSync(join(process.cwd(),'.playdesk-test-'))
  const app=await start({root:join(dir,'games'),data:join(dir,'data'),models:claudeModels,
    status:{claude:true},run:()=>assert.fail()})
  t.after(async()=>{await app.close();rmSync(dir,{recursive:true,force:true})})
  const cases=[
    ['0001','queued','busy','排队中',/等待空闲槽位/],
    ['0002','working','retrying','自动恢复中',/自动恢复中/],
    ['0003','working','checking','核对中',/核对中/],
    ['0004','stopping','stopped','停止中',/停止中/],
    ['0005','error','stopped','需处理',/已用完 3 次只读核对机会/,'Claude 事件连接已中断，已用完原运行核对次数。'],
    ['0006','queued','waiting','自动恢复中',/自动恢复中/],
  ]
  for (const [id,status,phase,,,problem=''] of cases) {
    app.desk.records.set(id,{id,status,problem,model:claudeModels[0].id,provider:'claude',effort:'high',
      ready:false,version:0,text:'模拟',messages:[],pending:{recovery:{phase,attempts:1,
        checks:id==='0005'?3:1,attemptedSend:phase==='checking'||id==='0005'}}})
  }
  const browser=await chromium.launch({channel:'chrome',headless:true,args:['--mute-audio','--disable-background-networking']})
  t.after(()=>browser.close())
  const page=await browser.newPage()
  page.setDefaultTimeout(5000)
  const posts=[]
  page.on('request',r=>{if(r.method()==='POST') posts.push(new URL(r.url()).pathname)})
  await page.goto(app.origin)
  for (const [id,status,phase,label,expected] of cases) {
    const card=page.locator('.card[data-id="'+id+'"]')
    assert.equal(await card.locator('.status').innerText(),label)
    assert.match(await card.innerText(),expected)
    if (status!=='error') assert.match(await card.locator('.liveText').innerText(),expected)
    if (phase!=='busy') assert.doesNotMatch(await card.innerText(),/等待空闲|正在生成中/)
    await card.locator('.cardTitle').click()
    await page.locator('#jobline').getByText(label,{exact:true}).waitFor()
    assert.equal(await page.innerText('#pstatus'),label)
    if (status==='stopping') assert.equal(await page.locator('#jobline button').count(),0)
    if (phase==='checking') assert.match(await page.innerText('#messages'),/不会重发/)
    await page.click('#back')
  }
  await page.goto(app.origin+'/reviews?id=0001')
  for (const [id,,,label,expected] of cases) {
    const item=page.locator('#inventory [data-id="'+id+'"]')
    await item.click()
    assert.equal(await page.innerText('#progress'),label)
    assert.equal(await page.innerText('#stage strong'),'#'+id+' · '+label)
    assert.equal(await item.innerText(),'#'+id+' '+label)
    if (id!=='0001') assert.match(await page.innerText('#stage'),expected)
  }
  await page.route(app.origin+'/api/state',async route=>{
    const response=await route.fetch()
    const {recoveryAPI,...legacy}=await response.json()
    await route.fulfill({response,json:legacy})
  })
  await page.goto(app.origin)
  assert.doesNotMatch(await page.innerText('.card[data-id="0006"]'),/自动恢复中/)
  assert.deepEqual(posts,[])
})
