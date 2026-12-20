import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { repo, sha } from '../workshop/files.ts'
import { checkKit, kit, kitDir, prepareCard, verifyClient, type Card } from '../trial.ts'
import { creativePattern, publicationPattern, publicationRev, releaseTags } from '../release/revs.ts'

const digest='0123456789abcdef'.repeat(4)
const card:Card={id:'pin_check',unit:'user',epoch:'e_1',revision:'r_1',startsAt:'2026-01-01T00:00:00.000Z',
  endsAt:'2026-01-02T00:00:00.000Z',change:'c',primary:'p'}
const privateKit=Object.keys(kit).every(name=>existsSync(join(kitDir,name)))
const git=(...args:string[])=>spawnSync('git',args,{cwd:repo,encoding:'utf8'})

test('发布标记保持采集与归因认可的线格式，旧流程的拼法逐字相同',()=>{
  const run=randomUUID()
  const tags=releaseTags(digest,run)!
  assert.equal(tags.VITE_RSI_CREATIVE_REV,'v3_'+digest)
  assert.equal(tags.VITE_RSI_PUBLICATION_REV,'v3_'+digest+'_'+run.replaceAll('-','').toLowerCase())
  // 改版验收写卡与发布回执原先各拼一次，现在同源。
  assert.equal(publicationRev(digest,run),'v3_'+digest+'_'+run.replaceAll('-',''))
  assert.equal(releaseTags(digest,run.toUpperCase())?.VITE_RSI_PUBLICATION_REV,tags.VITE_RSI_PUBLICATION_REV)
  // 下游采集、实验判定和诊断使用的同一组正则。
  assert.match(tags.VITE_RSI_CREATIVE_REV,/^v3_[0-9a-f]{64}$/)
  assert.match(tags.VITE_RSI_PUBLICATION_REV,/^v3_[0-9a-f]{64}_[0-9a-f]{32}$/)
  for(const [d,r] of [[digest,'run-1'],['x',run],[digest.toUpperCase(),run],[digest+'0',run]])
    assert.equal(releaseTags(d,r),undefined)
})

test('已封存底座只认同一线格式，改前缀须与底座和读端一起切换',()=>{
  const events=readFileSync(join(repo,'method/foundation/1214/src/events.ts'),'utf8')
  assert.ok(events.includes('/'+creativePattern.source+'/'),'底座 events.ts 不再接受当前 creative 标记')
  assert.ok(events.includes('/'+publicationPattern.source+'/'),'底座 events.ts 不再接受当前 publication 标记')
})

test('私有分流客户端固定在本机忽略目录，不进公开仓库，也不读外部目录',t=>{
  assert.equal(relative(repo,kitDir),join('.Content_RSI_v4','trial-kit'))
  for(const name of Object.keys(kit)){
    assert.equal(git('check-ignore','-q',join(kitDir,name)).status,0,name+' 未被 Git 忽略')
  }
  const tracked=git('ls-files').stdout.split('\n')
  assert.ok(!tracked.some(f=>Object.keys(kit).some(name=>f.endsWith('/'+name)||f===name)),'私有分流客户端不得进入仓库')

  const root=realpathSync(mkdtempSync(join(tmpdir(),'kit-test-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const saved=process.env.LOOPIT_TRIAL_SOURCE
  t.after(()=>{if(saved===undefined)delete process.env.LOOPIT_TRIAL_SOURCE;else process.env.LOOPIT_TRIAL_SOURCE=saved})
  // 环境变量不再生效，缺件或文件被改都在写副本前拒绝。
  process.env.LOOPIT_TRIAL_SOURCE=root
  for(const name of Object.keys(kit))writeFileSync(join(root,name),'export {}\n')
  const missing=join(root,'missing'), work=join(root,'batch','client')
  mkdirSync(join(work,'src'),{recursive:true})
  assert.throws(()=>prepareCard({},card,work,missing),/缺少私有分流客户端/)
  assert.throws(()=>checkKit(root),/与已测接口不同/)
  assert.ok(!existsSync(join(root,'batch','card.json')))
})

test('本机私有客户端生成的副本与历史批次逐字节相同',
  {skip:!privateKit && '本机未放置私有分流客户端 .Content_RSI_v4/trial-kit/'},t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'kit-test-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const work=join(root,'batch','client')
  mkdirSync(join(work,'src'),{recursive:true})
  const pins:{cardHash?:string,clientHashes?:Record<string,string>}={}
  prepareCard(pins,card,work)
  // 原外部目录方案生成的摘要。已登记批次的 launchTrial 与 revision 状态记录的就是这两个值。
  assert.deepEqual(pins.clientHashes,{
    'trial-client.ts':'89d9bae4f00075bd8b342821c47b7a64b19f7a1151b4b0baca1b7c0b13dc4dbe',
    'trial-state.ts':'a9fbe9b1a8a022e5adeafdbdd9cdb07984ef0be573dd0f9d111a681352c988b9'})
  verifyClient(work,card,pins)
  writeFileSync(join(work,'src/trial-state.ts'),readFileSync(join(work,'src/trial-state.ts'),'utf8')+'\n')
  assert.throws(()=>verifyClient(work,card,pins),/已改变/)
  assert.equal(sha(readFileSync(join(kitDir,'trial-client.ts'),'utf8').replaceAll('\r\n','\n')),kit['trial-client.ts'])
})
