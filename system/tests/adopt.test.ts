import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { adoptCommand, readAdopted, registerAdopted, reviseAdopted } from '../adopt.ts'
import { latest, publishTarget, type Product, type Receipt } from '../release/index.ts'
import { commands } from '../release/loopit.ts'
import { digestSource, sha, writeJSON } from '../workshop/files.ts'
import { revise } from '../revision.ts'

function withTempProdEnv<T>(fn: (ctx: { root: string; games: string; prodHome: string; profile: string }) => Promise<T>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'adopt-test-')))
  const games = join(root, 'games')
  const prodHome = join(root, 'prod-home')
  mkdirSync(games, { recursive: true })
  mkdirSync(prodHome, { recursive: true })
  writeJSON(join(prodHome, 'credentials.json'), { key: 'lpk_prod_123456_dummy' })
  const prev = {
    games: process.env.CONTENT_RSI_V4_GAMES_DIR,
    prod: process.env.CONTENT_RSI_V4_PROD_HOME,
    bin: process.env.CONTENT_RSI_V4_LOOPIT_BIN,
  }
  process.env.CONTENT_RSI_V4_GAMES_DIR = games
  process.env.CONTENT_RSI_V4_PROD_HOME = prodHome
  delete process.env.CONTENT_RSI_V4_LOOPIT_BIN
  return fn({ root, games, prodHome, profile: sha(prodHome) }).finally(() => {
    if (prev.games === undefined) delete process.env.CONTENT_RSI_V4_GAMES_DIR; else process.env.CONTENT_RSI_V4_GAMES_DIR = prev.games
    if (prev.prod === undefined) delete process.env.CONTENT_RSI_V4_PROD_HOME; else process.env.CONTENT_RSI_V4_PROD_HOME = prev.prod
    if (prev.bin === undefined) delete process.env.CONTENT_RSI_V4_LOOPIT_BIN; else process.env.CONTENT_RSI_V4_LOOPIT_BIN = prev.bin
    rmSync(root, { recursive: true, force: true })
  })
}

function makeSource(dir: string, version: string, opts?: { withServer?: boolean; withDock?: boolean }) {
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'index.html'), `<h1>${version}</h1>`)
  writeFileSync(join(dir, 'src/main.ts'), `export const version = ${JSON.stringify(version)}\n`)
  writeFileSync(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
  writeJSON(join(dir, 'package.json'), {
    name: 'legacy-sample',
    scripts: { build: 'node -e "console.log(1)"' },
  })
  if (opts?.withServer) {
    mkdirSync(join(dir, 'server'), { recursive: true })
    writeJSON(join(dir, 'server/package.json'), { name: 'legacy-server' })
  }
  if (opts?.withDock) {
    mkdirSync(join(dir, 'backend/src'), { recursive: true })
    writeFileSync(join(dir, 'backend/src/handler.ts'), 'export default () => ({})\n')
  }
}

test('adopt 登记身份卡、保留回退基线、支持暂停与恢复发布', async () => {
  await withTempProdEnv(async ({ root, games, profile }) => {
    const src = join(root, 'src-v1')
    makeSource(src, 'v1', { withServer: false, withDock: true })
    const gameDir = join(games, '261126-climb-and-jump')
    const pid = randomUUID()
    const doc = registerAdopted(gameDir, {
      projectId: pid, accountId: 'bingg', taskId: '2132845997397663744',
      title: 'Climb and Jump', from: src,
    })
    assert.equal(doc.projectId, pid.toLowerCase())
    assert.equal(doc.profile, profile)
    assert.equal(doc.hasServer, false)
    assert.equal(doc.hasDock, true)
    assert.equal(doc.publishEnabled, true)
    assert.deepEqual(doc.pauseReasons, [])
    assert.equal(digestSource(join(gameDir, 'current')), digestSource(join(gameDir, 'origin/baseline')))
    assert.equal(latest(gameDir, 'prod')?.taskId, '2132845997397663744')

    // 暂停后必须阻止发布
    const paused = adoptCommand(gameDir, ['--pause', 'v3_open_order'])
    assert.equal(paused.publishEnabled, false)
    assert.deepEqual(paused.pauseReasons, ['v3_open_order'])

    // 恢复发布
    const resumed = adoptCommand(gameDir, ['--enable-publish'])
    assert.equal(resumed.publishEnabled, true)
    assert.deepEqual(resumed.pauseReasons, [])

    // 缺失源码与任务号时自动暂停，且不能强行开启发布
    const brokenDir = join(games, 'bubble-island')
    registerAdopted(brokenDir, {
      projectId: randomUUID(), accountId: 'bingg', title: 'Bubble Island', pauseReasons: ['in_review'],
    })
    const broken = readAdopted(brokenDir)
    assert.equal(broken.publishEnabled, false)
    assert.ok(broken.pauseReasons.includes('in_review'))
    assert.ok(broken.pauseReasons.includes('missing_source_baseline'))
    assert.ok(broken.pauseReasons.includes('missing_live_task_id'))
    assert.throws(() => adoptCommand(brokenDir, ['--enable-publish']), /缺少源码基线/)
  })
})

