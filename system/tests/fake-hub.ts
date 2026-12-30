// Stands in for the installed session launcher. It lives in the test's own home, so no
// model is ever called. body is the rest of the script: what this session does and returns.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { hub } from '../workshop/opus.ts'

const preamble = `
import fs from 'node:fs'
import path from 'node:path'
const args=process.argv.slice(2), cwd=process.cwd(), home=process.env.HOME
const option=name=>{const at=args.indexOf('--'+name);return at<0?undefined:args[at+1]}
if(args[0]==='stop'){fs.appendFileSync(home+'/stopped',option('term')+'\\n');process.exit(0)}
const prompt=fs.readFileSync(0,'utf8'), phase=option('title').replace('V4 ',''), session=option('session')
// The settings of a command this turn received, such as the viewer or the room check.
const tool=name=>{
  const file=prompt.match(new RegExp('node (\\\\.tmp/\\\\S+/'+name+'\\\\.mjs)'))?.[1]
  return file && JSON.parse(fs.readFileSync(file,'utf8').match(/\\.\\.\\.process\\.env,\\.\\.\\.(\\{.*\\})\\}\\}\\)$/m)[1])
}
const review=tool('review')
// Frames of the review went back to this turn.
const look=(frames=2)=>{if(review)fs.appendFileSync(review.CONTENT_RSI_V4_REVIEW_RECORD,
  JSON.stringify({tool:'review_watch',frames,from:0,to:20,duration:60})+'\\n')}
const started=sessionId=>console.error(JSON.stringify({event:'started',sessionId,termId:'test:'+sessionId}))
const finished=(sessionId,result='ok',tokens)=>console.log(JSON.stringify({ok:true,status:'completed',sessionId,result,tokens},null,2))
// Before a game exists, make asks a session of its own what kind of video this is. It is answered
// here, so body only ever sees the making. Tests put another answer in kind-reply.
if(phase==='kind'){
  const files=fs.readdirSync(cwd,{recursive:true}).sort()
  fs.appendFileSync(home+'/kinds',JSON.stringify({args,prompt,cwd,files,about:files.includes('about.json')?JSON.parse(fs.readFileSync('about.json','utf8')):null})+'\\n')
  const reply=fs.existsSync(home+'/kind-reply')?fs.readFileSync(home+'/kind-reply','utf8'):'{"kind":"game","reason":"画面是游戏录屏"}'
  started('99999999-9999-4999-8999-999999999999')
  if(reply==='hang'){setTimeout(()=>process.exit(3),20000);await new Promise(()=>{})}
  if(reply.startsWith('error:')){console.error(JSON.stringify({error:reply.slice(6)}));process.exit(1)}
  finished('99999999-9999-4999-8999-999999999999',reply)
  process.exit(0)
}
`

// Tests that start the CLI give it this home in its own environment. A test that dispatches
// in this process must swap process.env first and pass here: the check below is what keeps
// a real session from being opened.
export function fakeHub(home:string, body:string, here=false) {
  const file = join(home, '.codex/skills/claude-control-hub/scripts/hub.mjs')
  mkdirSync(dirname(file), {recursive:true})
  writeFileSync(file, preamble + body)
  if (here) assert.equal(hub(), file, '替身没有生效，拒绝派发到真实的会话工具')
  return file
}

export const boundary = "Don't look at other projects or source files outside the current directory; tools and apps already on this machine are fine to use."
// What the outer layer says, and the prompt it passes on.
export function split(input:string) {
  const at = input.indexOf(boundary + '\n\n')
  if (at < 0) throw new Error('缺少工作目录边界')
  return {note:input.slice(0, at + boundary.length), request:input.slice(at + boundary.length + 2)}
}
