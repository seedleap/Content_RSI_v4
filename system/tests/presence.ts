import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from 'playwright'
import { cleanEnv } from '../workshop/runtime.ts'

// 底座回归，只跑 writeProbe 的样例。连接、练习和回座都由固定的底座文件实现，
// 逐作验收不再重复检查。
type Link = (action:'drop'|'online') => Promise<void>

// 底座开发服自带断网开关，只经这条本机进程通道使用。
async function openLinked(cwd:string) {
  const child = spawn(process.execPath, ['server/dev.mjs'],
    {cwd, env:{...cleanEnv(),CONTENT_RSI_V3_PROBE:'1'}, stdio:['ignore','pipe','inherit','ipc']})
  const exit = once(child, 'exit')
  const close = async () => { child.kill(); await exit }
  const link:Link = async action => {
    const acked = once(child, 'message', {signal:AbortSignal.timeout(4000)})
    child.send(action)
    assert.deepEqual((await acked)[0], {link:action})
  }
  const lines = createInterface({input:child.stdout!})
  const url = new Promise<string>((ok, fail) => {
    lines.on('line', line => { if (line.startsWith('{')) ok(JSON.parse(line).url) })
    void exit.then(() => fail(new Error('预览服务已退出')))
    setTimeout(() => fail(new Error('预览服务启动超时')), 45000).unref()
  })
  try { return {url:await url, link, close} } catch (e) { await close(); throw e }
}
const roomId = (page:Page) => new URL(page.url()).searchParams.get('roomId')
const stage = '[data-game-stage][data-lp-version="1214"]'
async function mode(page:Page, value:'practice'|'live', timeout=40000) {
  await page.locator(stage+'[data-control-mode="'+value+'"][data-paused="false"][data-can-move="true"]').waitFor({state:'attached',timeout})
}
async function notice(page:Page) {
  await page.locator('[data-lp-notice]').first().waitFor({state:'visible',timeout:6000})
  const problem = await page.evaluate(() => {
    const entries = document.querySelectorAll('[data-lp-notice]')
    if (entries.length !== 1) return '同时出现多个联网提示'
    const box = entries[0].getBoundingClientRect()
    if (box.left < 0 || box.right > innerWidth + 1 || box.top < 0 || box.bottom > innerHeight + 1) return '联网提示超出屏幕'
    for (const el of document.querySelectorAll('[data-lp-guide]')) {
      if (el.getClientRects().length && getComputedStyle(el).visibility === 'visible') return '联网提示与玩法指引同时显示'
    }
    return ''
  })
  assert.ok(!problem, problem)
}

// 1214 在入座时已允许立即重连。只等待指定的断网时长，其余步骤都看页面状态。
async function reconnect(page:Page, link:Link, offlineMs:number, timeout?:number) {
  const before = roomId(page)
  assert.ok(before, '缺少实际房间号')
  await link('drop')
  await mode(page, 'practice', 8000)
  await notice(page)
  await page.waitForTimeout(offlineMs)
  // 断线多久都只有“重连中”一种状态，座位失效后也不另报换房。
  assert.equal(await page.locator(stage).getAttribute('data-lp-link'), 'reconnecting', '断线期间应一直是重连中')
  await link('online')
  await mode(page, 'live', timeout)
  await page.locator('[data-lp-notice]:not([data-lp-notice="feedback"])').waitFor({state:'hidden',timeout:12000})
  const after = roomId(page)
  assert.ok(after, '恢复联网后缺少实际房间号')
  return {before, after}
}

