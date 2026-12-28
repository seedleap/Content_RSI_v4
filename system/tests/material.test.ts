// 素材库的命令和检查，只用临时目录和本地视频，不开浏览器。网页取画面的部分在 review.test.ts。
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { flaw } from '../material/capture.ts'
import { videoKey } from '../review/link.ts'

const root = mkdtempSync(join(tmpdir(),'v4-material-'))
after(() => rmSync(root,{recursive:true,force:true}))
const ffmpeg = (() => { try { execFileSync('ffmpeg',['-version'],{stdio:'ignore'}); return true } catch { return false } })()
const fixture = (name:string) => join(import.meta.dirname,'fixtures',name)
const cli = (...args:string[]) => new Promise<{code:number, out:any, error:string}>(ok => {
  execFile(process.execPath,['--experimental-strip-types','--no-warnings',join(import.meta.dirname,'../cli.ts'),'material',...args],
    {cwd:root,env:{PATH:process.env.PATH,HOME:root,TMPDIR:root,CONTENT_RSI_V4_MATERIALS_DIR:join(root,'库')}},
    (e,stdout,stderr) => ok({code:e ? Number(e.code) : 0,out:stdout ? JSON.parse(stdout) : undefined,error:stderr}))
})

test('同一条视频的不同写法是同一个素材',() => {
  assert.equal(videoKey('https://www.douyin.com/video/7687137164085206122?modeFrom=1'),'douyin-7687137164085206122')
  assert.equal(videoKey('https://www.iesdouyin.com/share/video/7687137164085206122/'),'douyin-7687137164085206122')
  assert.equal(videoKey('https://www.tiktok.com/@a.b/video/7680261181059140877'),'tiktok-7680261181059140877')
  assert.equal(videoKey('https://youtu.be/-osyW_rpoQs'),'youtube--osyW_rpoQs')
  assert.equal(videoKey('https://www.bilibili.com/zh-Hans/video/BV1qoMQ6eE1c/?p=2'),'bilibili-BV1qoMQ6eE1c-p2')
  assert.equal(videoKey('https://v.douyin.com/abc/'),undefined)
  assert.equal(videoKey('https://example.org/video/7687137164085206122'),undefined)
})

test('缺头、缺尾、中间断开、黑屏和不动的画面都不算看全',() => {
  const whole = {frames:100,first:0,last:59.8,gap:0.4,blank:3,still:4}
  assert.equal(flaw(60,whole),undefined)
  assert.match(flaw(60,{...whole,first:3})!,/开头缺画面/)
  assert.match(flaw(370,{...whole,last:25})!,/结尾缺画面：全长 6:10，最后一张在 0:25/)
  assert.match(flaw(60,{...whole,gap:5})!,/中间有 5\.0 秒没有画面/)
  // 十分钟的片子空两三秒不算，空得多了照样不算看全。
  assert.equal(flaw(600,{...whole,last:599,gap:2.5}),undefined)
  assert.match(flaw(1200,{...whole,last:1199,gap:5.5})!,/中间有 5\.5 秒没有画面/)
  assert.match(flaw(60,{...whole,blank:51})!,/大半是黑屏/)
  assert.match(flaw(60,{...whole,still:59.8})!,/画面没有动/)
})

test('下载素材的 Skill 只用真实存在的命令和字段',() => {
  const text = (path:string) => readFileSync(join(import.meta.dirname,'../..',path),'utf8').replaceAll('\r\n','\n')
  const dir = '.agents/skills/loopit-download-material', skill = text(dir+'/SKILL.md')
  assert.match(skill,/^---\nname: loopit-download-material\ndescription: \S[^\n]*\n---\n/)
  assert.match(text(dir+'/agents/openai.yaml'),/\$loopit-download-material/)
  assert.ok(text('AGENTS.md').includes(dir+'/SKILL.md'))
  const code = text('system/material/index.ts'), cli = text('system/cli.ts')
  const commands = [...skill.matchAll(/`npm run -s v4 -- ([^`\n]+)`/g)].map(m => m[1].split(' '))
  for (const verb of ['add','run','status','retry']) assert.ok(commands.some(c => c[0]==='material' && c[1]===verb),verb)
  for (const [name,verb] of commands) assert.ok(name==='material' ? code.includes("verb==='"+verb+"'") : cli.includes("command==='"+name+"'"),name+' '+verb)
  for (const field of ['items','next','skipped','rejected','page','dir','video','size','login','problem']) assert.ok(skill.includes('`'+field+'`') && code.includes(field),field)
})

test('清单入库、本地视频取画面、失败重试和状态页',{skip:!ffmpeg && '需要 ffmpeg'},async () => {
  const list = join(root,'清单.csv')
  writeFileSync(list,'\uFEFF标识,链接,检查结果\n# 注释\nH1,'+fixture('review.mp4')+'\nH184,https://www.douyin.com/video/7687137164085206122,网页已完整播放,\nH185,https://www.douyin.com/video/7687137164085206122?from=x,重复,\n')
  const added = await cli('add',fixture('review.mp4'),fixture('black.mp4'),'--file',list)
  assert.equal(added.code,0,added.error)
  assert.equal(added.out.added,3)
  assert.deepEqual(added.out.skipped,['douyin-7687137164085206122'])
  assert.equal(added.out.rejected.length,2,'表头和 CSV 里的本地路径用不了')
  const [clip,black,link] = added.out.items as string[], dir = join(root,'库')
  assert.equal(link,'douyin-7687137164085206122')
  assert.match(JSON.parse(readFileSync(join(dir,link,'material.json'),'utf8')).from,/^H184,/)
  rmSync(join(dir,link),{recursive:true})
  const ran = await cli('run')
  assert.equal(ran.code,0,ran.error)
  assert.deepEqual([ran.out.ready,ran.out.waiting,ran.out.failed],[1,0,1])
  const names = readdirSync(join(dir,clip,'frames'))
  assert.equal(names.length,60)
  assert.deepEqual([names[0],names[1],names.at(-1)],['00000000.jpg','00000200.jpg','00011800.jpg'])
  assert.ok(existsSync(join(dir,clip,'原片.mp4')))
  assert.match(ran.out.items.find((m:any) => m.id===black).problem,/大半是黑屏/)
  assert.equal((await cli('retry',clip)).code,1,'可用的不用重试')
  assert.deepEqual((await cli('retry',black)).out.retry,[black])
  assert.equal((await cli('status')).out.waiting,1)
  // 只做指定的几条，其余准备中的不动。
  assert.deepEqual((await cli('run',clip)).out.items.map((m:any) => m.id),[clip])
  assert.deepEqual([(await cli('status',black)).out.waiting,(await cli('status',clip)).out.waiting],[1,0])
  assert.match((await cli('run','没有这条')).error,/素材库里没有 没有这条/)
  assert.match(readFileSync(join(dir,'素材库.html'),'utf8'),/可用 1，准备中 1，拿不到 0/)
  assert.equal((await cli('run','--max','99')).code,1)
})
