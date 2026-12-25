import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, linkSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { companion } from '../review-server.mjs'
import { openReviews, projectList } from '../reviews.mjs'
import { cli } from '../cli.mjs'
import { start } from '../server.mjs'
import { claudeModels } from '../claude.mjs'
import { tagStore, tagFile } from '../tags.mjs'
import { companionOrigin } from '../public/reviews.js'

test('伴生页面沿用主站协议和主机，只允许本机或局域网以 HTTP 连接', () => {
  assert.equal(companionOrigin('reviews', 'http://127.0.0.1:4317'), 'http://127.0.0.1:4318')
  assert.equal(companionOrigin('media', 'http://192.168.20.5:4317'), 'http://192.168.20.5:4319')
  assert.equal(companionOrigin('meta', 'https://desk.example:4317'), 'https://desk.example:4321')
  assert.throws(() => companionOrigin('media', 'http://desk.example:4317'))
  assert.throws(() => companionOrigin('unknown', 'http://127.0.0.1:4317'))
})

async function fixture(t) {
  const dir = mkdtempSync(join(process.cwd(),'.playdesk-test-'))
  const root = join(dir,'games')
  const projects = ['0022','0024','0025','0026'].map(id => ({
    id, version:1, ready:true, status:id === '0025' ? 'working' : 'ready', tags:['实验'], batchFirst:id === '0026' ? id : '0022',
    model:'mock', effort:'high', autoTags:['模型:mock'], text:'**原句**', session:'PRIVATE', batch:'PRIVATE',
  }))
  for (const p of projects) {
    const cwd = join(root,p.id)
    mkdirSync(cwd, { recursive:true })
    writeFileSync(join(cwd,'index.html'), '<button onclick="this.textContent=123">test</button>')
    writeFileSync(join(cwd,'settings.json'), 'PRIVATE')
    writeFileSync(join(cwd,'reference.mp4'), 'PRIVATE')
    symlinkSync(join(root,'0022'),join(cwd,'alias'))
    linkSync(join(cwd,'settings.json'),join(cwd,'other.json'))
  }
  const app = await companion({dir, catalog: async () => ({root, projects})})
  t.after(async () => { await app.close(); rmSync(dir,{recursive:true,force:true}) })
  const api = (data,suffix='', origin=app.origin) => fetch(app.origin+'/api/reviews'+suffix,
    data ? {method:'POST',headers:{Origin:origin,'x-playdesk':'1'},body:JSON.stringify(data)} : {})
  return { ...app, projects, dir, api }
}
const sample = { id:'0022', version:1, reviewer:'jieyu', kind:'comment', comment:'模拟', token:'1'.repeat(32) }
test('仅提供就绪版和评价，隔离预览，拒绝越界、跨源和版本变动', async t => {
  const { api, origin, projects } = await fixture(t)
  const result = await (await api()).json()
  assert.equal(result.games.length,3)
  assert.ok(!JSON.stringify(result).includes('PRIVATE'))
  assert.equal((await api(sample,'','https://example.org')).status,403)
  assert.equal((await fetch(origin+'/api/state')).status,404)
  assert.equal((await api(sample,'/../batch')).status,404)
  assert.equal((await api({...sample,id:'0025'},'/play')).status,400)
  const preview = (await (await api(sample,'/play')).json()).origin
  assert.notEqual(origin,preview)
  assert.equal((await fetch(preview)).status,200)
  for (const path of ['/alias/index.html','/settings.json','/reference.mp4','/other.json','/.env','/%2e%2e%2fsecret','/api/reviews'])
    assert.equal((await fetch(preview+path)).status,404)
  projects[0].version++
  assert.equal((await fetch(preview)).status,404)
  assert.equal((await api(sample)).status,400)
})
test('窄屏公开默认，盲玩、切换、连续评论、刷新', async t => {
  const { origin } = await fixture(t)
  const browser = await chromium.launch({ channel:'chrome', headless:true, args:['--mute-audio'] })
  t.after(() => browser.close())
  const page = await browser.newPage({viewport:{width:390,height:844}})
  page.setDefaultTimeout(4500)
  const errors = []
  page.on('pageerror',e=>errors.push(e.message))
  await page.goto(origin+'/reviews?batch=0022')
  await page.waitForSelector('iframe')
  assert.ok(await page.evaluate(()=>document.body.scrollWidth <= innerWidth))
  assert.match(await page.innerText('body'),/mock/)
  assert.equal(await page.innerText('#prompt strong'),'原句')
  await page.check('#blind')
  assert.ok(!(await page.locator('body').innerText()).includes('mock'))
  assert.equal(await page.locator('#score').count(),0)
  const button = page.frameLocator('iframe').locator('button')
  await button.click()
  assert.equal(await button.innerText(),'123')
  await page.selectOption('#who','jieyu')
  await page.fill('#comment','第一条')
  await page.click('#next')
  assert.equal(await page.inputValue('#comment'),'')
  await page.click('#prev')
  assert.equal(await page.inputValue('#comment'),'第一条')
  await page.click('#save')
  await page.waitForSelector('#notice:text("已保存")')
  await page.reload()
  await page.waitForSelector('#saved:text("已保存")')
  assert.equal(await page.inputValue('#comment'),'')
  await page.uncheck('#blind')
  await page.fill('#comment','<b>模拟</b>')
  await page.click('#save')
  await page.waitForSelector('#feedback p:text("模拟")')
  assert.match(await page.innerText('#feedback'),/第一条/)
  assert.equal(await page.locator('#feedback b').count(),0)
  await page.check('#todo')
  assert.equal(await page.innerText('#heading'),'#0024 · v1')
  await page.click('#compare')
  assert.equal(await page.locator('.compareRow').count(),1)
  assert.deepEqual(errors,[])
})