test('adopt 原地升级已存在目录，拒绝误覆盖不同基线和换 projectId', async () => {
  await withTempProdEnv(async ({ root, games }) => {
    const existing = join(games, '261125-critter-cast')
    makeSource(join(existing, 'current'), 'v1')
    mkdirSync(join(existing, 'experiments'), { recursive: true })
    writeFileSync(join(existing, 'experiments/note.txt'), 'keep-me')
    const pid = randomUUID()
    registerAdopted(existing, { projectId: pid, accountId: 'bingg', taskId: '1001', title: 'Critter Cast' })
    assert.equal(readFileSync(join(existing, 'experiments/note.txt'), 'utf8'), 'keep-me')

    // 换 projectId 必须拒绝
    assert.throws(() => registerAdopted(existing, {
      projectId: randomUUID(), accountId: 'bingg', taskId: '1002', title: 'Critter Cast',
    }), /不同 projectId/)

    // 不同源目录未显式 --replace-baseline 必须拒绝
    const srcV2 = join(root, 'src-v2')
    makeSource(srcV2, 'v2')
    assert.throws(() => registerAdopted(existing, {
      projectId: pid, accountId: 'bingg', taskId: '1002', title: 'Critter Cast', from: srcV2,
    }), /--replace-baseline/)
  })
})

test('reviseAdopted 支持单正式号发布、暂停拦截、原子切换和 --restore 回退', async () => {
  await withTempProdEnv(async ({ root, games }) => {
    const src = join(root, 'src-v1')
    makeSource(src, 'v1', { withServer: false, withDock: false })
    const gameDir = join(games, '261126-crazy-jump')
    const pid = randomUUID()
    registerAdopted(gameDir, { projectId: pid, accountId: 'bingg', taskId: '1000', title: 'Crazy Jump', from: src })

    const prep = await reviseAdopted(gameDir, { plain: true }, new AbortController().signal, () => {})
    assert.equal(prep.adopted, true)
    assert.equal(prep.phase, 'editing')
    const v1Digest = digestSource(join(gameDir, 'current'))

    // 改动副本并直接模拟已验收（无需运行真实 pnpm）
    writeFileSync(join(prep.work, 'src/main.ts'), 'export const version = "v2"\n')
    const v2Digest = digestSource(prep.work)
    const revFile = join(gameDir, 'adopted-revision.json')
    writeJSON(revFile, { id: prep.work.split('/').at(-2), phase: 'checked', baseDigest: v1Digest, baseTaskId: '1000', nextDigest: v2Digest })

    // 暂停状态下禁止发布
    adoptCommand(gameDir, ['--pause', 'pull_base_mismatch'])
    await assert.rejects(
      () => reviseAdopted(gameDir, { publish: true }, new AbortController().signal, () => {}, {
        publish: async () => { throw new Error('should not be called') },
      }),
      /暂停发布.*pull_base_mismatch/,
    )

    // 恢复后通过单正式号发布通道更新并切换 current/
    adoptCommand(gameDir, ['--enable-publish'])
    let calls = 0
    const done = await reviseAdopted(gameDir, { publish: true }, new AbortController().signal, () => {}, {
      publish: async (dir, adopted, candidate, digest, runId) => {
        calls++
        assert.equal(dir, gameDir)
        assert.equal(digest, v2Digest)
        assert.equal(digestSource(candidate), v2Digest)
        const r: Receipt = {
          gameId: adopted.gameId, runId, methodId: 'adopted', digest,
          releaseId: randomUUID(), target: 'prod', profile: adopted.profile,
          projectId: adopted.projectId, taskId: '2000', status: 'live',
          step: 'release-status', checkedAt: new Date().toISOString(),
        }
        writeJSON(join(dir, 'releases/prod.json'), r)
        return r
      },
    })
    assert.equal(calls, 1)
    assert.equal(done.phase, 'done')
    assert.equal(digestSource(join(gameDir, 'current')), v2Digest)
    assert.equal(readAdopted(gameDir).taskId, '2000')
    assert.ok(done.previous && digestSource(done.previous) === v1Digest)

    // revise() 总入口会自动识别 adopted.json，不再报旧档禁止发布
    const viaRevise = await revise(gameDir, ['--status'], new AbortController().signal, () => {})
    assert.equal((viaRevise as { adopted?: boolean }).adopted, true)

    // --restore 可以从 previous/ 准备回退副本
    const restore = await reviseAdopted(gameDir, { restore: true }, new AbortController().signal, () => {})
    assert.equal(restore.phase, 'editing')
    assert.equal(digestSource(restore.work), v1Digest)
  })
})

