// 固定样例回归：拿两款样例走一遍真正的验收，用的就是签收作品的那几个函数。
// 好样例集中了误判过的情形，必须全部通过。坏样例必须被拦下，免得检查放得太松也算通过。
// 新一版工坊用于新作之前自动跑一次。开发时用 npm run test:samples。
import { constants, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { verify, verifyShare, verifyShop } from '../workshop/check.ts'
import { verifyDock } from '../workshop/dockCheck.ts'
import { installBase } from '../workshop/foundation.ts'
import { heavy } from '../workshop/heavy.ts'
import { isLate, safeLine, type Report } from '../workshop/runtime.ts'
import { verifyPlay } from '../workshop/touch.ts'
import { writeProbe } from './game.ts'
import { enableCommerce } from './shop.ts'

function edit(cwd:string, file:string, from:string, to:string) {
  const path = join(cwd,file), text = readFileSync(path,'utf8')
  if (!text.includes(from)) throw new Error('样例与底座对不上：'+file+' 里没有 '+from.slice(0,60))
  writeFileSync(path,text.replace(from,to))
}
// 误判过的情形：操作键贴着屏幕最下方；一屏六个缺币按钮连着点，埋点必然超限；消耗品排在商品表最前。
function good(work:string) {
  installBase(work)
  const cwd = join(work,'loopit')
  writeProbe(cwd)
  enableCommerce(cwd)
  edit(cwd,'src/Game.tsx','top:"calc(var(--safe-top) + 8px)", left:8,','bottom:4, left:"45%",')
  edit(cwd,'src/Game.tsx','<button data-probe-spend data-lp-short','<div className="absolute left-0 top-40 grid grid-cols-3 gap-2">{[0, 1, 2, 3, 4, 5].map(n => <button key={n} data-probe-spend data-lp-short')
  edit(cwd,'src/Game.tsx','className="absolute bottom-0 left-0 rounded-full','className="rounded-full')
  edit(cwd,'src/Game.tsx','}}>300</button></div></>','}}>300</button>)}</div></div></>')
  edit(cwd,'qa/game.mjs','export default {\n',"export default {\n  ledger: page => page.locator('[data-probe-coins]').innerText(),\n")
  const catalog = join(cwd,'public/commerce.json'), listed = JSON.parse(readFileSync(catalog,'utf8'))
  writeFileSync(catalog,JSON.stringify({...listed,products:listed.products.toReversed()},null,2))
  return cwd
}
// 坏法各犯一处：余额不够时花费按钮点不了，核心操作从不记录，后端接口有类型错误。
function bad(from:string, to:string) {
  cpSync(from,to,{recursive:true,verbatimSymlinks:true,mode:constants.COPYFILE_FICLONE})
  edit(to,'src/Game.tsx','disabled={!commerce.canBuy}','disabled')
  edit(to,'src/Game.tsx',"score === 1) game.firstAction","score === -1) game.firstAction")
  const extend = join(to,'backend/src/extend.ts')
  writeFileSync(extend,readFileSync(extend,'utf8')+"\nexport const broken: number = 'oops';\n")
  return to
}

async function samples(signal:AbortSignal, log:Report) {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'Content_RSI_v4-samples-')))
  try {
    mkdirSync(join(root,'good'))
    const cwd = good(join(root,'good'))
    // 工具包或网络有问题时在这里停下，算没跑成，不算这一版不好。
    await verifyDock(cwd,signal,log)
    await verify(cwd,signal,log)
    const broken = bad(cwd,join(root,'bad'))
    const problems:string[] = [], slow:string[] = []
    const passes = async (name:string, work:Promise<unknown>) => {
      try { await work } catch (e) { (isLate(e) ? slow : problems).push('好样例的'+name+'没通过：'+(e as Error).message) }
    }
    const refused = async (name:string, work:Promise<unknown>, expected:RegExp) => {
      try { await work } catch (e) {
        if (!expected.test((e as Error).message)) (isLate(e) ? slow : problems).push('坏样例的'+name+'没过，但原因不对：'+(e as Error).message)
        return
      }
      problems.push('坏样例的'+name+'没有被拦下')
    }
    const quiet = () => {}
    // 结论里写着“没有核对”的，等于跳过了一步，也不算通过。
    const whole = async (check:(log:Report) => Promise<unknown>) => {
      let line = ''
      await check(text => { line = text; log(text) })
      if (line.includes('没有核对')) throw new Error('有步骤被跳过：'+line)
    }
    await Promise.all([
      passes('双端同房和首个核心操作',verifyPlay(cwd,signal,log).then(e => { if (e.core!=='verified') throw new Error(e.problem) })),
      passes('内购',whole(say => verifyShop(cwd,signal,say))),
      passes('未登录分享页',whole(say => verifyShare(cwd,signal,say))),
      refused('云存档类型检查',verifyDock(broken,signal,quiet),/backend\/src\/extend\.ts:\d+ TS2322/),
      refused('内购',verifyShop(broken,signal,quiet),/花费按钮被禁用/),
      refused('未登录分享页',verifyShare(broken,signal,quiet),/做不了首个核心操作/),
    ])
    return {problems,slow}
  } finally { rmSync(root,{recursive:true,force:true}) }
}

/** library 给出时和作品的验收共用名额，不和它们抢本机资源。到点没跑完的多半是本机太慢，重来一次。 */
export async function runSamples(signal:AbortSignal, log:Report, library?:string) {
  const once = () => library ? heavy(library,signal,log,() => samples(signal,log)) : samples(signal,log)
  let {problems,slow} = await once()
  if (!problems.length && slow.length) {
    log('固定样例有检查超时，可能是本机太慢，原样重试一次')
    ;({problems,slow} = await once())
  }
  return {problems:[...problems,...slow],slow:!problems.length && !!slow.length}
}

if (import.meta.main ?? process.argv[1]===import.meta.filename) {
  const stop = new AbortController(), log = (line:string) => console.error(safeLine(line)), started = Date.now()
  for (const event of ['SIGINT','SIGTERM'] as const) process.once(event,() => stop.abort())
  try {
    const {problems,slow} = await runSamples(stop.signal,log,process.argv[2])
    console.log(JSON.stringify({passed:!problems.length,...(slow ? {slow} : {}),seconds:Math.round((Date.now()-started)/1000),problems:problems.map(safeLine)}))
    if (problems.length) process.exitCode = 1
  } catch (e) {
    // 没跑成说明不了这一版好不好，和没通过分开。
    console.error(safeLine('固定样例没有跑成：'+((e as Error)?.message ?? e)))
    process.exitCode = 2
  }
}
