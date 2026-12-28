import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'

const script = join(import.meta.dirname, '../../.agents/skills/seedleap-repos/scripts/source.mjs')
const sha = 'a'.repeat(40)

function sandbox(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'v4-seedleap-'))
  t.after(() => rmSync(dir, {recursive:true, force:true}))
  const log = join(dir, 'calls')
  writeFileSync(log, '')
  writeFileSync(join(dir, 'gh'), `#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2)
fs.appendFileSync('calls', JSON.stringify(args)+'\\n')
if (args[5].includes('/commits/')) console.log('${sha}')
else if (args[5].includes('/git/trees/')) console.log(JSON.stringify({
  truncated: true, tree: [{type:'blob',path:'src/GameFrame.tsx'}, {type:'blob',path:'src/Menu.tsx'}]
}))
else console.log(JSON.stringify({
  type:'file', encoding:'base64', content:Buffer.from('one\\r\\n第二行\\r\\nthree\\r\\n').toString('base64')
}))
`, {mode:0o755})
  return {
    run: (...args:string[]) => spawnSync(process.execPath, [script, ...args], {
      cwd:dir, encoding:'utf8', env:{HOME:dir, PATH:dir+':'+process.env.PATH},
    }),
    calls: () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)),
  }
}

test('查看带斜线的分支时只发 GET，正文和行链接固定在同一提交', t => {
  const {run,calls} = sandbox(t)
  const result = run('demo', '--ref', 'release/1.2', '--file', 'app/[id]/a b.ts', '--lines', '2-8')
  assert.equal(result.status, 0, result.stderr)
  const get = ['api','--hostname','github.com','--method','GET']
  assert.deepEqual(calls(), [
    [...get,'repos/seedleap/demo/commits/release%2F1.2','-H','Accept: application/vnd.github.sha'],
    [...get,'repos/seedleap/demo/contents/app/%5Bid%5D/a%20b.ts?ref='+sha],
  ])
  assert.equal(result.stdout, `https://github.com/seedleap/demo/blob/${sha}/app/%5Bid%5D/a%20b.ts#L2-L3\n2\t第二行\n3\tthree\n`)
})

test('目录截断仍保留匹配的文件，但不把它当作完整结果', t => {
  const {run,calls} = sandbox(t)
  const result = run('demo', '--ref', sha, '--find', 'gameframe')
  assert.equal(result.status, 1)
  assert.match(result.stderr, /截断/)
  assert.equal(result.stdout, `https://github.com/seedleap/demo/tree/${sha}\nsrc/GameFrame.tsx\n`)
  assert.equal(calls().length, 1)
})

test('仓库外路径、颠倒行号或混用两种查询均不请求 GitHub', t => {
  const {run,calls} = sandbox(t)
  for (const args of [['other/demo','--find','x'], ['demo','--file','../x'],
                      ['demo','--file','x','--lines','4-1'], ['demo','--find','x','--file','y']]) {
    assert.equal(run(...args).status, 1)
  }
  assert.deepEqual(calls(), [])
})
