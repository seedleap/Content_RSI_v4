import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { fixture, prefix } from './fixture.mjs'

const source = path => readFileSync(new URL(path, import.meta.url), 'utf8')
const csp = "default-src 'self'; media-src 'self' blob:; img-src 'self' blob:; style-src 'self' 'unsafe-inline'; base-uri 'none'"

// Exercise the proposed patch in memory, never patch the worktree.
function integrated(path) {
  let text = source('../../../' + path)
  if (text.includes('/materials/index.js') || text.includes('/materials/style.css') || text.includes('/preview-kit/')) return text
  const diff = source('../connect.patch').split('+++ b/' + path + '\n')[1].split('\n--- a/')[0]
  for (const part of diff.split(/^@@ .* @@\n/m).slice(1)) {
    const lines = part.replace(/\n$/, '').split('\n')
    const side = sign => lines.filter(line => line[0] !== sign).map(line => line.slice(1)).join('\n')
    const before = side('+')
    assert.ok(text.includes(before), 'Rebase connect.patch over ' + path)
    text = text.replace(before, () => side('-'))
  }
  return text
}

async function setup(t) {
  const mock = {
    id: '0001', version: 2, asset: 'reference.mp4', filename: 'demo.mp4', text: '测试',
    status: 'answered', ready: false, model:'mock', provider:'codex', effort:'high', tags:['标签'],
    messages: [{role:'user', file:'demo.mp4', text:'## 示例'}, {role:'assistant', model:'mock', effort:'high', text:'**好**'}],
  }
  let browser
  t.after(async () => browser?.close())
  const app = await fixture(t, (req,res) => {
    const send = (type, body) => res.writeHead(200, { 'Content-Type':type, 'Content-Security-Policy':csp }).end(body)
    if (req.url === '/') return send('text/html; charset=utf-8',
      '<!doctype html><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/materials/style.css"><main></main>')
    if (req.url === '/app') return send('text/html; charset=utf-8', integrated('public/index.html'))
    if (req.url === '/app.js') return send('text/javascript; charset=utf-8', integrated('public/app.js'))
    if (req.url === '/style.css') return send('text/css',source('../../style.css'))
    if (req.url === '/api/events') {
      res.writeHead(200, {'Content-Type':'text/event-stream'})
      return res.write('data: []\n\n')
    }
    if (req.url === '/api/state') return send('application/json',JSON.stringify({
      models:[{id:'mock',provider:'codex',levels:['high'],default:'high',name:'Mock'}],
      status:{}, projects:[mock], tagAPI:true, local:false,
    }))
    if (req.url === '/api/0001') return send('application/json', JSON.stringify(mock))
    return send('text/plain','')
  })
  const previous = process.env.TMPDIR
  process.env.TMPDIR = app.tmp
  browser = await chromium.launch({
    channel: 'chrome', headless: true, args: ['--mute-audio', '--disable-background-networking',
      '--disable-sync','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
    env: { ...process.env, HOME: app.tmp, TMPDIR: app.tmp },
  })
  if (previous === undefined) delete process.env.TMPDIR
  else process.env.TMPDIR = previous
  const errors = []
  const page = await browser.newPage({ viewport:{ width:390,height:844 }, hasTouch:true })
  page.setDefaultTimeout(5000)
  page.on('pageerror', e => errors.push(e.message))
  page.on('console', m => { if (/violates.*policy/i.test(m.text())) errors.push(m.text()) })
  t.after(async () => {
    assert.deepEqual(errors, [])
    assert.ok(app.requests.every(([method]) => method === 'GET' || method === 'HEAD'))
  })
  await page.goto(app.origin)
  await page.evaluate(async () => {
    window.kit = await import('/materials/index.js')
    window.host = document.querySelector('main')
  })
  return { ...app, page }
}

test('Markdown DOM, untrusted HTML/protocols, tables, Chinese wrapping, code and long logs', async t => {
  const { page } = await setup(t)
  const raw = [
    '# 中英 Playdesk', '### 标题', '- **甲**与 `inline`', '  - 嵌套', '1. 有序', '> 引用 *斜体*',
    '', '| A | B |', '| --- | ---: |', '| 你好 | `代码` |', '',
    '```js', '<img src=x onerror=boom()>', '```', '<script>window.bad=1</script>', '<svg onload=boom()>',
    '[正常](https://example.invalid/a)', '[JS](javascript:alert(1))', '[伪](data:text/html,abc)',
    '[file](file:///secret)', '[转义](jav&#x61;script:boom)', '![追踪](https://example.invalid/x.png)', '',
    '长文本' + 'a'.repeat(10000),
  ].join('\n')
  await page.evaluate(raw => kit.renderMarkdown(host, raw), raw)
  for (const tag of ['h1','h3','ul ul','ol','blockquote em','strong','li code','table th','td.pk-right','pre code'])
    assert.ok(await page.locator(tag).count(),tag)
  assert.equal(await page.locator('main img,main script,main svg,main iframe').count(),0)
  assert.equal(await page.locator('a').count(),1)
  assert.equal(await page.locator('a').getAttribute('href'),'https://example.invalid/a')
  assert.match(await page.locator('a').getAttribute('rel'),/noreferrer/)
  assert.equal(await page.locator('pre code').textContent(),'<img src=x onerror=boom()>')
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  assert.equal(await page.evaluate(() => {
    kit.renderMarkdown(host, '文'.repeat(160000))
    return host.textContent.length
  }),160000)
})

test('lazy local previews, muted native controls, modal release, stale results and object URLs', async t => {
  const { page } = await setup(t)
  await page.evaluate(() => {
    const urls = new Set()
    window.urls = urls
    const create = URL.createObjectURL, revoke = URL.revokeObjectURL
    URL.createObjectURL = blob => { const url = create(blob); urls.add(url); return url }
    URL.revokeObjectURL = url => { urls.delete(url); revoke(url) }
    host.style.marginTop = '3000px'
    const canvas = document.createElement('canvas')
    canvas.width = 200
    canvas.height = 400
    return new Promise(resolve => canvas.toBlob(blob => {
      window.clearFiles = kit.mountFiles(host, [new File([blob], '竖图.png'), new File(['x'], '音乐.wav')])
      resolve()
    }))
  })
  assert.equal(await page.evaluate(() => urls.size),0)
  await page.locator('.pk-card').first().tap()
  await page.waitForFunction(() => document.querySelector('.pk-stage img')?.naturalWidth === 200)
  await page.keyboard.press('Escape')
  await page.locator('.pk-card').nth(1).tap()
  assert.ok(await page.locator('audio').evaluate(e => e.paused && e.muted && e.controls))
  await page.evaluate(() => { clearFiles(); clearFiles() })
  assert.equal(await page.locator('dialog, .pk-card').count(),0)
  assert.equal(await page.evaluate(() => urls.size),0)
  await page.evaluate(() => {
    const clear = kit.mountMaterials(host,{id:'0001',version:2})
    clear()
  })
  assert.equal(await page.locator('.pk-materials').count(),0)
})

test('real portrait and landscape H.264, Range and seek, messages refresh and release', async t => {
  const { page, dir, requests } = await setup(t)
  for (const [width,height,screenW,screenH] of [[180,320,390,844],[320,180,1366,768],[320,180,844,390]]) {
    execFileSync('ffmpeg',['-v','error','-nostdin','-y','-f','lavfi','-i','testsrc2=size='+width+'x'+height+':rate=10',
      '-t','3','-an','-c:v','libx264','-threads','1','-movflags','+faststart',join(dir,'reference.mp4')])
    await page.setViewportSize({width:screenW,height:screenH})
    await page.evaluate(() => {
      window.render = text => kit.mountMessages(host,{id:'0001',version:2},[
        {role:'user',file:'demo.mp4',text:'# 作品'}, {role:'assistant',text},
      ])
      window.dispose = render('live')
    })
    await page.waitForFunction(() => document.querySelector('.pk-tile video')?.readyState >= 1)
    await page.locator('.pk-card').tap()
    await page.waitForFunction(() => document.querySelector('.pk-stage video')?.readyState >= 1)
    const props = await page.locator('.pk-stage video').evaluate(v => {
      window.saved = v
      const box = v.getBoundingClientRect()
      return [v.muted,v.controls,v.paused,v.playsInline,v.videoWidth,v.videoHeight,getComputedStyle(v).objectFit,
        box.left>=0 && box.right<=innerWidth && box.top>=0 && box.bottom<=innerHeight]
    })
    assert.deepEqual(props,[true,true,true,true,width,height,'contain',true])
    await page.evaluate(async () => {
      render('live 2')
      await saved.play()
      saved.currentTime = 2
    })
    await page.waitForFunction(() => !saved.seeking && saved.currentTime >= 2)
    assert.ok(await page.evaluate(() => saved.isConnected))
    await page.locator('.pk-close').click()
    assert.ok(await page.evaluate(() => saved.paused && !saved.hasAttribute('src')))
    await page.evaluate(() => dispose())
  }
  assert.ok(requests.some(([,url,range]) => url.startsWith('/api' + prefix + 'main/r') && range?.startsWith('bytes=')))
})

test('proposed app wiring in memory, old draft, upload picker, chat and no POST', async t => {
  for (const file of ['desk.mjs','server.mjs','public/app.js']) {
    execFileSync(process.execPath,['--check','--input-type=module'],{input:integrated(file)})
  }
  const { page, origin, requests } = await setup(t)
  await page.evaluate(() => localStorage.setItem('playdesk.drafts',JSON.stringify([
    {model:'mock',effort:'high',text:'旧草稿',link:'',missingVideo:true,filename:'old.mp4'},
  ])))
  await page.goto(origin+'/app')
  await page.waitForSelector('#rows .attachment')
  assert.equal(await page.locator('#rows textarea').inputValue(),'旧草稿')
  const png = {name:'图.png',mimeType:'image/png',buffer:Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')}
  await page.locator('#file').setInputFiles(png)
  await page.locator('#rows .pk-card').tap()
  await page.keyboard.press('Control+Enter')
  await page.locator('.pk-close').tap()
  await page.locator('.card .cover').first().click()
  await page.waitForSelector('#messages .pk-card')
  assert.equal(await page.locator('#messages h2').textContent(),'示例')
  await page.locator('#chatfile').setInputFiles(png)
  await page.locator('#chatclips .pk-card').tap()
  await page.keyboard.press('Escape')
  assert.ok(await page.locator('#player').evaluate(d => d.open))
  await page.locator('#back').click()
  await page.waitForSelector('#messages .pk-grid',{state:'detached'})
  assert.ok(!requests.some(([,url]) => /\/(play|batch|clip|chat)$/.test(url)))
})

test('public gallery renders PNG, JPEG, WebP and WAV, disposal stops playback', async t => {
  const { page, projects, dir, requests } = await setup(t)
  const project = projects[0]
  project.messages[3].file = '2.jpg\n3.webp\n4.wav'
  project.asset = 'reference.png'
  project.filename = project.messages[0].file = '1.png'
  const images = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 640
    canvas.height = 90
    return ['png','jpeg','webp'].map(ext => canvas.toDataURL('image/' + ext).split(',')[1])
  })
  const { writeFileSync } = await import('node:fs')
  const names = ['reference.png','reference-3-1-abcdef12.jpg','reference-3-2-abcdef13.webp']
  images.forEach((encoded,i) => writeFileSync(join(dir,names[i]), Buffer.from(encoded,'base64')))
  execFileSync('ffmpeg',['-v','error','-nostdin','-f','lavfi','-i','anullsrc=r=8000:cl=mono',
    '-t','2',join(dir,'reference-3-3-abcdef14.wav')])
  await page.evaluate(() => { window.clear = kit.mountMaterials(host, {id:'0001', version:2}) })
  await page.waitForFunction(() => document.querySelectorAll('.pk-card').length === 4)
  for (let i = 0; i < 3; i++) {
    await page.locator('.pk-card').nth(i).tap()
    await page.waitForFunction(() => document.querySelector('.pk-stage img')?.naturalWidth === 640)
    assert.equal(await page.locator('.pk-stage img').evaluate(el => getComputedStyle(el).objectFit), 'contain')
    await page.mouse.click(2, 2)
    assert.equal(await page.locator('dialog').count(), 0)
  }
  await page.locator('.pk-card').last().tap()
  await page.waitForFunction(() => document.querySelector('audio')?.readyState >= 1)
  assert.ok(await page.evaluate(async () => {
    const audio = document.querySelector('audio')
    if (!audio.muted || !audio.controls || !audio.paused) return false
    await audio.play()
    clear()
    return audio.paused && !audio.hasAttribute('src') && !audio.isConnected
  }))
  assert.ok(requests.some(([,url]) => url === prefix+'manifest'))
  assert.ok(!requests.some(([,url]) => url.startsWith('/api/')))
})
