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
const prompt=fs.readFileSync(0,'utf8'), phase=codex?'integrate':option('title').replace('V4 ','')
const session=codex?(args.includes('resume')?args.at(-2):undefined):option('session')
// The settings of a command this turn received, such as the viewer or the room check.
const tool=name=>{
  const file=prompt.match(new RegExp('node (\\\\.tmp/\\\\S+/'+name+'\\\\.mjs)'))?.[1]
  return file && JSON.parse(fs.readFileSync(file,'utf8').match(/\\.\\.\\.process\\.env,\\.\\.\\.(\\{.*\\})\\}\\}\\)$/m)[1])
}
const review=tool('review')
// Frames of the review went back to this turn.
const look=(frames=2)=>{if(review)fs.appendFileSync(review.CONTENT_RSI_V4_REVIEW_RECORD,
  JSON.stringify({tool:'review_watch',frames,from:0,to:20,duration:60})+'\\n')}
const started=sessionId=>codex?console.log(JSON.stringify({type:'thread.started',thread_id:sessionId})):console.error(JSON.stringify({event:'started',sessionId,termId:'test:'+sessionId}))
const finished=(sessionId,result='ok',tokens)=>{
  if(!codex)return console.log(JSON.stringify({ok:true,status:'completed',sessionId,result,tokens},null,2))
  console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:result}}))
  console.log(JSON.stringify({type:'turn.completed',usage:tokens}))
}
`

// Tests that start the CLI give it this home in its own environment. A test that dispatches
// in this process must swap process.env first and pass here: the check below is what keeps
// a real session from being opened.
export function fakeHub(home:string, body:string, here=false) {
  const file = join(home, '.codex/skills/claude-control-hub/scripts/hub.mjs')
  mkdirSync(dirname(file), {recursive:true})
  writeFileSync(file, 'const codex=false\n' + preamble + body)
  if (here) assert.equal(hub(), file, '替身没有生效，拒绝派发到真实的会话工具')
  return file
}

export function fakeIntegration(bin:string, body:string) {
  writeFileSync(join(bin,'codex'), `#!${process.execPath} --experimental-default-type=module
const codex=true
` + preamble + body, {mode:0o700})
}

export function fakeWriters(home:string,body:string){
  fakeHub(home,body)
  fakeIntegration(home,body)
}

export const boundary = '请不要查看当前工作目录以外的文件。'
// What the outer layer says, and the prompt it passes on.
export function split(input:string) {
  const at = input.indexOf(boundary + '\n\n')
  if (at < 0) throw new Error('缺少工作目录边界')
  return {note:input.slice(0, at + boundary.length), request:input.slice(at + boundary.length + 2)}
}
