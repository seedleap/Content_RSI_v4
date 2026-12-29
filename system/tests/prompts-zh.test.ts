// 产线发送的提示词是英文，docs/prompts-zh/ 是给人看的中文版。这里核对两边没有各改各的，意思是否一致仍要人工看。
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { repo } from '../workshop/files.ts'

const english = join(repo,'method/prompts'), chinese = join(repo,'docs/prompts-zh')
const read = (dir:string, name:string) => readFileSync(join(dir,name),'utf8').replaceAll('\r\n','\n')
const names = readdirSync(english).sort()
const cjk = /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/

test('每份提示词都有英文版和中文版，发送的那份全是英文',() => {
  assert.deepEqual(readdirSync(chinese).filter(name => name!=='README.md').sort(),names)
  for (const name of names) {
    assert.doesNotMatch(read(english,name),cjk,name)
    assert.match(read(chinese,name),cjk,name)
  }
})

test('中英文逐行对应，标题、列表、表格、占位符、代码和数字都一致',() => {
  const shape = (line:string) => line==='' ? '' : /^(#+ |- |\d+\. |\||```\w*)/.exec(line)?.[0] ?? '正文'
  // 代码块里只有示例 JSON 的说明文字随语言不同，其余逐字相同。
  const code = (line:string) => (line.match(/`[^`]+`|\{\{\w+\}\}/g) ?? []).sort()
  const digits = (line:string) => (line.match(/\d+/g) ?? []).sort()
  for (const name of names) {
    const [en,zh] = [english,chinese].map(dir => read(dir,name).split('\n'))
    assert.equal(en.length,zh.length,name+' 的行数不同')
    let fenced = false
    for (const [i,line] of en.entries()) {
      const at = name+':'+(i+1)
      if (line.startsWith('```')) fenced = !fenced
      if (fenced && !/[\u4e00-\u9fff]/.test(zh[i])) assert.equal(line,zh[i],at)
      assert.equal(shape(line),shape(zh[i]),at)
      assert.deepEqual(code(line),code(zh[i]),at)
      assert.deepEqual(digits(line),digits(zh[i]),at)
    }
  }
})

test('中文版列出的拼接说明与代码里发送的英文一致',() => {
  const source = ['workshop/opus.ts','workshop/game.ts','trial.ts','workshop/produce.ts','workshop/scene.ts','blind/session.ts','workshop/codex.ts','release/cover.ts']
    .map(file => readFileSync(join(repo,'system',file),'utf8')).join('\n')
  const rows = read(chinese,'README.md').split('## 代码里拼接的说明')[1].split('\n')
    .filter(line => /^\| (?!何时|---)/.test(line)).map(line => line.slice(2,-2).split(' | '))
  assert.ok(rows.length>=25)
  for (const [when,zh,en] of rows) {
    assert.match(zh,cjk,when)
    for (const part of en.split('{…}').map(text => text.trim()).filter(text => /\w/.test(text))) assert.ok(source.includes(part),when+'：'+part)
  }
})