// 登录和昵称接口的替身。RoomKit 只认宿主给的登录信息，再按它请求资料接口，两处都换成本机应答，不访问平台。
type Profile = {nickname?:string, anonymous?:boolean, domainname?:string, wait?:Promise<void>, fail?:boolean}
const profileHost = 'profiles.test'
async function signIn(context:BrowserContext, profile:Profile) {
  const asked:unknown[] = []
  await context.addInitScript(({domainname, isAnonymous}) => {
    const host = window as unknown as {__LoopitRuntime__?:{exports?:object}}
    host.__LoopitRuntime__ = {...host.__LoopitRuntime__, exports:{leapBridgeAuth:{
      getAuthInfo:async () => ({data:{userId:'1001', token:'local-token', domainname, isAnonymous}}),
    }}}
  }, {domainname:profile.domainname ?? profileHost, isAnonymous:profile.anonymous === true})
  await context.route(url => url.pathname === '/api/v1/game_state/profiles', async route => {
    const request = route.request()
    asked.push({url:request.url(), auth:request.headers().authorization, body:request.postDataJSON()})
    await profile.wait
    const headers = {'access-control-allow-origin':'*'}
    if (profile.fail) return route.fulfill({status:500, headers, body:'{}'})
    await route.fulfill({headers, json:{data:{profiles:[{user_id:'1001', nickname:profile.nickname}]}}})
  })
  return asked
}
const ownHead = (page:Page) => page.locator('[data-lp-head][data-own=true]')
// 每台手机都看到同一份昵称，各自的那一个带 data-own。
async function names(pages:Page[], expected:string[]) {
  const sorted = [...expected].sort()
  for (const [i, page] of pages.entries()) {
    await page.waitForFunction(({all, own}) => {
      const heads = [...document.querySelectorAll<HTMLElement>('[data-lp-head]')]
      return JSON.stringify(heads.map(el => el.innerText).sort()) === JSON.stringify(all) &&
        heads.find(el => el.dataset.own === 'true')?.innerText === own
    }, {all:sorted, own:expected[i]}, {timeout:8000}).catch(async () => assert.fail('第 ' + (i + 1) + ' 台手机应看到 ' + sorted.join('、') +
      '，自己是 ' + expected[i] + '，实际是 ' + (await page.locator('[data-lp-head]').allInnerTexts()).join('、')))
  }
}

// 只断开这个临时开发服的游戏连接，页面、Vite 和本机网络保持在线。
async function firstJoin(browser:Browser, url:string, link:Link) {
  const page = await browser.newPage(phone)
  const errors:string[] = []
  page.on('pageerror', e => errors.push(e.message))
  try {
    await link('drop')
    await page.goto(url, {waitUntil:'domcontentloaded', timeout:45000})
    await mode(page, 'practice', 12000)
    await notice(page)
    // 试玩里走到一处并记住场景元素，转正式后应是同一个场景、同一个位置。
    const {width, height} = page.viewportSize()!
    const spot = {x:.62, y:.66}
    await page.touchscreen.tap(Math.round(spot.x * width), Math.round(spot.y * height))
    await page.locator('[data-local-actor]').evaluate(el => { (window as unknown as {__scene:Element}).__scene = el.parentElement! })
    await link('online')
    await mode(page, 'live')
    const own = page.locator('[data-actor]')
    await own.waitFor({state:'visible', timeout:8000})
    assert.ok(await own.evaluate(el => el.parentElement === (window as unknown as {__scene:Element}).__scene), '试玩转正式时场景被重建')
    const carried = await position(own)
    assert.ok(Math.abs(carried.x - spot.x) < .02 && Math.abs(carried.y - spot.y) < .02, '试玩转正式后没有从原位置接着走：' + JSON.stringify(carried))
    const {before, after} = await reconnect(page, link, 1100)
    assert.equal(after, before, '短暂掉线后没有恢复原房间')
    assert.deepEqual(errors, [])
  } finally { await page.close() }
}

const phone = {locale:'zh-CN', viewport:{width:400,height:580}, isMobile:true, hasTouch:true}

// 朋友的邀请进不去时不自动改去别的房间，由玩家点“匹配其他房间”。新页面没有本标签页的入座记录。
async function deadInvite(browser:Browser, invite:string) {
  const page = await browser.newPage(phone)
  try {
    const target = new URL(invite)
    target.searchParams.set('roomId', 'gone')
    await page.goto(target.href, {waitUntil:'domcontentloaded', timeout:45000})
    const other = page.locator('[data-lp-notice="invite"] button')
    await other.waitFor({state:'visible', timeout:12000})
    await page.waitForTimeout(3000)
    assert.equal(await page.locator(stage).getAttribute('data-lp-link'), 'invite', '邀请失效后不应自动改去别的房间')
    await other.tap()
    await mode(page, 'live')
    assert.ok(roomId(page) && roomId(page) !== 'gone', '点“匹配其他房间”后没有进入新房间')
  } finally { await page.close() }
}

