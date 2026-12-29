import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { autoRelease } from '../release/automatic.ts'
import { latest, publishTarget, type Product, type Receipt } from '../release/index.ts'
import { commands } from '../release/loopit.ts'
import { pollReadiness } from '../release/readiness.ts'
import { revise } from '../revision.ts'
import { digestSource, readJSON, sha, writeJSON } from '../workshop/files.ts'
import type { Evidence, Game } from '../workshop/ledger.ts'

function setupSingleProd(opts?: { localOnly?: boolean; problem?: string; withServer?: boolean }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'opt-staging-')))
  const games = join(root, 'games')
  const prodHome = join(root, 'prod-home')
  const gameId = '261126-crazy-jump'
  const dir = join(games, gameId)
  const cur = join(dir, 'current')
  mkdirSync(join(cur, 'src'), { recursive: true })
  mkdirSync(join(dir, 'releases'), { recursive: true })
  mkdirSync(prodHome, { recursive: true })
  writeJSON(join(prodHome, 'credentials.json'), { key: 'lpk_prod_123_dummy' })
  writeFileSync(join(cur, 'index.html'), '<h1>v1</h1>')
  writeFileSync(join(cur, 'README.md'), 'Crazy Jump arcade runner.')
  writeFileSync(join(cur, 'src/main.ts'), 'export const v = 1\n')
  writeFileSync(join(cur, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
  writeJSON(join(cur, 'package.json'), { name: 'crazy-jump', scripts: { build: 'echo ok' } })
  if (opts?.withServer) {
    mkdirSync(join(cur, 'server'), { recursive: true })
    writeJSON(join(cur, 'server/package.json'), { name: 'srv' })
  }
  const base = { digest: digestSource(cur), runId: randomUUID(), methodId: 'b'.repeat(64) }
  const profile = sha(prodHome)
  const projectId = randomUUID()
  writeJSON(join(dir, 'game.json'), {
    schemaVersion: 1, gameId, title: 'Crazy Jump', url: 'https://loopit.fun/game/' + projectId,
    createdAt: '2026-12-20T00:00:00.000Z', updatedAt: '2026-12-20T00:00:00.000Z',
    localOnly: opts?.localOnly, problem: opts?.problem,
    status: 'ready', current: base, run: { ...base, phase: 'done', repairs: 0, inputTokens: null, outputTokens: null },
  })
  writeJSON(join(dir, 'releases/prod.json'), {
    ...base, gameId, target: 'prod', projectId, profile, releaseId: randomUUID(),
    taskId: '100', step: 'release-status', status: 'live', checkedAt: '2026-12-20T00:00:00.000Z',
  })
  return { root, games, prodHome, dir, cur, gameId, projectId, profile, base }
}

test('无 staging 的单正式号作品走同一套 revise() 完成改版、发布与回退', async t => {
  const { dir, cur, base, root, projectId } = setupSingleProd()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  let released = 0
  const deps = {
    async verify(): Promise<Evidence> { return { core: 'verified', action: 'legacy-build', steps: 2 } },
    async release(d: string, g: Game) {
      released++
      const prev = latest(d, 'prod')!
      assert.equal(latest(d, 'staging'), undefined)
      const next: Receipt = {
        ...prev, ...g.current!, baseTaskId: prev.taskId, taskId: '200',
        releaseId: randomUUID(), status: 'live', step: 'release-status', checkedAt: 'now',
      }
      writeJSON(join(d, 'releases/prod.json'), next)
      return { staging: undefined, prod: next }
    },
  }
  const run = (...args: string[]) => revise(dir, args, new AbortController().signal, () => {}, deps)
  const prep = await run('--plain')
  assert.deepEqual(prep.releases.map(r => r.target), ['prod'])
  const originalState=readFileSync(join(dir,'revision.json'),'utf8')
  const view=await run('--status')
  assert.ok('releasePlan' in view && view.releasePlan && 'shape' in view.releasePlan)
  assert.equal(view.releasePlan?.shape,'single_keep_both')
  assert.equal(view.releasePlan?.allowRemix,true)
  assert.equal(view.releasePlan?.remotePermission,'not_checked')
  assert.equal(readFileSync(join(dir,'revision.json'),'utf8'),originalState)
  assert.equal(released,0)
  writeFileSync(join(prep.work, 'src/main.ts'), 'export const v = 2\n')
  const v2 = digestSource(prep.work)
  const checked = await run('--check')
  assert.equal(checked.phase, 'checked')
  assert.equal(checked.candidate, v2)
  assert.equal(released, 0)

  const done = await run('--publish')
  assert.equal(released, 1)
  assert.equal(done.phase, 'done')
  assert.equal(digestSource(cur), v2)
  assert.ok(done.previous && digestSource(done.previous) === base.digest)
  assert.equal(readJSON<Receipt>(join(dir, 'releases/prod.json')).projectId, projectId)

  const restore = await run('--restore')
  assert.equal(digestSource(restore.work), base.digest)
})

test('仅测试号的作品可以改版和回退，只发测试号，不碰正式号也不接实验', async t => {
  const { dir, cur, base, root, projectId } = setupSingleProd()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(dir, 'releases/staging.json'), saved = readJSON<Receipt>(join(dir, 'releases/prod.json'))
  rmSync(join(dir, 'releases/prod.json'))
  writeJSON(file, { ...saved, target: 'staging', coverDigest: 'a'.repeat(64) })
  const stops: string[] = []
  const deps = {
    async verify(): Promise<Evidence> { return { core: 'verified', action: 'use', steps: 2 } },
    async release(d: string, g: Game) {
      const prev = latest(d, 'staging')!
      if (!stops.length) { stops.push('lost'); throw Error('paused') }
      if (prev.digest !== g.current!.digest) writeJSON(file, { ...prev, ...g.current!, baseTaskId: prev.taskId, taskId: prev.taskId + '1', releaseId: randomUUID() })
      return { staging: latest(d, 'staging') }
    },
  }
  const run = (...args: string[]) => revise(dir, args, new AbortController().signal, () => {}, deps)
  // 没有写明仅测试号的，是正式号还没发完，照旧拒绝。
  await assert.rejects(run('--plain'), /首发正式端尚未完成/)
  const mark = (stagingOnly: boolean) => writeJSON(join(dir, 'game.json'), { ...readJSON<Game>(join(dir, 'game.json')), stagingOnly })
  mark(true)
  await assert.rejects(run('--card', join(dir, 'card.json')), /实验要在正式号上进行/)
  const prep = await run('--plain')
  assert.equal(prep.project, projectId)
  assert.deepEqual(prep.releases.map(r => r.target), ['staging'])
  const view = await run('--status')
  assert.equal('releasePlan' in view && view.releasePlan?.mode, 'staging')
  writeFileSync(join(prep.work, 'src/main.ts'), 'export const v = 2\n')
  const v2 = digestSource(prep.work)
  await assert.rejects(run('--check','--publish'), /paused/)
  assert.equal(digestSource(cur), base.digest)
  const done = await run('--publish')
  assert.equal(done.phase, 'done')
  assert.equal(digestSource(cur), v2)
  assert.equal(latest(dir, 'staging')?.projectId, projectId)
  assert.equal(latest(dir, 'prod'), undefined)
  const restore = await run('--restore')
  assert.equal(digestSource(restore.work), base.digest)
  // 改版途中转了正式号，基线已经不同，停下核对。
  writeJSON(join(dir, 'releases/prod.json'), { ...saved, projectId: randomUUID() })
  await assert.rejects(run('--check'), /请核对测试端项目和封面/)
})

test('单正式号作品不能通过删除原有检查入口切换为普通构建', async t => {
  const { dir, cur, root } = setupSingleProd()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(cur,'scripts'))
  writeFileSync(join(cur,'scripts/check-workshop.mjs'),'// original')
  const digest = digestSource(cur), game = readJSON<Game>(join(dir,'game.json'))
  game.current!.digest = digest
  writeJSON(join(dir,'game.json'),game)
  writeJSON(join(dir,'releases/prod.json'),{...latest(dir,'prod'),digest})
  const run = (...args: string[]) => revise(dir, args, new AbortController().signal, () => {})
  const prep = await run('--plain')
  rmSync(join(prep.work,'scripts/check-workshop.mjs'))
  await assert.rejects(run('--check'), /1214 底座缺少或改动了.*check-workshop.mjs/)
})

