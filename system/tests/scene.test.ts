// 验收没过时留下的现场，以及同一报错出现在第 3 款作品上时停止派返修。
import './drafts.ts'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { gamePath } from '../workshop/files.ts'
import { create } from '../workshop/game.ts'
import { readGame } from '../workshop/ledger.ts'
import { type Request } from '../workshop/opus.ts'
import { runTurns } from '../workshop/produce.ts'
import { progress } from '../workshop/progress.ts'
import { needsDecision, resumeTurns } from '../workshop/resume.ts'
import { late, SetupError } from '../workshop/runtime.ts'
import { failures, keyOf } from '../workshop/scene.ts'
import { restoreSnapshot } from '../workshop/snapshot.ts'
import { noteViewing } from '../review/record.ts'

const thread = 'ab000000-1234-1234-1234-123456789abc'
const signal = new AbortController().signal, noop = () => {}
const passed = async () => ({core:'verified',action:'tap',steps:1} as const)
const shop = '内购自测未通过，修好后用 pnpm -s qa shop 复查。shop 未通过：缺币购买的结果没有返回。明细 .screenshots/qa/shop.log，截图 .screenshots/qa/shop-fail-1.jpg'
const share = '未登录分享页自测未通过，不能公开，修好后用 pnpm -s qa share 复查。share 未通过：第一位玩家已进正式局，但画面只有一种颜色。明细 .screenshots/qa/share.log'

function library(t:TestContext) {
  const root = mkdtempSync(join(tmpdir(),'Content_RSI_v4-scene-'))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  return (id:string) => {
    const g = create(root,'https://example.org/review',{model:'claude-test',effort:'high'},{id,localOnly:true}), dir = gamePath(root,id)
    const prompts:string[] = []
    const engine = async (req:Request) => {
      req.onThread(thread)
      if (!req.thread) {
        noteViewing(req.review!.record,{tool:'review_watch',frames:3,from:0,to:30,duration:80})
        writeFileSync(join(req.cwd,'index.html'),'<button>Tap</button>')
      }
      if (req.prompt.includes('Fix the following acceptance issues within the original integration scope')) prompts.push(req.prompt)
      return {id:thread,result:'ok',tokens:undefined}
    }
    t.after(() => { if (g.draft) rmSync(dirname(g.draft),{recursive:true,force:true}) })
    const run = join(dir,'runs',g.run.runId), copy = join(dir,'work/loopit/.screenshots')
    return {g,dir,run,copy,prompts,engine,
      make:(verifier:Parameters<typeof runTurns>[5]) => runTurns(dir,g,signal,noop,engine,verifier),
      resume:(verifier:Parameters<typeof runTurns>[5]) => resumeTurns(dir,readGame(dir),signal,noop,engine,verifier),
      actions:() => readFileSync(join(dir,'runs.jsonl'),'utf8').trim().split('\n').map(line => JSON.parse(line).action as string)}
  }
}
// 按套件的样子在验收副本里留下日志和截图再失败。
const leave = (cwd:string, files:Record<string,string>) => {
  mkdirSync(join(cwd,'.screenshots/qa'),{recursive:true})
  for (const [name,text] of Object.entries(files)) writeFileSync(join(cwd,'.screenshots/qa',name),text)
}
const failing = (text=shop) => async (cwd:string):Promise<never> => {
  leave(cwd,{'shop.log':'这一次的日志','shop-fail-1.jpg':'这一次的截图'})
  throw new Error(text)
}

