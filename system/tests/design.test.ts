import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { repo } from '../workshop/files.ts'

test('every design reference is linked from the experiment guide by a heading that exists', () => {
  const read = (path:string) => readFileSync(join(repo,path),'utf8')
  const refs = '.agents/skills/loopit-content-iteration/references/'
  const links = [...read(refs+'03-设计实验.md').matchAll(/\((design\/[^#)]+)#([^)]+)\)/g)]
  for (const [,path,heading] of links) assert.ok(read(refs+path).includes('## '+heading), path+'#'+heading)
  assert.deepEqual([...new Set(links.map(link => link[1]))].sort(),
    readdirSync(join(repo,refs,'design')).filter(name => name.endsWith('.md')).map(name => 'design/'+name).sort())
})
