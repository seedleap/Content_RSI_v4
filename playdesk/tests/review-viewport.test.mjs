import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { companion } from '../review-server.mjs'
import { openReviews } from '../reviews.mjs'

const desktops = [[1280,720],[1366,768],[1440,900],[1920,1080]]

async function fixture(t) {
  const dir = mkdtempSync(join(process.cwd(), '.playdesk-test-'))
  t.after(() => rmSync(dir, { recursive:true, force:true }))
  const root = join(dir, 'games')
  const projects = ['0001','0002','0003'].map((id,i) => ({
    id, version:1, ready:true, status:'ready', model:'hidden-model', effort:'high',
    tags:i === 2 ? ['非竖屏独玩'] : ['隐藏组别','竖屏独玩'], autoTags:[],
  }))
  // Enough feedback to require scrolling even on the tallest desktop.
  const store = openReviews(dir)
  try {
    for (let i=0; i<10; i++) store.append({
      id:'0001',version:1,kind:'comment',reviewer:'guest-'+'a'.repeat(32),
      nickname:'模拟访客',token:String(i).repeat(32),comment:'模拟评论 '+i,
    },projects[0])
  } finally { store.close() }
  for (const {id} of projects) {
    const cwd = join(root,id)
    mkdirSync(cwd, { recursive:true })
    writeFileSync(join(cwd,'index.html'), `<!doctype html>
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <style>button{position:fixed;bottom:4%;left:25%;width:50%;height:60px}</style>
      <button onclick="this.textContent=Number(this.textContent)+1">0</button>`)
  }
  const app = await companion({dir, catalog:async () => ({root, projects})})
  t.after(() => app.close())
  const browser = await chromium.launch({channel:'chrome',headless:true,args:['--mute-audio']})
  t.after(() => browser.close())
  return {browser, origin:app.origin}
}

async function desktopLayout(page, label) {
  const {width,height} = page.viewportSize()
  const layout = await page.evaluate(() => {
    const rect = selector => {
      const el = document.querySelector(selector)
      const {left,right,top,bottom,width,height} = el.getBoundingClientRect()
      const hit = document.elementFromPoint(left + width/2, top + height/2)
      return {selector,left,right,top,bottom,width,height,visible:el.contains(hit)}
    }
    return {
      large:!!document.querySelector('.play.large'),
      portrait:!!document.querySelector('.play.portrait'),
      panel:rect('.play'), stage:rect('#stage'), side:rect('aside'),
      controls:['#prev','#position','#next','#viewMode','#reload','#full'].map(rect)
    }
  })
  const {panel,stage,side,controls,large,portrait} = layout
  const inside = (a,b) => a.width>0 && a.height>0 && a.left>=b.left-1 && a.top>=b.top-1 &&
    a.right<=b.right+1 && a.bottom<=b.bottom+1
  const separate = (a,b) => a.right<=b.left+1 || b.right<=a.left+1 || a.bottom<=b.top+1 || b.bottom<=a.top+1
  assert.ok(inside(panel,{left:0,top:0,right:width,bottom:height}),label+' 播放器超出首屏')
  assert.ok(panel.height >= height - (large ? 1 : 32),label+' 播放器未通高')
  if (large) assert.ok(panel.width >= width-1,label+' 放大未覆盖窗口')
  else assert.ok(panel.width >= width*0.58 && panel.right <= side.left && side.right <= width,
    label+' 左侧播放器和右侧评价栏必须并排')
  assert.ok(inside(stage,panel),label+' 游戏区域溢出')
  // Allow borders, padding, and one row of controls (a side strip in phone mode).
  assert.ok(stage.height >= panel.height-(portrait ? 32 : 84),label+' 游戏区域高度不足')
  if (!portrait) assert.ok(stage.width >= panel.width-32,label+' 自适应未铺满')
  for (const [i,control] of controls.entries()) {
    assert.ok(inside(control,panel) && control.visible,label+' 控件不可见 '+control.selector)
    assert.ok([stage,...controls.slice(0,i)].every(other=>separate(control,other)),
      label+' 控件重叠 '+control.selector)
  }
}

async function measure(page, label) {
  await page.frameLocator('iframe').locator('button').waitFor()
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const viewport = await page.frameLocator('iframe').locator('body').evaluate(() => [innerWidth,innerHeight])
  const [box,stage,back] = await Promise.all(['iframe','#stage','#full'].map(s => page.locator(s).boundingBox()))
  const shown = [box.width,box.height].map(Math.round)
  console.log(label, 'iframe',viewport.join('×'),'显示', shown.join('×'))
  assert.ok(box.x >= stage.x - 1 && box.y >= stage.y - 1)
  assert.ok(box.x + box.width <= stage.x + stage.width + 1 && box.y + box.height <= stage.y + stage.height + 1)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  if (await page.inputValue('#viewMode') === 'portrait') {
    assert.deepEqual(viewport,[390,844])
    assert.ok(Math.abs(box.width / box.height - 390 / 844) < 0.001)
    assert.ok(stage.height - box.height < 1 || stage.width - box.width < 1)
    assert.ok(back.y >= 0 && back.y + back.height <= page.viewportSize().height + 1)
  } else {
    assert.ok(Math.abs(viewport[0] - stage.width) <= 1 && Math.abs(viewport[1] - stage.height) <= 1)
  }
  if (page.viewportSize().width > 760) await desktopLayout(page,label)
  return {viewport,shown}
}

