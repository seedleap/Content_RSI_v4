import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { start } from '../server.mjs'
import { tagFile } from '../tags.mjs'
import { claudeModels } from '../claude.mjs'
import { shaderTarget, previewBytes } from '../shader-preview.mjs'
import { shaderInstance } from '../shader-legacy.mjs'

const target={id:'0039',version:1}
const path='/js/shaders.js'
test('shader selection is exact, including version and case, and rejects an unknown digest',()=>{
  assert.ok(shaderTarget(target,path))
  for (const id of ['0025','0041','39']) assert.ok(!shaderTarget({id,version:1},path))
  for (const version of [0,'1',2]) assert.ok(!shaderTarget({id:'0039',version},path))
  for (const other of ['/shaders.js','/js/Shaders.js','/js/other.js','/js/shaders.js.bak'])
    assert.ok(!shaderTarget(target,other))
  const unknown=Buffer.alloc(30505,32)
  assert.equal(previewBytes(target,path,unknown),unknown)
})

test('reviews stay read-only, only a trusted library click and a connected build mark played',async t=>{
  const dir=mkdtempSync(join(process.cwd(),'.playdesk-test-'))
  const root=join(dir,'games')
  const app=await start({root,data:join(dir,'data'),tagsPath:tagFile(dir),models:claudeModels,
    status:{claude:true},run:()=>assert.fail(),capture:async()=>null})
  t.after(async()=>{await app.close();rmSync(dir,{recursive:true,force:true})})
  const p={...target,ready:true,status:'ready',played:false,model:claudeModels[0].id,provider:'claude',
    messages:[],text:'fixture',effort:'high',tags:[],autoTags:[],batchFirst:'0039'}
  app.desk.records.set(p.id,p)
  const folder=join(root,p.id)
  mkdirSync(join(folder,'js'),{recursive:true})
  const html='<!DOCTYPE html><script src="js/shaders.js"></script>'
  const js='window.loaded=true;'.padEnd(30505,' ')
  writeFileSync(join(folder,'index.html'),html)
  writeFileSync(join(folder,path),js)
  const info=await (await fetch(app.origin+'/api/reviews/play',{method:'POST',
    headers:{Origin:app.origin,'x-playdesk':'1'},body:JSON.stringify(target)})).json()
  assert.equal(info.shaderPreview,true)
  const bridge=await shaderInstance({resolve:async()=>info.origin})
  t.after(()=>bridge.close())
  for (const bad of ['/','/api/state','/js/extra.js','/reference.mp4','/js/%73haders.js','/?trial=bad'])
    assert.equal((await fetch(bridge.origin+bad)).status,404)
  for (const options of [{method:'POST'},{headers:{Origin:'http://example.invalid'}}])
    assert.equal((await fetch(bridge.origin+path,options)).status,404)
  for (const desk of [true,false]) {
    const r=await fetch(bridge.origin+'/?trial='+'a'.repeat(32)+(desk?'&desk=1':''))
    assert.match(r.headers.get('content-security-policy'),/frame-src 'none'/)
    assert.ok((await r.text()).includes('http://127.0.0.1:'+(desk?'4317':'4318')))
  }
  for (const origin of [info.origin,bridge.origin])
    assert.equal(await (await fetch(origin+path)).text(),js)
  const browser=await chromium.launch({channel:'chrome',headless:true,args:['--mute-audio','--disable-background-networking']})
  t.after(()=>browser.close())
  const page=await browser.newPage()
  page.setDefaultTimeout(6500)
  const posts=[]
  page.on('request',r=>{if (r.method()==='POST') posts.push(new URL(r.url()).pathname)})
  const button='[data-id="0039"] .actions [data-act="play"]'
  const verifyGame=async selector=>{
    const frame=page.frameLocator(selector)
    await frame.locator('body').evaluate(()=>{if(!window.loaded) throw Error('script missing')})
    assert.equal(new URL(await page.getAttribute(selector,'src')).origin,info.origin)
  }
  await page.goto(app.origin+'/reviews?id=0039')
  await verifyGame('#stage iframe')
  await page.goto(app.origin)
  await page.locator(button).evaluate(el=>el.click())
  await verifyGame('#screen iframe')
  await page.goto(app.origin)
  // A document load without the instance handshake is insufficient.
  await page.route(info.origin+'/**',r=>r.fulfill({contentType:'text/html',body:'<p>offline</p>'}))
  await page.click(button)
  await page.frameLocator('#screen iframe').locator('p').waitFor()
  await page.unroute(info.origin+'/**')
  await page.goto(app.origin)
  assert.deepEqual(posts,Array(3).fill('/api/reviews/play'))
  assert.equal(p.played,false)
  const marked=page.waitForResponse(app.origin+'/api/0039/play')
  await page.click(button)
  assert.equal((await marked).status(),200)
  await verifyGame('#screen iframe')
  assert.equal(p.played,true)
  await page.click('#reload')
  await verifyGame('#screen iframe')
  await page.click('#back')
  assert.deepEqual(posts,[...Array(4).fill('/api/reviews/play'),'/api/0039/play','/api/reviews/play'])
  const [listed]=(await (await fetch(app.origin+'/api/reviews')).json()).games
  assert.deepEqual(listed.reviews,[])
  assert.equal(readFileSync(join(folder,path),'utf8'),js)
  p.version=2
  for (const origin of [info.origin,bridge.origin]) assert.equal((await fetch(origin+path)).status,404)
})