test('publishTarget 单正式号模式跳过 staging、允许省略封面和简介且兼容无 server/ 构建；双端模式仍严格拦截', async () => {
  await withTempProdEnv(async ({ games, prodHome, profile }) => {
    const dir = join(games, 'game_1214_0001')
    const cur = join(dir, 'current')
    makeSource(cur, 'v1', { withServer: false, withDock: false })
    const digest = digestSource(cur)
    const pid = randomUUID()
    mkdirSync(join(dir, 'releases'), { recursive: true })
    writeJSON(join(dir, 'releases/prod.json'), {
      gameId: 'game_1214_0001', runId: 'adopted-baseline', methodId: 'adopted', digest: '0'.repeat(64),
      releaseId: randomUUID(), target: 'prod', profile, projectId: pid, taskId: '100',
      status: 'live', step: 'release-status', checkedAt: 'now',
    })
    const calls: string[][] = []
    const buildFolders: string[] = []
    const stubTools: typeof commands = () => ({
      async build(cwd: string) {
        buildFolders.push(existsSync(join(cwd, 'server/package.json')) ? 'with-server' : 'client-only')
      },
      async call(cwd: string, name: string, ...args: string[]) {
        calls.push([name, ...args])
        if (name === 'release-status') {
          const isBefore = !calls.some(c => c[0] === 'publish')
          const task = isBefore ? '100' : '200'
          return JSON.stringify({ results: [{ projectId: pid, status: 'live', publication: { project_id: pid, state: 'live', visibility: 'public', task_id: task, build_id: task } }] })
        }
        if (name === 'deploy-colyseus') {
          mkdirSync(join(cwd, '.loopit/local'), { recursive: true })
          writeJSON(join(cwd, '.loopit/local/project.json'), { project_id: pid, base_task_id: '100' })
          writeJSON(join(cwd, '.loopit/local/delivery.json'), { task_id: '200' })
          return JSON.stringify({ kind: 'game.colyseus', status: 'registered', projectId: pid, deployment: { deployed: true, projectId: pid, taskId: '200' } })
        }
        if (name === 'publish') {
          rmSync(join(cwd, '.loopit/local/delivery.json'))
          writeJSON(join(cwd, '.loopit/local/project.json'), { project_id: pid, base_task_id: '200' })
          return JSON.stringify({ kind: 'game.publication', status: 'published', projectId: pid, task_id: '200', build_id: '200' })
        }
        if (name === 'release') {
          assert.ok(!args.includes('--cover'), '未指定封面时应省略 --cover 保留线上封面')
          assert.ok(!args.includes('--description'), '未指定简介时应省略 --description 保留线上简介')
          return JSON.stringify({ results: [{ projectId: pid, status: 'live', publication: { project_id: pid, state: 'live', visibility: 'public', task_id: '200', build_id: '200' } }] })
        }
        throw new Error('unexpected call: ' + name)
      },
    })

    const product: Product = { dir, candidate: cur, gameId: 'game_1214_0001', runId: randomUUID(), methodId: 'adopted', digest }
    // 默认双端模式仍拒绝缺封面/缺测试号
    await assert.rejects(
      () => publishTarget(product, 'prod', { home: prodHome, profile }, undefined, new AbortController().signal, () => {}, 0, true, stubTools),
      /缺少发布文案或封面/,
    )

    // 单正式号模式正常发布
    const live = await publishTarget(product, 'prod', { home: prodHome, profile }, undefined, new AbortController().signal, () => {}, 0, true, stubTools, { singleProd: true })
    assert.equal(live.status, 'live')
    assert.equal(live.taskId, '200')
    assert.deepEqual(buildFolders, ['client-only'])
  })
})