// 线上由 Runtime 的房间会话管理连接，本机开发没有它。这个替身只保留一条约定：离屏掉线或保留期
// 到期后会话进入等待重试，此时 start 被忽略，只有 retry 能重新进入。对应 leap_lego 的
// packages/loopit-runtime/src/module/colyseus/colyseusSession.ts。
function managedRuntime() {
  type Sdk = { Client: new (endpoint:string) => any }
  const calls = {ignored:0, retries:0}
  Object.assign(window, {__managed_calls: calls, __LoopitRuntime__: {subpaths: {colyseus: {
    createRoomKitSession(sdk:Sdk, o:any) {
      let room:any, adapter:any, ticket = 0, needsRetry = false
      const clear = () => {
        ticket++
        const bound = adapter, joined = room
        adapter = room = undefined
        bound?.dispose()
        joined?.leave().catch(() => {})
      }
      async function connect() {
        const mine = ++ticket
        o.status({phase:'connecting'})
        try {
          const request = o.request()
          o.onAttempt?.(request)
          const joined = await new sdk.Client(o.localEndpoint).joinOrCreate(o.roomName, {name:request.name})
          await new Promise<void>((resolve, reject) => {
            const check = () => { if (o.isReady(joined)) resolve() }
            joined.onStateChange(check)
            setTimeout(() => reject(new Error('Initial state timed out')), 15000)
            check()
          })
          if (mine !== ticket) return void joined.leave().catch(() => {})
          // 不做原座重连，一掉线就进入等待重试。
          joined.reconnection.enabled = false
          joined.onLeave((code:number) => {
            if (mine !== ticket) return
            room = undefined
            needsRetry = true
            clear()
            o.status({phase:'disconnected', code, message:'Room disconnected. Tap Retry to reconnect.'})
          })
          room = joined
          adapter = o.bind(joined, {endpoint:o.localEndpoint, canSend:() => joined.connection?.isOpen !== false})
          o.status({phase:'connected'})
        } catch (error) {
          if (mine !== ticket) return
          clear()
          o.status({phase:'failed', message:String((error as Error)?.message ?? error)})
        }
      }
      const start = () => {
        if (needsRetry) { calls.ignored++; return Promise.resolve() }
        clear()
        return connect()
      }
      return {
        get adapter() { return adapter },
        start,
        retry() { calls.retries++; needsRetry = false; return start() },
        stop() { needsRetry = false; clear(); o.status({phase:'idle'}) },
      }
    },
  }}}})
}