test('every failed check keeps its own scene, and the repair is pointed at files that exist', async t => {
  const {make,run,copy,prompts,dir} = library(t)('one')
  let n = 0
  await assert.rejects(make(async cwd => {
    n++
    // The session's own earlier run left files under the same names.
    leave(join(dir,'work/loopit'),{'shop.log':'会话自己的旧日志'})
    leave(cwd,{'shop.log':'第 '+n+' 次','shop-fail-1.jpg':'图 '+n})
    throw new Error(shop)
  }),/failed-2\/shop\.log/)
  assert.deepEqual([1,2].map(k => readFileSync(join(run,'failed-'+k,'shop.log'),'utf8')),['第 1 次','第 2 次'])
  assert.deepEqual([1,2].map(k => readFileSync(join(copy,'failed-'+k,'shop.log'),'utf8')),['第 1 次','第 2 次'])
  assert.equal(prompts.length,1)
  assert.match(prompts[0],/The logs and screenshots of this acceptance run are in loopit\/\.screenshots\/failed-1\/\. Read summary\.md first\..*not by this run/)
  assert.match(prompts[0],/明细 \.screenshots\/failed-1\/shop\.log，截图 \.screenshots\/failed-1\/shop-fail-1\.jpg$/)
  const named = [...prompts[0].matchAll(/\.screenshots\/failed-1\/[\w.-]+/g)].map(m => m[0])
  for (const file of [...named,'.screenshots/failed-1/summary.md']) assert.ok(existsSync(join(dir,'work/loopit',file)),file)
  const summary = readFileSync(join(copy,'failed-1/summary.md'),'utf8')
  for (const part of ['# 第 1 次验收没过','作品内容摘要','检查工具版本','本机负载','缺币购买的结果没有返回','- shop-fail-1.jpg']) assert.ok(summary.includes(part),part)
  assert.match(readGame(dir).problem!,/failed-2\/shop\.log/)
})

