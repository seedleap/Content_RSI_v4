// 用真实的 pnpm 核对：沿用测试结果时只跳过构建前的检查，构建本身和里面的入口检查照跑。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { commands } from '../release/loopit.ts'
import { separable } from '../release/tested.ts'
import { repo } from '../workshop/files.ts'

test('现行底座的构建前步骤可以单独省去',() => {
  assert.equal(separable(join(repo,'method/foundation/1214')),true)
})

const pnpm = process.platform!=='win32' && spawnSync('pnpm',['--version'],{encoding:'utf8'}).status===0
test('真实 pnpm 沿用测试结果时跳过 prebuild，不跳过构建',{skip:!pnpm && 'pnpm unavailable'},async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'v4-tested-')))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  const work = join(root,'work'), home = join(root,'home'), ran = join(root,'ran')
  mkdirSync(join(work,'server'),{recursive:true})
  mkdirSync(home)
  const step = (name:string) => 'echo '+name+' >> "'+ran+'"'
  const lock = "lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\nimporters:\n\n  .: {}\n"
  writeFileSync(join(work,'package.json'),JSON.stringify({name:'x',private:true,scripts:{
    test:step('test'),prebuild:'pnpm test',build:'mkdir -p dist && echo ok > dist/index.html && '+step('build')+' && pnpm --dir server build'}}))
  writeFileSync(join(work,'server/package.json'),JSON.stringify({name:'s',private:true,scripts:{build:step('server')}}))
  for (const dir of [work,join(work,'server')]) writeFileSync(join(dir,'pnpm-lock.yaml'),lock)
  const {build} = commands(home,home)
  await build(work)
  assert.deepEqual(readFileSync(ran,'utf8').trim().split('\n'),['test','build','server'])
  rmSync(ran)
  rmSync(join(work,'dist'),{recursive:true})
  await build(work,true)
  assert.deepEqual(readFileSync(ran,'utf8').trim().split('\n'),['build','server'])
  assert.ok(existsSync(join(work,'dist/index.html')))
})