// 会话等待重试时，底座必须用 retry 重新进入。只发 start 的写法会永远停在重连中。
async function managedRetry(browser:Browser, url:string, link:Link) {
  const context = await browser.newContext(phone)
  await context.addInitScript(managedRuntime)
  await signIn(context, {nickname:'雪糕'})
  const page = await context.newPage()
  try {
    await page.goto(url, {waitUntil:'domcontentloaded', timeout:45000})
    await mode(page, 'live')
    // 同一开发服上可能还留着前面用例的座位，这里只看本机的昵称。
    const named = (text:RegExp) => ownHead(page).filter({hasText:text}).waitFor({state:'visible',timeout:8000})
    await named(/^雪糕$/)
    await link('drop')
    await mode(page, 'practice', 8000)
    await link('online')
    await mode(page, 'live', 20000)
    await page.locator('[data-lp-notice]:not([data-lp-notice="feedback"])').waitFor({state:'hidden',timeout:12000})
    const calls = await page.evaluate(() => (window as unknown as {__managed_calls:{ignored:number,retries:number}}).__managed_calls)
    assert.ok(calls.retries > 0, '会话等待重试时底座没有调用 retry')
    assert.equal(calls.ignored, 0, '会话等待重试时底座仍在发 start')
    // 替身不恢复原座位。旧座位在保留期内还占着这个名字，房间会给重新入座的自己加编号。
    await named(/^雪糕 #\d+$/)
  } finally { await context.close() }
}

// 读不到昵称的几种情况都照常进房，保留房间按座位起的名字。重名由房间加编号区分。
export async function checkNicknames(cwd:string, home:string) {
  const {url,close} = await openLinked(cwd)
  const browser = await chromium.launch({
    channel:process.env.CONTENT_RSI_V4_BROWSER || 'chrome', env:{...cleanEnv(),HOME:home,TMPDIR:home},
  }).catch(async error => { await close(); throw error })
  const contexts:BrowserContext[] = [], pages:Page[] = [], expected:string[] = []
  const enter = async (profile:Profile | undefined, name:string) => {
    const context = await browser.newContext(phone)
    contexts.push(context)
    const asked = profile ? await signIn(context, profile) : []
    const page = await context.newPage()
    pages.push(page)
    expected.push(name)
    await page.goto(url, {waitUntil:'domcontentloaded', timeout:45000})
    await names(pages, expected)
    return asked
  }
  try {
    const asked = await enter({nickname:'  松果🍃  '}, '松果🍃')
    assert.deepEqual(asked, [{url:'https://' + profileHost + '/api/v1/game_state/profiles', auth:'Bearer local-token',
      body:{user_ids:[], include_self:true}}])
    await enter({nickname:'松果🍃'}, '松果🍃 #2')
    await enter(undefined, 'Player 3')
    assert.deepEqual(await enter({nickname:'游客', anonymous:true}, 'Player 4'), [], '游客不应请求资料')
    assert.deepEqual(await enter({nickname:'明文', domainname:'http://' + profileHost}, 'Player 5'), [], '非 https 地址不应带着登录信息请求')
    assert.equal((await enter({fail:true}, 'Player 6')).length, 1)
    assert.equal((await enter({nickname:'   '}, 'Player 7')).length, 1)
    // 一位离开后，其余手机同时去掉这个昵称。
    await contexts.splice(1, 1)[0].close()
    pages.splice(1, 1)
    expected.splice(1, 1)
    await names(pages, expected)
    console.log('昵称替身回归通过：随进房带上、入座后补上、重名加编号，游客、读取失败、空昵称和非 https 保留座位名')
  } finally { await browser.close(); await close() }
}

// 角色在舞台上的比例坐标，与 SharedScene 的 left、top 一致。
const position = (actor:Locator) => actor.evaluate(el => {
  const body = el.getBoundingClientRect()
  return {x:(body.left + body.width / 2) / innerWidth, y:body.top / innerHeight}
})
type Actor = { id:string, name:string, x:number, y:number }

// Check the rendered actors as well as the labels. Each phone has a different viewport.
async function scene(page:Page, own:string, actors:Actor[]) {
  await page.waitForFunction(({own,actors}) => {
    const heads = [...document.querySelectorAll<HTMLElement>('[data-lp-head]')]
    const models = [...document.querySelectorAll<HTMLElement>('[data-actor]')]
    if (models.length !== actors.length || heads.length !== actors.length) return false
    return actors.every(({id,name,x,y}) => {
      const head = heads.find(el => el.dataset.lpHead === id)
      const model = models.find(el => el.dataset.actor === id)
      if (!head || !model || head.innerText !== name || head.dataset.own !== String(own === id)) return false
      const label = head.getBoundingClientRect(), body = model.getBoundingClientRect()
      const center = body.left + body.width / 2
      return body.width > 0 && label.width > 0 && label.top >= 0 && label.left >= 0 && label.right <= innerWidth &&
        Math.abs(center - x * innerWidth) < 2 && Math.abs(body.top - y * innerHeight) < 2 &&
        Math.abs(center - label.left - label.width / 2) < 1 && Math.abs(body.top - label.bottom - 4) < 1
    })
  }, {own,actors}, {timeout:8000})
}

// 昵称在角色脚下，留在屏幕内，不碰右上 200×68 的官方胶囊。
async function below(page:Page, id:string, {x,y}:Actor) {
  await page.waitForFunction(({id,x,y}) => {
    const label = document.querySelector('[data-lp-head="'+id+'"]')!.getBoundingClientRect()
    const body = document.querySelector('[data-actor="'+id+'"]')!.getBoundingClientRect()
    return Math.abs(body.left + body.width / 2 - x * innerWidth) < 2 && Math.abs(body.top - y * innerHeight) < 2 &&
      label.width > 0 && label.top >= body.bottom && label.left >= 0 && label.right <= innerWidth &&
      (label.right <= innerWidth - 200 || label.top >= 68)
  }, {id,x,y}, {timeout:8000})
}

async function move(page:Page, actor:Actor) {
  const {width,height} = page.viewportSize()!
  await page.touchscreen.tap(Math.round(actor.x * width), Math.round(actor.y * height))
}

// Only for writeProbe's temporary game. Neither the host network nor any real account is used.
export async function checkSharedScene(cwd:string, home:string) {
  const local = await openLinked(cwd)
  try {
    const {url} = local
    const browser = await chromium.launch({
      channel:process.env.CONTENT_RSI_V4_BROWSER || 'chrome', env:{...cleanEnv(),HOME:home,TMPDIR:home},
    })
    try {
      const errors:string[] = []
      const entries:string[] = []
      async function join(width:number, height:number, profile:Profile) {
        const context = await browser.newContext({viewport:{width,height}, isMobile:true, hasTouch:true})
        await signIn(context, profile)
        const page = await context.newPage()
        page.on('pageerror', e => errors.push(e.message))
        page.on('request', request => { if (request.url().includes('/matchmake/')) entries.push(request.postDataJSON()?.name) })
        await page.goto(url, {waitUntil:'domcontentloaded'})
        const label = ownHead(page)
        await label.waitFor({state:'visible'})
        const id = await label.getAttribute('data-lp-head')
        assert.ok(id)
        // 出生点随机错开，以画面上的实际位置为准。
        return {page,id,...await position(page.locator('[data-actor="'+id+'"]'))}
      }
      const {page:a,id:first,...home} = await join(400,580,{nickname:'松果🍃'})
      const score = (page:Page, value:number) => page.locator('[data-probe-tap]')
        .filter({hasText:new RegExp('^'+value+'$')}).waitFor({state:'visible',timeout:8000})
      const one = {id:first, name:'松果🍃', ...home}
      await scene(a,first,[one])
      one.x = .66
      one.y = .56
      await move(a,one)
      await a.locator('[data-probe-tap]').tap()
      await score(a,1)
      await scene(a,first,[one])
      // B 的资料在入座后才到，先显示座位名，随后两台手机同时换成昵称。
      let arrive!:() => void
      const {page:b,id:second,...away} = await join(320,568,{nickname:'Orbit',wait:new Promise<void>(ok => { arrive = ok })})
      assert.notEqual(first,second)
      const two = {id:second, name:'Player 2', ...away}
      const both = () => Promise.all([scene(a,first,[one,two]),scene(b,second,[one,two])])
      await both()
      await b.locator('[data-probe-tap]').tap()
      await score(b,1)
      await both()
      arrive()
      two.name = 'Orbit'
      two.x = .26
      two.y = .72
      await move(b,two)
      await both()

      // Drop immediately, inside the SDK's old five-second minimum uptime.
      await local.link('drop')
      for (const page of [a,b]) {
        await page.locator('[data-control-mode=practice]').waitFor({state:'attached',timeout:8000})
        assert.equal(await page.locator('[data-lp-head],[data-actor]').count(),0)
        await page.touchscreen.tap(100,200)
      }
      await local.link('online')
      await both()
      await Promise.all([score(a,1),score(b,1)])
      await a.locator('[data-probe-tap]').tap()
      await score(a,2)
      await score(b,1)
      // 走到右上角，昵称让开官方胶囊并改到脚下。走到左上角，头顶放不下也改到脚下。走回来恢复在头顶。
      for (const [x,y] of [[.9,.06],[.25,.05]]) {
        one.x = x
        one.y = y
        await move(a,one)
        await below(a,first,one)
      }
      one.x = .38
      one.y = .32
      await move(a,one)
      await both()
      await b.close()
      await scene(a,first,[one])
      // 仅在底座样例上等待最后一位玩家的 20 秒保座期真实过期。
      const {before,after} = await reconnect(a,local.link,23600,60000)
      assert.notEqual(after,before,'座位失效后没有自动重连进新房间')
      // 已读到的昵称随重新进房一起带上。
      await names([a],['松果🍃'])
      assert.equal(entries.at(-1),'松果🍃','重新进房时没有带上已读到的昵称')
      // 同一标签页重开地址栏里的地址。上一间房随自己离开而销毁，它不是朋友的邀请，应直接重新入座。
      const address = a.url()
      await a.goto(address, {waitUntil:'domcontentloaded'})
      await mode(a,'live')
      assert.equal(await a.locator('[data-lp-notice="invite"]').count(),0,'重开自己的页面不应停在邀请失败')
      await names([a],['松果🍃'])
      await a.close()
      assert.deepEqual(errors,[])
      console.log('双端通过触控计分、昵称、双向移动、断网恢复、进度保留和离座检查')
      console.log('底座长断网回归通过，全程只显示重连中，座位失效后自动重连进新房间，连接提示已消失。重开自己的页面直接入座')
      await firstJoin(browser, url, local.link)
      console.log('底座首次匹配失败可练习，联网后入座，短断网后回到原房间，连接提示已消失')
      await deadInvite(browser, address)
      console.log('朋友的邀请失效时停在邀请失败，点“匹配其他房间”后入座')
      await managedRetry(browser, url, local.link)
      console.log('Runtime 会话等待重试时，底座用 retry 重新入座，昵称不变')
    } finally { await browser.close() }
  } finally { await local.close() }
}
