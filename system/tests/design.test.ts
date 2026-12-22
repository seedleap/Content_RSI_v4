import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { repo } from '../workshop/files.ts'

test('design links and optional review resources share text without recording a view', t => {
  const dir = mkdtempSync(join(tmpdir(), 'design-'))
  t.after(() => rmSync(dir, {recursive:true, force:true}))
  const record = join(dir, 'views')
  const read = (path:string) => readFileSync(join(repo,path),'utf8')
  const refs = '.agents/skills/loopit-content-iteration/references/'
  const uris = read('method/prompts/create.md').match(/design:\/\/[a-z]+/g)!
  const requests = [{method:'resources/list'}, ...[...uris,'design://unknown'].map(uri =>
    ({method:'resources/read',params:{uri}}))]
  const child = spawnSync(process.execPath, ['--experimental-strip-types',join(repo,'system/review/mcp.ts')], {
    cwd:dir, encoding:'utf8', env:{...process.env,CONTENT_RSI_V4_REVIEW_RECORD:record},
    input:requests.map((req,id)=>JSON.stringify({jsonrpc:'2.0',id,...req})).join('\n')+'\n',
  })
  assert.equal(child.status,0,child.stderr)
  const replies = child.stdout.trim().split('\n').map(line=>JSON.parse(line))
  const resources = replies[0].result.resources
  assert.equal(resources.length,3)
  for (const {uri,name} of resources) {
    assert.ok(uris.includes(uri))
    const path = 'design/'+name+'.md'
    const text = read(refs+path)
    assert.equal(replies[uris.indexOf(uri)+1].result.contents[0].text,text)
    const links = [...read(refs+'03-设计实验.md').matchAll(/\((design\/[^#)]+)#([^)]+)\)/g)]
      .filter(match=>match[1]===path)
    assert.ok(links.length)
    for (const link of links) assert.ok(text.includes('## '+link[2]))
  }
  assert.equal(replies.at(-1).error.code,-32002)
  assert.equal(existsSync(record),false)
})