test('localOnly 暂停发布的老作品在 revise --publish 时被直接拦截', async t => {
  const { dir, root } = setupSingleProd({ localOnly: true, problem: 'colleague_readonly_exclusive_hosting' })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  let released = 0
  const deps = {
    async verify(): Promise<Evidence> { return { core: 'verified', action: 'legacy-build', steps: 1 } },
    async release() { released++; throw new Error('must not publish') },
  }
  const run = (...args: string[]) => revise(dir, args, new AbortController().signal, () => {}, deps)
  const prep = await run('--plain')
  writeFileSync(join(prep.work, 'src/main.ts'), 'export const v = 2\n')
  await run('--check')
  await assert.rejects(() => run('--publish'), /暂停发布.*colleague_readonly_exclusive_hosting/)
  await assert.rejects(run('--check','--publish'), /暂停发布.*colleague_readonly_exclusive_hosting/)
  assert.equal(released, 0)
})

for(const mode of ['single','dual','drift','in_review','failed'] as const)
test('正式改版首次送审前核实交付与公开版 '+mode, async t => {
  const { root, dir, gameId, projectId, profile, base } = setupSingleProd({ withServer: false })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const cand = join(root, 'cand')
  mkdirSync(join(cand, 'src'), { recursive: true })
  writeFileSync(join(cand, 'index.html'), '<h1>v2</h1>')
  writeFileSync(join(cand, 'README.md'), 'Crazy Jump arcade runner.')
  writeFileSync(join(cand, 'src/main.ts'), 'export const v = 2\n')
  writeFileSync(join(cand, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
  writeJSON(join(cand, 'package.json'), { name: 'crazy-jump', scripts: { build: 'echo ok' } })
  const v2Digest = digestSource(cand)
  const buildModes: string[] = []
  let published = false
  let sent = 0
  const stubTools: typeof commands = () => ({
    async build(cwd: string) { buildModes.push(existsSync(join(cwd, 'server/package.json')) ? 'multi' : 'solo') },
    async call(cwd: string, name: string, ...args: string[]) {
      if (name === 'release-status') {
        const review=published && mode==='in_review'
        const task = sent || review ? '200' : '100'
        const status=review?'in_review':'live'
        return JSON.stringify({ results: [{ projectId, status, publication: { project_id: projectId, state: status, visibility: 'public', allow_remix:task==='200', task_id: task, build_id: task } }] })
      }
      if (name === 'deploy-colyseus') {
        mkdirSync(join(cwd, '.loopit/local'), { recursive: true })
        writeJSON(join(cwd, '.loopit/local/project.json'), { project_id: projectId, base_task_id: '100' })
        writeJSON(join(cwd, '.loopit/local/delivery.json'), { task_id: '200' })
        return JSON.stringify({ kind: 'game.colyseus', status: 'registered', projectId, deployment: { deployed: true, projectId, taskId: '200' } })
      }
      if (name === 'publish') {
        published = true
        rmSync(join(cwd, '.loopit/local/delivery.json'))
        writeJSON(join(cwd, '.loopit/local/project.json'), { project_id: projectId, base_task_id: '200' })
        return JSON.stringify({ kind: 'game.publication', status: 'published', projectId, task_id: '200', build_id: '200' })
      }
      if (name === 'release') {
        assert.ok(published)
        sent++
        assert.equal(args[args.indexOf('--allow-remix')+1],'true')
        assert.equal(args.includes('--cover'),mode!=='single')
        assert.equal(args.includes('--description'),mode!=='single')
        return JSON.stringify({ results: [{ projectId, status: 'live', publication: { project_id: projectId, state: 'live', visibility: 'public', task_id: '200', build_id: '200' } }] })
      }
      throw new Error('unexpected ' + name)
    },
  })
  const product: Product = { dir, candidate: cand, gameId, runId: base.runId, methodId: base.methodId, digest: v2Digest }
  await assert.rejects(
    () => publishTarget(product, 'prod', { home: root + '/prod-home', profile }, undefined, new AbortController().signal, () => {}, 0, true, stubTools),
    /缺少发布文案或封面/,
  )
  if(mode!=='single'){
    const cover=Buffer.from('fixture'),listing={title:'Title',description:'Game'}
    Object.assign(product,{cover,coverDigest:sha(cover),listing,listingDigest:sha(JSON.stringify(listing))})
    writeJSON(join(dir,'releases/staging.json'),{...latest(dir,'prod'),profile:'other',target:'staging',projectId:randomUUID(),
      digest:v2Digest,coverDigest:product.coverDigest,listingDigest:product.listingDigest})
  }
  let probes=0
  const send=()=>publishTarget(product,'prod',{home:root+'/prod-home',profile,accountId:'acct'},undefined,
    new AbortController().signal,()=>{},0,true,stubTools,{singleProd:mode==='single'},async account=>
      async (state,signal)=>pollReadiness({pid:projectId,task:'200',base:'100',account},async()=>{
        assert.equal(state.taskId,'200')
        assert.ok(published && !sent)
        const busy=++probes===1
        const review=mode==='in_review'
        return {live:{ok:true,owned:true,account,pid:projectId,
          head:{busy,uncommitted:false,baseTaskId:mode==='drift'?'300':'200'},
          publication:{projectId,taskId:review?'200':'100',state:review?'in_review':'live',visibility:'public',auditStatus:'approved'}},
          delivery:{ok:true,projectId,taskId:'200',status:mode==='failed'?'failed':busy?'running':'succeeded'}}
      },signal,[1]))
  if(mode==='drift'||mode==='failed'){
    await assert.rejects(send,/原交付尚未证实就绪/)
    assert.equal(latest(dir,'prod')?.step,'release-preflight')
    assert.equal(sent,0)
    return
  }
  const res=await send()
  if(mode==='in_review'){
    assert.equal(res.status,'in_review')
    assert.equal(sent,0)
    return
  }
  assert.deepEqual(res.readiness?.observations,['delivery_in_progress','ready'])
  assert.equal(res.status, 'live')
  assert.equal(res.taskId, '200')
  assert.equal(sent,1)
  assert.equal(res.priorPublic,'baseline')
  assert.deepEqual(buildModes, ['solo'])
})

test('autoRelease 在仅有 prod 回执时跳过 staging 账号校验且保留原项目校验', async t => {
  const { root, games, prodHome, dir, base } = setupSingleProd({ withServer: false })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const prev = { g: process.env.CONTENT_RSI_V4_GAMES_DIR, p: process.env.CONTENT_RSI_V4_PROD_HOME, s: process.env.CONTENT_RSI_V4_STAGING_HOME }
  process.env.CONTENT_RSI_V4_GAMES_DIR = games
  process.env.CONTENT_RSI_V4_PROD_HOME = prodHome
  delete process.env.CONTENT_RSI_V4_STAGING_HOME
  try {
    const g = readJSON<Game>(join(dir, 'game.json'))
    const r = await autoRelease(dir, g, new AbortController().signal, () => {})
    assert.equal(r.staging, undefined)
    assert.equal(r.prod?.digest, base.digest)
    assert.equal(r.prod?.status, 'live')
  } finally {
    if (prev.g === undefined) delete process.env.CONTENT_RSI_V4_GAMES_DIR; else process.env.CONTENT_RSI_V4_GAMES_DIR = prev.g
    if (prev.p === undefined) delete process.env.CONTENT_RSI_V4_PROD_HOME; else process.env.CONTENT_RSI_V4_PROD_HOME = prev.p
    if (prev.s === undefined) delete process.env.CONTENT_RSI_V4_STAGING_HOME; else process.env.CONTENT_RSI_V4_STAGING_HOME = prev.s
  }
})