test('竖屏真实视口、放大与自适应原地切换，游戏和未保存评价不变', async t => {
  const {browser,origin} = await fixture(t)
  for (const [width,height] of [...desktops,[390,844],[375,667],[320,568]]) {
    const mobile = width < 760
    const page = await browser.newPage({viewport:{width,height}, isMobile:mobile, hasTouch:mobile})
    page.setDefaultTimeout(5000)
    const errors = [], writes = []
    page.on('pageerror',e=>errors.push(e.message))
    page.on('request',r=>{ if (r.method() === 'POST') writes.push(new URL(r.url()).pathname) })
    await page.goto(origin+'/reviews')
    const control = page.frameLocator('iframe').locator('button')
    await control.waitFor()
    const label = width + '×' + height
    assert.equal(await page.inputValue('#viewMode'),'auto')
    if (!mobile) {
      await measure(page,label+' 默认')
      const left = await page.locator('#stage').boundingBox()
      const right = await page.locator('#save').boundingBox()
      await page.locator('#feedback p').last().scrollIntoViewIfNeeded()
      assert.ok((await page.locator('#save').boundingBox()).y < right.y,label+' 评价栏未滚动')
      const after = await page.locator('#stage').boundingBox()
      for (const key of ['x','y','width','height'])
        assert.ok(Math.abs(after[key]-left[key])<=1,label+' 游戏随评价栏移动 '+key)
      await desktopLayout(page,label+' 右栏滚动后')
      await page.evaluate(()=>window.scrollTo(0,0))
    }
    await page.check('#blind')
    await page.selectOption('#viewMode','portrait')
    assert.doesNotMatch(await page.innerText('body'),/隐藏组别|竖屏独玩|hidden-model/)
    const normal = await measure(page,label+' 普通')
    await page.selectOption('#who','jieyu')
    await page.fill('#comment','第一行\n未保存的草稿')
    if (mobile) {
      await page.click('#jump')
      const scrolled = await measure(page,label+' 上滑')
      assert.ok(scrolled.shown[1] >= normal.shown[1])
    }
    await control.click()
    await page.click('#full')
    const large = await measure(page,label+' 放大')
    assert.ok(large.shown[1] > normal.shown[1])
    assert.equal(await control.innerText(),'1')
    if (mobile) {
      await page.click('#full')
      await page.waitForFunction(() => document.querySelector('#comment').getBoundingClientRect().top >= 0 &&
        document.querySelector('#save').getBoundingClientRect().bottom <= innerHeight)
      assert.equal(await page.inputValue('#comment'),'第一行\n未保存的草稿')
      await page.click('#jump')
      await page.click('#full')
    }
    await page.selectOption('#viewMode','auto')
    const auto = await measure(page,label+' 放大自适应')
    assert.notDeepEqual(auto.viewport,[390,844])
    await page.click('#full')
    assert.equal(await page.inputValue('#viewMode'),'auto')
    await page.selectOption('#viewMode','portrait')
    await control.click()
    assert.equal(await control.innerText(),'2')
    assert.equal(await page.inputValue('#comment'),'第一行\n未保存的草稿')
    assert.match(await page.innerText('#saved'),/未保存/)
    assert.equal(writes.filter(p=>p.endsWith('/play')).length,1)
    assert.deepEqual(errors,[])
    await page.close()
  }
})

test('同类作品沿用手选模式，其他标签保持原有视口，盲玩不展示分组', async t => {
  const {browser,origin} = await fixture(t)
  const page = await browser.newPage({viewport:{width:1366,height:768}})
  page.setDefaultTimeout(5000)
  await page.goto(origin+'/reviews')
  await page.waitForSelector('iframe')
  await page.selectOption('#viewMode','auto')
  await page.click('#full')
  await page.click('#next')
  await page.waitForSelector('iframe[title="试玩 0002"]')
  assert.equal(await page.inputValue('#viewMode'),'auto')
  await page.selectOption('#viewMode','portrait')
  await page.click('#next')
  await page.waitForSelector('iframe[title="试玩 0003"]')
  assert.equal(await page.inputValue('#viewMode'),'auto')
  const large = await measure(page,'无目标标签 放大')
  await page.click('#full')
  const normal = await measure(page,'无目标标签 普通')
  assert.ok(large.viewport[0] > normal.viewport[0] && large.viewport[1] > normal.viewport[1])
  assert.ok(normal.viewport[0] > normal.viewport[1], '桌面普通模式应沿用自适应横向视口')
  await page.click('#next')
  await page.waitForSelector('iframe[title="试玩 0001"]')
  assert.equal(await page.inputValue('#viewMode'),'portrait')
  await page.check('#blind')
  await page.click('#compare')
  assert.doesNotMatch(await page.innerText('body'),/隐藏组别|竖屏独玩|hidden-model/)
})