test('旧服务保留批次首编号，标签库只读，未就绪的首款不展示', async t => {
  const { dir,projects } = await fixture(t)
  const labels = tagStore(tagFile(dir))
  labels.init('0022',['对照'], 'batch-X')
  labels.init('0024',['对照'], 'batch-X')
  labels.close()
  projects[0].status = 'working'
  const rows = projectList({ projects:[...projects].reverse().map(({batchFirst,batch,tags,...p}) => p) },dir)
  assert.equal(rows.find(p=>p.id==='0024').batchFirst,'0022')
  assert.deepEqual(rows.find(p=>p.id==='0024').tags,['对照'])
})

test('统计按人、版本、分组独立，校验分数与冲突，CLI 与网页互读', async t => {
  const { api, dir, projects } = await fixture(t)
  const run = (args, value) => cli(['reviews',...args.split(' ')], {
    dir, stdin:[JSON.stringify(value)], api:async path => {
      assert.equal(path,'state')
      return { local:true, tagAPI:true, projects }
    },
  })
  assert.equal((await run('list')).count,0)
  const old = openReviews(dir)
  old.save({id:'0022',version:1,reviewer:'jieyu',score:0,comment:'旧记录',revision:0},projects[0])
  old.close()
  for (const reviewer of ['__proto__','guest','unknown'])
    assert.equal((await api({...sample,reviewer})).status,400)
  assert.equal((await api(sample)).status,200)
  assert.equal((await api(sample)).status,200)
  assert.equal((await api({...sample,comment:'冲突'})).status,400)
  await assert.rejects(run('save',{...sample,score:100}),/关闭/)
  await run('save',{...sample,token:undefined,reviewer:'member3',comment:'=1+2'})
  await run('rename member3 代号三')
  const play = {id:'0022',version:1,reviewer:'jieyu',kind:'play',durationMs:750,reason:'idle',started:Date.now(),token:'a'.repeat(32)}
  for (const durationMs of [-1,null,1.3]) assert.equal((await api({...play,durationMs})).status,400)
  assert.equal((await api(play)).status,200)
  assert.equal((await api(play)).status,200)
  const list = await run('list --batch 0022 --tag 实验 --reviewer jieyu')
  assert.equal(list.count,3)
  assert.equal(list.games.length,2)
  const g = (await (await api()).json()).games[0]
  assert.equal(g.stats.internal.comments,3)
  assert.equal(g.stats.internal.durationMs,750)
  assert.equal(g.reviews.find(r=>r.reviewer==='member3').name,'代号三')
  assert.deepEqual(g.stats,list.games[0].stats)
  assert.ok((await run('export --format csv')).includes("'=1+2"))
  assert.equal((await run('export --format json')).count,4)
  projects[0].version = 2
  assert.equal((await run('list --current')).count,0)
  assert.equal((await run('get 0022 --version 1')).count,4)
  await run('save',{...sample,token:undefined,version:2})
  assert.equal((await run('list')).count,5)
  const next = (await (await api()).json()).games[0]
  assert.equal(next.stats.internal.comments,1)
  assert.equal(next.history.length,4)
  const check = openReviews(dir,true)
  assert.equal(check.list()[0].score,0)
  check.close()
})

