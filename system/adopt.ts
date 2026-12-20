import { randomUUID } from 'node:crypto'
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { assertDigest, copySource, digestSource, readJSON, sha, writeJSON } from './workshop/files.ts'
import { cleanEnv, run, safeLine, type Report } from './workshop/runtime.ts'
import { resolveOfficialAccount } from './release/accounts.ts'
import { latest, publishTarget, type Product, type Receipt } from './release/index.ts'
import { readListing, type Listing } from './release/listing.ts'
import { check, checkBundle, commands, id, regular } from './release/loopit.ts'
import { coverFile, readPin } from './release/pin.ts'
import { bindCard, checkKit, experiments, groups, type Card } from './trial.ts'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DIGEST_RE = /^[a-f0-9]{64}$/
const RUN_ID_RE = /^[a-f0-9-]{36}$/
const METHOD_ID = 'adopted'

export type Adopted = {
  schemaVersion: 1
  gameId: string
  projectId: string
  accountId: string
  profile: string
  taskId?: string
  sourceDigest?: string
  originTaskId?: string
  title: string
  coverDigest?: string
  hasServer: boolean
  hasDock: boolean
  publishEnabled: boolean
  pauseReasons: string[]
  source?: string
  adoptedAt: string
  updatedAt: string
}

type AdoptedRevision = {
  id: string
  phase: 'editing' | 'checked' | 'publishing' | 'switching' | 'done' | 'cancelled'
  baseDigest: string
  baseTaskId: string
  nextDigest?: string
  cardHash?: string
  checks?: string[]
}

export type AdoptedPublishDeps = {
  publish: (dir: string, adopted: Adopted, candidate: string, digest: string, runId: string,
    signal: AbortSignal, log: Report) => Promise<Receipt>
}

export const adoptedPath = (dir: string) => join(dir, 'adopted.json')
const revisionPath = (dir: string) => join(dir, 'adopted-revision.json')
const revisionDir = (dir: string, revId: string) => join(dir, 'revisions', revId)
const prodReceiptPath = (dir: string) => join(dir, 'releases', 'prod.json')

export function isAdopted(dir: string) {
  return !!lstatSync(adoptedPath(dir), { throwIfNoEntry: false })
}

export function readAdopted(dir: string): Adopted {
  const file = adoptedPath(dir)
  regular(file, '接管身份卡 adopted.json', 65536)
  const doc = readJSON<Adopted>(file)
  check(doc?.schemaVersion === 1 && doc.gameId === basename(dir), '接管身份卡与目录不符')
  check(UUID_RE.test(doc.projectId), '接管身份卡 projectId 无效')
  id(doc.accountId, '正式号别名')
  check(DIGEST_RE.test(doc.profile), '接管身份卡 profile 无效')
  check(typeof doc.title === 'string' && doc.title.trim().length > 0, '接管身份卡缺少标题')
  check(typeof doc.publishEnabled === 'boolean' && Array.isArray(doc.pauseReasons), '接管身份卡发布状态异常')
  if (doc.taskId !== undefined) id(doc.taskId, '线上任务号')
  if (doc.sourceDigest !== undefined) check(DIGEST_RE.test(doc.sourceDigest), '接管身份卡 sourceDigest 无效')
  if (doc.coverDigest !== undefined) check(DIGEST_RE.test(doc.coverDigest), '接管身份卡 coverDigest 无效')
  return doc
}

function writeAdopted(dir: string, doc: Adopted) {
  doc.updatedAt = new Date().toISOString()
  writeJSON(adoptedPath(dir), doc)
  return doc
}

function optionalListing(source: string): { listing: Listing; listingDigest: string } | undefined {
  if (!existsSync(join(source, 'release.en.json'))) return undefined
  const listing = readListing(source)
  return { listing, listingDigest: sha(JSON.stringify(listing)) }
}

function optionalCover(dir: string, gameId: string, adopted: Adopted): { cover: Buffer; coverDigest: string } | undefined {
  const pin = readPin(dir, gameId)
  const digest = pin?.digest ?? adopted.coverDigest
  if (!digest) return undefined
  const file = coverFile(dir, digest)
  regular(file, '已固定的封面', 10 * 1024 * 1024)
  const cover = readFileSync(file)
  check(sha(cover) === digest, '封面存档与摘要不符，停止发布')
  return { cover, coverDigest: digest }
}

