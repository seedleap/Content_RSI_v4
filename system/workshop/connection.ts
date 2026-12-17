import { strict as assert } from 'node:assert'
import type { Browser,Page } from 'playwright'
import type { Report } from './runtime.ts'

type Link=(action:'drop'|'online')=>Promise<void>
const roomId=(page:Page)=>new URL(page.url()).searchParams.get('roomId')
const stage='[data-game-stage][data-lp-version="1214"]'
async function mode(page:Page,value:'practice'|'live',timeout=40000){
  await page.locator(stage+'[data-control-mode="'+value+'"][data-paused="false"][data-can-move="true"]').waitFor({state:'attached',timeout})
}
async function notice(page:Page){
  await page.locator('[data-lp-notice]').first().waitFor({state:'visible',timeout:6000})
  const problem=await page.evaluate(()=>{
    const entries=document.querySelectorAll('[data-lp-notice]')
    if(entries.length!==1)return '同时出现多个联网提示'
    const box=entries[0].getBoundingClientRect()
    if(box.left<0||box.right>innerWidth+1||box.top<0||box.bottom>innerHeight+1)return '联网提示超出屏幕'
    for(const el of document.querySelectorAll('[data-lp-guide]')){
      if(el.getClientRects().length && getComputedStyle(el).visibility==='visible')return '联网提示与玩法指引同时显示'
    }
    for(const el of document.querySelectorAll('[data-lp-hud] button,[data-lp-hud] [role=button]')){
      if(!el.getClientRects().length||getComputedStyle(el).visibility!=='visible')continue
      const r=el.getBoundingClientRect()
      if(box.right>r.left && box.left<r.right && box.bottom>r.top && box.top<r.bottom)return '联网提示遮住了操作按钮 '+(el.id||el.textContent?.slice(0,18))
    }
    return ''
  })
  assert.ok(!problem,problem)
}

// This temporary dev process has its own room server. Only its game sockets are
// dropped. The page, Vite, the operator's preview and the computer stay online.
export async function checkConnection(browser:Browser,url:string,link:Link,log:Report){
  const page=await browser.newPage({locale:'zh-CN',viewport:{width:390,height:844},isMobile:true,hasTouch:true})
  const errors:string[]=[]
  page.on('pageerror',e=>errors.push(e.message))
  try{
    await link('drop')
    await page.goto(url,{waitUntil:'domcontentloaded',timeout:45000})
    await mode(page,'practice',12000)
    await notice(page)
    await link('online')
    await mode(page,'live')
    const original=roomId(page)
    assert.ok(original,'缺少实际房间号')
    log('首次匹配失败可进入练习，联网后自动入座，提示无重叠')
    // Leave the initial socket up through the SDK's default minimum uptime.
    await page.waitForTimeout(5600)
    await link('drop')
    await mode(page,'practice',8000)
    await notice(page)
    await page.waitForTimeout(1100)
    await link('online')
    await mode(page,'live')
    assert.equal(roomId(page),original,'短暂掉线后没有恢复原房间')
    log('短断网进入练习，自动回到原房间')
    await page.waitForTimeout(5600)
    await link('drop')
    await mode(page,'practice',8000)
    await notice(page)
    // Run past the server seat reservation. This is a real expiry, no timer mocks.
    await page.waitForTimeout(23600)
    await link('online')
    await mode(page,'live',60000)
    const next=roomId(page)
    assert.ok(next && next!==original,'原房间失效后没有自动切换房间')
    await page.locator('[data-lp-notice]:not([data-lp-notice="feedback"])').waitFor({state:'hidden',timeout:12000})
    assert.equal(errors.length,0,errors.join(' ').slice(0,250))
    log('座位失效后自动进入新房，连接提示已自动消失')
  }finally{await page.close()}
}