test('an interrupted repair resumed on a restored copy still finds the scene it is told about', async t => {
  const {g,dir,copy,engine,prompts} = library(t)('one')
  const drop = async (req:Request) => {
    if (req.prompt.includes('Fix the following acceptance issues within the original integration scope')) throw new Error('network down')
    return engine(req)
  }
  await assert.rejects(runTurns(dir,g,signal,noop,drop,failing()),/network down/)
  restoreSnapshot(dir,readGame(dir))
  assert.ok(!existsSync(copy))
  assert.equal((await resumeTurns(dir,readGame(dir),signal,noop,engine,passed)).status,'ready')
  assert.match(prompts[0],/loopit\/\.screenshots\/failed-1\//)
  assert.equal(readFileSync(join(copy,'failed-1/shop.log'),'utf8'),'这一次的日志')
  assert.deepEqual(readdirSync(join(copy,'failed-1')),['shop-fail-1.jpg','shop.log','summary.md'])
})

test('a timed out attempt is kept before the retry, and a pass afterwards still signs', async t => {
  const one = library(t)('one')
  let n = 0
  const done = await one.make(async cwd => {
    if (n++) return passed()
    leave(cwd,{'share.log':'超时那次'})
    throw late(new Error('share 未通过：50 秒内没有进入正式局'))
  })
  assert.equal(done.status,'ready')
  assert.equal(readFileSync(join(one.run,'failed-1/share.log'),'utf8'),'超时那次')
  assert.match(readFileSync(join(one.run,'failed-1/summary.md'),'utf8'),/超时，随后原样重试了一次/)
  assert.ok(!existsSync(join(one.dir,'current/.screenshots')))
})

test('a scene that cannot be handed over is said so, and stops or local problems leave none', async t => {
  const open = library(t), one = open('one')
  let first = true
  await assert.rejects(one.make(async cwd => {
    if (first) { first = false; symlinkSync(tmpdir(),join(one.dir,'work/loopit/.screenshots')) }
    return failing()(cwd)
  }),/缺币购买的结果没有返回。当次的日志和截图没能放进工作副本，工坊留底在 runs\/[\w-]+\/failed-2$/)
  assert.doesNotMatch(one.prompts[0],/loopit\/\.screenshots|\.screenshots\/qa/)
  const two = open('two')
  await assert.rejects(two.make(async () => { throw new SetupError('工具缺失') }),/工具缺失/)
  assert.deepEqual(readdirSync(two.run).filter(name => name.startsWith('failed-')),[])
  assert.equal(two.prompts.length,0)
})

test('the same failure on a third game holds its repair until someone resumes it', async t => {
  const open = library(t), [a,b,c] = ['one','two','three'].map(open)
  const lost = (id:string) => failing('内购自测未通过。shop 未通过：余额不够时点花费按钮，没有弹出 '+id+' 的收银台。明细 .screenshots/qa/shop.log')
  await assert.rejects(a.make(lost('dust_300')))
  await assert.rejects(b.make(lost('coin_pouch')))
  assert.deepEqual([a.prompts.length,b.prompts.length],[1,1])
  // Ids and numbers differ per game, the failure does not.
  await assert.rejects(c.make(lost('oil_can_12')),/同一报错一天内已出现在 3 款作品上（one、three、two）.*没有派返修/)
  assert.equal(c.prompts.length,0)
  const g = readGame(c.dir)
  assert.equal(g.status,'failed')
  assert.equal(g.run.repairs,0)
  assert.ok(needsDecision(c.dir,g),'队列不能自动续办')
  assert.ok(c.actions().includes('repair-held') && !c.actions().includes('repair-started'))
  assert.equal(progress(c.dir).milestones.at(-1)?.action,'repair-held')
  assert.ok(existsSync(join(c.copy,'failed-1/shop.log')))
  // Someone looked at it and resumed: recheck first, then the usual single repair.
  await assert.rejects(c.resume(lost('oil_can_12')),/没有弹出 oil_can_12 的收银台/)
  assert.equal(c.prompts.length,1)
  assert.equal(readGame(c.dir).run.repairs,1)
  // Once the tool is fixed the recheck passes without any repair.
  const d = open('four')
  await assert.rejects(d.make(lost('gem_1')),/没有派返修/)
  assert.equal((await d.resume(passed)).status,'ready')
  assert.equal(d.prompts.length,0)
})

test('a game with its own problem is repaired, and told which failure is probably not its own', async t => {
  const open = library(t), both = async (cwd:string):Promise<never> => {
    leave(cwd,{'shop.log':'a','shop-fail-1.jpg':'b','share.log':'c'})
    throw failures(new Error(shop+'；'+share),[shop,share])
  }
  for (const id of ['one','two']) await assert.rejects(open(id).make(failing()))
  const c = open('three')
  await assert.rejects(c.make(both))
  assert.equal(c.prompts.length,1)
  assert.match(c.prompts[0],/“内购自测未通过.*缺币购买的结果没有返回” has already appeared on 3 games within one day and may be a problem with the checking tool\. Do not change this game for it/)
  assert.doesNotMatch(c.prompts[0],/“未登录分享页自测未通过/)
})

test('old failures and failures under another version of the checks do not count', async t => {
  const open = library(t), games = ['one','two'].map(open)
  for (const game of games) await assert.rejects(game.make(failing()))
  const change = (game:typeof games[number], edit:object) => {
    for (const name of readdirSync(game.run).filter(name => name.startsWith('failed-'))) {
      const file = join(game.run,name,'scene.json')
      writeFileSync(file,JSON.stringify({...JSON.parse(readFileSync(file,'utf8')),...edit}))
    }
  }
  change(games[0],{tools:'before the fix'})
  const c = open('three')
  await assert.rejects(c.make(failing()))
  assert.equal(c.prompts.length,1)
  change(games[1],{at:new Date(Date.now()-25*60*60*1000).toISOString()})
  const d = open('four')
  await assert.rejects(d.make(failing()))
  assert.equal(d.prompts.length,1)
})

test('failures are compared without ids, numbers and paths, and stay apart when the text differs', () => {
  const same = (x:string, y:string) => assert.equal(keyOf(x),keyOf(y))
  same(shop,shop.replace('shop-fail-1.jpg','shop-fail-2.jpg'))
  same('shop 未通过：余额不够时点花费按钮，没有弹出 dust_300 的收银台。明细 a','shop 未通过：余额不够时点花费按钮，没有弹出 coin_pouch 的收银台。明细 b')
  same('两个独立客户端未同时在同一房间的正式局：房间 13wI4cGW0 / 无（未在正式局）','两个独立客户端未同时在同一房间的正式局：房间 odrIWqUHm / 无（未在正式局）')
  same('首个核心操作回放未通过：正式局中找不到标记。页面报错：x is not defined','首个核心操作回放未通过：正式局中找不到标记')
  assert.notEqual(keyOf(shop),keyOf(share))
  assert.notEqual(keyOf("src/Game.tsx(12,3): error TS2304: Cannot find name 'foo'"),keyOf("src/view.ts(12,3): error TS2304: Cannot find name 'foo'"))
})