function ensureBaselineReceipt(dir: string, doc: Adopted) {
  if (!doc.taskId || !doc.sourceDigest) return undefined
  const prev = latest(dir, 'prod')
  if (prev) {
    check(prev.projectId === doc.projectId && prev.profile === doc.profile && prev.gameId === doc.gameId,
      '已有正式回执与接管身份卡冲突')
    return prev
  }
  const receipt: Receipt = {
    gameId: doc.gameId,
    runId: 'adopted-baseline',
    methodId: METHOD_ID,
    digest: doc.sourceDigest,
    releaseId: randomUUID(),
    target: 'prod',
    profile: doc.profile,
    projectId: doc.projectId,
    taskId: doc.taskId,
    coverDigest: doc.coverDigest,
    status: 'live',
    step: 'release-status',
    checkedAt: doc.adoptedAt,
  }
  mkdirSync(join(dir, 'releases'), { recursive: true, mode: 0o700 })
  writeJSON(prodReceiptPath(dir), receipt)
  return receipt
}

export type RegisterOptions = {
  projectId: string
  accountId: string
  taskId?: string
  title: string
  from?: string
  replaceBaseline?: boolean
  pauseReasons?: string[]
  source?: string
}

// 登记或原地升级已有作品目录。仅写入本机私有档案，不接触任何 V3 文件或线上接口。
export function registerAdopted(dir: string, opts: RegisterOptions): Adopted {
  const gameId = basename(dir)
  check(UUID_RE.test(opts.projectId), '请提供有效的正式项目 UUID (--project)')
  id(opts.accountId, '正式号别名')
  if (opts.taskId !== undefined) id(opts.taskId, '线上任务号')
  const title = opts.title.trim()
  check(title.length > 0, '请提供作品标题 (--title)')

  const existing = isAdopted(dir) ? readAdopted(dir) : undefined
  if (existing) {
    check(existing.projectId === opts.projectId.toLowerCase(), '已有身份卡绑定了不同 projectId，禁止覆盖')
  }
  const { prod } = resolveOfficialAccount(opts.accountId, existing?.profile)
  mkdirSync(dir, { recursive: true, mode: 0o700 })

  const curDir = join(dir, 'current')
  const originDir = join(dir, 'origin')
  let sourceDigest: string | undefined = existing?.sourceDigest

  if (opts.from) {
    const srcRoot = resolve(opts.from)
    check(lstatSync(srcRoot, { throwIfNoEntry: false })?.isDirectory(), '源目录不存在或不是目录：' + srcRoot)
    const srcDigest = digestSource(srcRoot)
    if (existsSync(curDir)) {
      const curDigest = digestSource(curDir)
      if (curDigest !== srcDigest) {
        check(opts.replaceBaseline, '目标 current/ 已存在且与源目录不一致，如确认替换请显式传 --replace-baseline')
        const backup = join(dir, 'origin', 'replaced-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + curDigest.slice(0, 8))
        mkdirSync(originDir, { recursive: true, mode: 0o700 })
        renameSync(curDir, backup)
      }
    }
    if (!existsSync(curDir)) {
      const stage = join(dir, '.adopt-stage-' + randomUUID())
      try {
        copySource(srcRoot, stage)
        assertDigest(stage, srcDigest)
        renameSync(stage, curDir)
      } finally {
        if (existsSync(stage)) rmSync(stage, { recursive: true, force: true })
      }
    }
    sourceDigest = srcDigest
  } else if (existsSync(curDir)) {
    sourceDigest = digestSource(curDir)
  }

  // 确保有一份只读回退基线记录（origin/current-baseline）。
  if (sourceDigest && existsSync(curDir)) {
    const baseline = join(originDir, 'baseline')
    if (!existsSync(baseline)) {
      mkdirSync(originDir, { recursive: true, mode: 0o700 })
      const stage = join(originDir, '.baseline-stage-' + randomUUID())
      try {
        copySource(curDir, stage)
        assertDigest(stage, sourceDigest)
        renameSync(stage, baseline)
      } finally {
        if (existsSync(stage)) rmSync(stage, { recursive: true, force: true })
      }
    }
  }

  const pauseReasons = [...new Set((opts.pauseReasons ?? []).map(s => s.trim()).filter(Boolean))]
  if (!sourceDigest) pauseReasons.push('missing_source_baseline')
  if (!opts.taskId) pauseReasons.push('missing_live_task_id')
  const uniquePauses = [...new Set(pauseReasons)]
  const hasServer = existsSync(join(curDir, 'server/package.json'))
  const hasDock = existsSync(join(curDir, 'backend/src/handler.ts'))
  const pin = readPin(dir, gameId)
  const now = new Date().toISOString()

  const doc: Adopted = {
    schemaVersion: 1,
    gameId,
    projectId: opts.projectId.toLowerCase(),
    accountId: prod.accountId,
    profile: prod.profile,
    taskId: opts.taskId ?? existing?.taskId,
    sourceDigest,
    originTaskId: existing?.originTaskId ?? opts.taskId,
    title,
    coverDigest: pin?.digest ?? existing?.coverDigest,
    hasServer,
    hasDock,
    publishEnabled: uniquePauses.length === 0,
    pauseReasons: uniquePauses,
    source: opts.source ?? existing?.source ?? 'v3_adopt',
    adoptedAt: existing?.adoptedAt ?? now,
    updatedAt: now,
  }
  writeAdopted(dir, doc)
  if (doc.taskId && doc.sourceDigest && !uniquePauses.some(r => r === 'missing_source_baseline' || r === 'missing_live_task_id')) {
    ensureBaselineReceipt(dir, doc)
  }
  return doc
}

export function adoptSummary(dir: string) {
  const doc = readAdopted(dir)
  const prod = latest(dir, 'prod')
  const rev = existsSync(revisionPath(dir)) ? readJSON<AdoptedRevision>(revisionPath(dir)) : undefined
  return {
    gameId: doc.gameId,
    adopted: true,
    projectId: doc.projectId,
    accountId: doc.accountId,
    taskId: doc.taskId ?? null,
    sourceDigest: doc.sourceDigest ?? null,
    title: doc.title,
    hasServer: doc.hasServer,
    hasDock: doc.hasDock,
    publishEnabled: doc.publishEnabled,
    pauseReasons: doc.pauseReasons,
    revision: rev ? { id: rev.id, phase: rev.phase } : null,
    prodReceipt: prod ? { status: prod.status, step: prod.step, taskId: prod.taskId, digest: prod.digest } : null,
  }
}

export function adoptCommand(dir: string, args: string[]) {
  const { values: v } = parseArgs({
    args,
    options: {
      register: { type: 'boolean' },
      status: { type: 'boolean' },
      'enable-publish': { type: 'boolean' },
      pause: { type: 'string' },
      project: { type: 'string' },
      account: { type: 'string' },
      task: { type: 'string' },
      title: { type: 'string' },
      from: { type: 'string' },
      'replace-baseline': { type: 'boolean' },
      'pause-reason': { type: 'string', multiple: true },
      source: { type: 'string' },
    },
  })
  const modes = [v.register, v.status, v['enable-publish'], v.pause !== undefined].filter(Boolean).length
  check(modes === 1, 'adopt 只接受 --register、--status、--enable-publish 或 --pause <原因> 之一')

  if (v.status) return adoptSummary(dir)

  if (v.register) {
    check(v.project && v.account && v.title, 'adopt --register 需提供 --project、--account 和 --title')
    const pauses = (v['pause-reason'] ?? []).flatMap(s => s.split(',')).map(s => s.trim()).filter(Boolean)
    registerAdopted(dir, {
      projectId: v.project,
      accountId: v.account,
      taskId: v.task,
      title: v.title,
      from: v.from,
      replaceBaseline: !!v['replace-baseline'],
      pauseReasons: pauses,
      source: v.source,
    })
    return adoptSummary(dir)
  }

  const doc = readAdopted(dir)
  if (v.pause !== undefined) {
    const extra = v.pause.split(',').map(s => s.trim()).filter(Boolean)
    check(extra.length > 0, '--pause 需写明暂停原因')
    doc.pauseReasons = [...new Set([...doc.pauseReasons, ...extra])]
    doc.publishEnabled = false
    writeAdopted(dir, doc)
    return adoptSummary(dir)
  }

  // --enable-publish：仅在基线和任务号齐全且账号有效时放开。
  check(doc.sourceDigest && existsSync(join(dir, 'current')), '缺少源码基线 current/，不能开启发布')
  assertDigest(join(dir, 'current'), doc.sourceDigest)
  check(doc.taskId, '缺少已核验的线上任务号，不能开启发布')
  resolveOfficialAccount(doc.accountId, doc.profile)
  doc.pauseReasons = []
  doc.publishEnabled = true
  writeAdopted(dir, doc)
  ensureBaselineReceipt(dir, doc)
  return adoptSummary(dir)
}

async function defaultAdoptedPublish(
  dir: string, adopted: Adopted, candidate: string, digest: string, runId: string,
  signal: AbortSignal, log: Report,
): Promise<Receipt> {
  const { prod, binary } = resolveOfficialAccount(adopted.accountId, adopted.profile)
  const waitMs = Number(process.env.CONTENT_RSI_V4_REVIEW_WAIT_MS ?? 1_200_000)
  check(Number.isSafeInteger(waitMs) && waitMs >= 0, 'CONTENT_RSI_V4_REVIEW_WAIT_MS 无效')
  const listing = optionalListing(candidate)
  const cover = optionalCover(dir, adopted.gameId, adopted)
  const product: Product = {
    dir,
    candidate,
    gameId: adopted.gameId,
    runId,
    methodId: METHOD_ID,
    digest,
    ...(listing ?? {}),
    ...(cover ?? {}),
  }
  log('正在核对或发布正式号（单正式号接管通道）')
  return await publishTarget(product, 'prod', prod, binary, signal, log, waitMs, true, commands, { singleProd: true })
}

function readAdoptedRevision(dir: string): AdoptedRevision | undefined {
  if (!existsSync(revisionPath(dir))) return undefined
  const r = readJSON<AdoptedRevision>(revisionPath(dir))
  check(RUN_ID_RE.test(r.id), '接管改版记录有误')
  return r
}

export async function reviseAdopted(
  dir: string,
  v: { card?: string; plain?: boolean; restore?: boolean; 'restore-from'?: string; status?: boolean; check?: boolean; publish?: boolean; cancel?: boolean },
  signal: AbortSignal,
  log: Report,
  deps: AdoptedPublishDeps = { publish: defaultAdoptedPublish },
) {
  const adopted = readAdopted(dir)
  const curDir = join(dir, 'current')
  let r = readAdoptedRevision(dir)
  const prior = v['restore-from']
  if (prior !== undefined) check(RUN_ID_RE.test(prior), '请填写已完成的改版编号')

  if (v.card || v.plain || v.restore || prior) {
    check(!r || ['done', 'cancelled'].includes(r.phase), '有在途改版，请先查 --status')
    check(adopted.sourceDigest && existsSync(curDir), '缺少接管源码基线 current/')
    check(adopted.taskId, '缺少线上任务号，请先核验并登记')
    assertDigest(curDir, adopted.sourceDigest)

    const idNew = randomUUID()
    const path = revisionDir(dir, idNew)
    const work = join(path, 'work')
    let source = curDir
    if (prior) {
      const prevRec = readJSON<AdoptedRevision & { projectId?: string }>(join(revisionDir(dir, prior), 'completed.json'))
      check(prevRec.phase === 'done' && prevRec.id === prior && (!prevRec.projectId || prevRec.projectId === adopted.projectId),
        '回退基线与正式项目不一致')
      source = join(revisionDir(dir, prior), 'previous')
      assertDigest(source, prevRec.baseDigest)
    } else if (v.restore) {
      const lastFile = join(dir, 'last-revision.json')
      check(existsSync(lastFile), '没有可回退的上一版本')
      const last = readJSON<AdoptedRevision>(lastFile)
      check(last.phase === 'done' && last.nextDigest === adopted.sourceDigest, '没有可回退的上一版本')
      source = join(revisionDir(dir, last.id), 'previous')
      assertDigest(source, last.baseDigest)
    }

    const plan = v.card ? bindCard(dir, v.card, idNew, adopted.sourceDigest) : undefined
    if (plan) {
      check(plan.card.project === adopted.projectId, '实验卡 project 与接管项目不一致')
      checkKit()
    }

    mkdirSync(path, { recursive: true, mode: 0o700 })
    copySource(source, work)
    r = { id: idNew, phase: 'editing', baseDigest: adopted.sourceDigest, baseTaskId: adopted.taskId }
    if (plan) {
      const { card } = plan
      writeJSON(join(path, 'card.json'), card)
      r.cardHash = sha(readFileSync(join(path, 'card.json')))
      const configs = experiments(card).map(c => ({
        id: c.id, unit: c.unit, epoch: c.epoch, revision: c.revision,
        start: Date.parse(c.startsAt), end: Date.parse(c.endsAt), ...groups(c),
      }))
      const config = { ...configs[0], parallel: configs.slice(1) }
      check(existsSync(join(work, 'src')), '旧作需提供可构建的 src 源码')
      writeFileSync(join(work, 'src/experiment-plan.ts'), 'export const experimentPlan = ' + JSON.stringify(config) + ' as const\n', { flag: 'wx' })
    }
    mkdirSync(join(path, 'evidence'), { recursive: true, mode: 0o700 })
    writeJSON(revisionPath(dir), r)
  }

  check(r, '暂无接管改版')
  const path = revisionDir(dir, r.id)
  const work = join(path, 'work')
  const old = join(path, 'previous')
  const accepted = join(path, 'accepted')
  const card = r.cardHash ? join(path, 'card.json') : undefined
  const save = (phase: AdoptedRevision['phase']) => { r!.phase = phase; writeJSON(revisionPath(dir), r!) }
  const info = () => {
    const prod = latest(dir, 'prod')
    return {
      gameId: adopted.gameId,
      adopted: true,
      phase: r!.phase,
      project: adopted.projectId,
      accountId: adopted.accountId,
      sourceTask: r!.baseTaskId,
      publishEnabled: adopted.publishEnabled,
      pauseReasons: adopted.pauseReasons,
      localOnly: !adopted.publishEnabled,
      mode: card ? 'experiment' : 'direct',
      work,
      card,
      feedback: join(path, 'feedback.md'),
      candidate: r!.nextDigest,
      checks: r!.checks,
      previous: r!.phase === 'done' ? old : undefined,
      releases: prod ? [{ target: 'prod', project: prod.projectId, task: prod.taskId, status: prod.status, step: prod.step, candidate: !!r!.nextDigest && prod.digest === r!.nextDigest }] : [],
    }
  }

  if (v.status || v.card || v.plain || v.restore || prior) return info()
  if (v.cancel) {
    const prod = latest(dir, 'prod')
    check(r.phase === 'editing' || r.phase === 'checked' || (r.phase === 'publishing' && prod?.digest !== r.nextDigest && prod?.status !== 'unknown' && prod?.status !== 'pending'),
      '已开始交付，请按原单核实')
    save('cancelled')
    writeJSON(join(path, 'cancelled.json'), { at: new Date().toISOString() })
    return info()
  }

  if (card) check(sha(readFileSync(card)) === r.cardHash, '实验卡已变更')

  if (v.check) {
    check(r.phase === 'editing' || r.phase === 'checked', '当前阶段不可复验')
    check(adopted.sourceDigest, '缺少源码基线摘要')
    assertDigest(curDir, adopted.sourceDigest)
    const c = card ? readJSON<Card>(card) : undefined
    const digest = digestSource(work)
    check(digest !== r.baseDigest, '成品没有改动')
    save('editing')
    delete r.nextDigest
    delete r.checks
    writeJSON(revisionPath(dir), r)
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'adopted-check-')))
    try {
      copySource(work, tmp)
      const pkg = readJSON<{ scripts?: Record<string, string> }>(join(tmp, 'package.json'))
      const custom = !!pkg.scripts?.['check:iteration']
      check((custom || pkg.scripts?.build) && existsSync(join(tmp, 'pnpm-lock.yaml')), '需要原项目 pnpm 锁与 build 或 check:iteration')
      const checks: string[] = []
      const steps: string[][] = [
        ['install', '--prefer-offline', '--frozen-lockfile'],
        ...(custom ? [['run', 'check:iteration']] : [...(pkg.scripts?.test ? [['test']] : []), ['build']]),
      ]
      for (const args of steps) {
        log('接管老作品本地验收 pnpm ' + args[0])
        const tail: string[] = []
        try {
          await run('pnpm', args, tmp, signal, line => {
            if (!line.trim()) return
            tail.push(safeLine(line))
            if (tail.length > 8) tail.shift()
          }, { env: { ...cleanEnv(), CI: 'true' }, timeout: 600000 })
        } catch (e) {
          throw new Error('pnpm ' + args[0] + ' 未完成。' + String(e) + ' ' + tail.join(' '))
        }
        checks.push(args.join(' '))
      }
      if (c) checkBundle(tmp, experiments(c).flatMap(x => [x.id, x.epoch, x.revision]))
      assertDigest(work, digest)
      assertDigest(curDir, r.baseDigest)
      r.checks = c ? [...checks, 'experiment markers'] : checks
      r.nextDigest = digest
      save('checked')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
    return info()
  }

  check(v.publish, 'revise 只接受 --card、--plain、--restore、--restore-from、--status、--check、--cancel 或 --publish')
  check(adopted.publishEnabled, '本作已暂停发布：' + (adopted.pauseReasons.join(', ') || '未授权'))
  check(r.nextDigest && ['checked', 'publishing', 'switching'].includes(r.phase), '请先执行 --check 验收候选')
  const nextDigest = r.nextDigest
  const c = card ? readJSON<Card>(card) : undefined

  if (r.phase !== 'switching') {
    assertDigest(curDir, r.baseDigest)
    if (r.phase === 'checked') {
      const prevReceipt = ensureBaselineReceipt(dir, adopted)
      check(prevReceipt && prevReceipt.status === 'live' && prevReceipt.taskId === r.baseTaskId, '线上基线回执已变化，先核对原项目')
      check(!c || experiments(c).every(x => Date.now() < Date.parse(x.startsAt)), '实验计划已开始，请调整窗口后再验收')
      assertDigest(work, nextDigest)
      copySource(work, accepted)
      assertDigest(accepted, nextDigest)
      save('publishing')
    }
    assertDigest(accepted, nextDigest)
    const live = await deps.publish(dir, adopted, accepted, nextDigest, r.id, signal, log)
    check(live.status === 'live' && live.step === 'release-status' && live.digest === nextDigest && live.taskId,
      '正式发布尚未确认公开，停止切换')
    save('switching')
  }

  const receipt = latest(dir, 'prod')
  check(receipt && receipt.status === 'live' && receipt.step === 'release-status' &&
    receipt.digest === nextDigest && receipt.taskId && receipt.projectId === adopted.projectId, '缺已确认的正式发布回执')
  if (!existsSync(old)) { assertDigest(curDir, r.baseDigest); renameSync(curDir, old) }
  assertDigest(old, r.baseDigest)
  if (!existsSync(curDir)) { assertDigest(accepted, nextDigest); renameSync(accepted, curDir) }
  assertDigest(curDir, nextDigest)

  adopted.taskId = receipt.taskId
  adopted.sourceDigest = nextDigest
  adopted.hasServer = existsSync(join(curDir, 'server/package.json'))
  adopted.hasDock = existsSync(join(curDir, 'backend/src/handler.ts'))
  writeAdopted(dir, adopted)

  if (c && card) {
    writeJSON(join(path, 'accepted.json'), {
      project: receipt.projectId, publication: receipt.publicationRev,
      release: receipt.releaseId, task: receipt.taskId, checked: receipt.checkedAt, cardHash: r.cardHash,
    })
  }
  const completed = { ...r, phase: 'done' as const, projectId: adopted.projectId, taskId: receipt.taskId }
  writeJSON(join(path, 'completed.json'), completed)
  writeJSON(join(dir, 'last-revision.json'), completed)
  save('done')
  return info()
}