test('两个浏览器独立匿名 ID，切换身份及自选分组', async t => {
  const { origin,api } = await fixture(t)
  const browser = await chromium.launch({channel:'chrome',headless:true,args:['--mute-audio']})
  t.after(()=>browser.close())
  for (const nick of ['测试甲','测试乙']) {
    const page = await browser.newPage()
    page.setDefaultTimeout(5000)
    await page.goto(origin+'/reviews?batch=')
    await page.waitForSelector('iframe')
    await page.selectOption('#who',{label:'其他试玩'})
    await page.fill('#nick',nick)
    await page.fill('#comment','模拟评论')
    await page.click('#save')
    await page.waitForSelector('#notice:text("已保存")')
    await page.reload()
    await page.waitForSelector('#saved:text("已保存")')
    assert.equal(await page.inputValue('#nick'),nick)
    await page.selectOption('#who','tanhui')
    assert.equal(await page.inputValue('#comment'),'')
    await page.click('#compare')
    await page.check('[aria-label="勾选 0022"]')
    await page.check('[aria-label="勾选 0026"]')
    await page.click('#apply')
    await page.click('#next')
    assert.equal(await page.innerText('#heading'),'#0026 · v1')
    await page.uncheck('#blind')
    await page.selectOption('#tag','实验')
    assert.equal(await page.innerText('#position'),'1 / 3 · #0022')
  }
  const g = (await (await api()).json()).games[0]
  assert.equal(g.reviews.length,2)
  assert.equal(g.stats.people.filter(p=>!p.internal).length,2)
  assert.notEqual(g.reviews[0].reviewer,g.reviews[1].reviewer)
})

test('主站正式路由读取同库并保持原作品、收藏、标签、试玩状态不变',async t=>{
  const { dir, api, projects } = await fixture(t)
  await api(sample)
  const tagsPath = tagFile(dir)
  const labels = tagStore(tagsPath)
  labels.init('0022',['测试标签'],'batch')
  labels.close()
  const app = await start({
    data:join(dir,'data'),root:join(dir,'games'),tagsPath,models:claudeModels,
    status:{claude:true},run:()=>assert.fail(),capture:async()=>null,
  })
  t.after(()=>app.close())
  const p = {...projects[0],model:claudeModels[0].id,provider:'claude',session:null,text:'mock',messages:[],favorite:true,played:false}
  app.desk.records.set(p.id,p)
  const before = structuredClone(p)
  const url = app.origin+'/api/reviews'
  const game = (await (await fetch(url)).json()).games[0]
  assert.deepEqual(game.tags,['测试标签'])
  assert.equal(game.reviews[0].comment,'模拟')
  const post = (suffix, body) => fetch(url+suffix,{method:'POST',headers:{Origin:app.origin,'x-playdesk':'1'},body:JSON.stringify(body)})
  assert.equal((await post('/play',sample)).status,200)
  assert.equal((await post('',{...sample,token:'2'.repeat(32)})).status,200)
  assert.equal((await (await api()).json()).games[0].stats.internal.comments,2)
  assert.deepEqual(p,before)
  assert.equal((await fetch(app.origin+'/reviews')).status,200)
  assert.equal((await (await fetch(app.origin+'/api/state')).json()).reviewAPI,true)
  const db = openReviews(dir,true)
  assert.equal(db.timeline().length,2)
  db.close()
  const browser = await chromium.launch({channel:'chrome',headless:true,args:['--mute-audio']})
  t.after(()=>browser.close())
  const page = await browser.newPage({viewport:{width:390,height:844}})
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror',e=>errors.push(e.message))
  await page.goto(app.origin)
  await page.waitForSelector('#reviewLink')
  await page.selectOption('#tagFilter',JSON.stringify(['tags','测试标签']))
  assert.equal(await page.getAttribute('#reviewLink','href'),'/reviews?ids=0022')
  const [review] = await Promise.all([page.context().waitForEvent('page'),page.click('#reviewLink')])
  review.setDefaultTimeout(5000)
  await review.waitForSelector('iframe')
  await review.selectOption('#who','jieyu')
  await review.fill('#comment','第三条')
  await api({...sample,token:'3'.repeat(32)})
  await review.click('#save')
  await review.waitForSelector('#notice:text("已保存")')
  await review.reload()
  await review.waitForSelector('#feedback p:nth-of-type(4)')
  assert.equal(await review.locator('#feedback p').count(),4)
  assert.deepEqual(p,before)
  assert.deepEqual(errors,[])
})

test('评价预览仅放行前端 config.js / config.mjs，敏感前缀和构建配置仍不可读', async t => {
  const { dir, api } = await fixture(t)
  const game = join(dir, 'games', sample.id)
  const { origin } = await (await api(sample, '/play')).json()
  mkdirSync(join(game, 'js'))
  for (const path of ['config.js', 'js/config.mjs']) {
    writeFileSync(join(game, path), 'export default {}')
    const res = await fetch(origin + '/' + path)
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type'), /javascript/)
  }
  for (const path of ['config.json', 'config.local.js', 'vite.config.js', 'js/app.config.mjs',
    'secrets1.js', 'credentials_data.json', 'tokens.js', 'AUTHdata.js', 'settings2.js', 'sessionStore.js',
    'accounts.json', 'privateKey.mjs']) {
    writeFileSync(join(game, path), 'hidden')
    assert.equal((await fetch(origin + '/' + path)).status, 404, path)
  }
})
