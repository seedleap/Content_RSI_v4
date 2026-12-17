import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { captureCover } from '../release/cover.ts'
import { digestSource } from '../workshop/files.ts'
import { installBase } from '../workshop/foundation.ts'
import { writeProbe } from './probe.ts'

function fixture(t:TestContext) {
  const temp = mkdtempSync(join(tmpdir(),'Content_RSI_v4-cover-test-'))
  t.after(() => rmSync(temp,{recursive:true,force:true}))
  return {temp, source:join(temp,'loopit'), destination:join(temp,'cover.png')}
}

test('自动封面保留已有文件，任务取消时不启动游戏', async t => {
  const {source,destination} = fixture(t)
  writeFileSync(destination,'existing')
  await assert.rejects(captureCover(source,destination,new AbortController().signal,()=>{}), /封面已存在/)
  assert.equal(readFileSync(destination,'utf8'),'existing')
  await assert.rejects(captureCover(source,destination,AbortSignal.abort(new Error('取消')),()=>{}), /取消/)
  assert.ok(!existsSync(source))
})

// Requires Chrome and the local package cache populated by the workflow check.
if (process.env.CONTENT_RSI_V4_TEST_COVER === '1') {
  test('本机房间首屏截图为竖屏 PNG，空白画面不会保存', {timeout:120000}, async t => {
    const {temp,source,destination} = fixture(t)
    installBase(temp)
    writeProbe(source)
    const digest = digestSource(source)
    await captureCover(source,destination,t.signal,()=>{})
    assert.equal(digestSource(source),digest)
    const image = readFileSync(destination)
    assert.equal(image.subarray(0,8).toString('hex'),'89504e470d0a1a0a')
    assert.equal(image.readUInt32BE(16),1080)
    assert.equal(image.readUInt32BE(20),1920)
    appendFileSync(join(source,'src/index.css'),'\n[data-game-stage] {background:white} [data-game-stage] > * {visibility:hidden}\n')
    const blank = join(temp,'blank.png')
    await assert.rejects(captureCover(source,blank,t.signal,()=>{}),/首屏空白/)
    assert.ok(!existsSync(blank))
  })
}
