// Stands in for the workshop browser's broker, so make can fetch a material and an older game
// can probe its review without Chrome or a network. It runs in its own process, because the CLI
// tests call the CLI synchronously, and answers from a JSON file the test may rewrite.
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { reviewSocket } from '../review/client.ts'

export const watchable = {title:'测试测评', duration:60, frames:4}

const server = `
const fs=require('node:fs'),net=require('node:net'),path=require('node:path')
const [socket,answer]=process.argv.slice(1)
if(process.platform!=='win32'){
  fs.mkdirSync(path.dirname(socket),{recursive:true,mode:0o700})
  fs.rmSync(socket,{force:true})
}
net.createServer(c=>{
  let buffer=''
  c.setEncoding('utf8')
  c.on('error',()=>{})
  c.on('data',chunk=>{
    buffer+=chunk
    for(let i;(i=buffer.indexOf('\\n'))>=0;){
      const req=JSON.parse(buffer.slice(0,i))
      buffer=buffer.slice(i+1)
      let reply={id:req.id,ok:true,result:{ok:true}}
      if(req.op==='frame')reply.result={status:{duration:12,time:2},frames:[{time:2,data:'dGVzdA=='}]}
      if(req.op==='probe'){
        fs.appendFileSync(answer+'.log',req.op+'\\n')
        const a=JSON.parse(fs.readFileSync(answer,'utf8'))
        reply=a.error?{id:req.id,ok:false,error:a.error}:{id:req.id,ok:true,result:a}
        if(a.delay){setTimeout(()=>c.write(JSON.stringify(reply)+'\\n'),a.delay);continue}
      }
      if(req.op==='download'){
        fs.appendFileSync(answer+'.log',req.op+'\\n')
        const d=JSON.parse(fs.readFileSync(answer,'utf8')).download??{error:'没有找到 yt-dlp'}
        reply=d.error?{id:req.id,ok:false,error:d.error}:{id:req.id,ok:true,result:d}
      }
      // Playing through a video leaves its pictures in a folder of the caller's.
      if(req.op==='capture'){
        fs.appendFileSync(answer+'.log',req.op+'\\n')
        const {frames,delay,...a}=JSON.parse(fs.readFileSync(answer,'utf8')).capture??{error:'测评页面没有出现可播放的视频'}
        reply={id:req.id,ok:false,error:a.error}
        if(frames){
          const folder=path.join(req.dir,'look-1')
          fs.cpSync(frames,folder,{recursive:true})
          reply={id:req.id,ok:true,result:{folder,every:0.2,subtitles:[],info:{},...a}}
        }
        if(delay){setTimeout(()=>c.write(JSON.stringify(reply)+'\\n'),delay);continue}
      }
      c.write(JSON.stringify(reply)+'\\n')
    }
  })
}).listen(socket,()=>{if(process.platform==='win32') fs.writeFileSync(answer+'.ready','ready')})
process.stdin.resume()
process.stdin.on('end',()=>process.exit(0))
`

// answer is the file holding the next probe's result, or {error} for a review that cannot be watched.
// Its download and capture fields answer the two ways to fetch a material. Both fail when left out.
export function fakeReview(profile:string, answer:string) {
  const socket = reviewSocket(profile)
  // Windows named pipes are not filesystem entries. A file in the test's temp folder
  // signals that listen() succeeded without connecting to (or removing) the pipe.
  const ready = process.platform==='win32' ? answer+'.ready' : socket
  if (process.platform==='win32') rmSync(ready,{force:true})
  writeFileSync(answer, JSON.stringify(watchable))
  const child = spawn(process.execPath, ['-e', server, socket, answer], {stdio: ['pipe', 'ignore', 'inherit']})
  const pause = (ms:number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  for (let i = 0; i < 200 && !existsSync(ready); i++) pause(25)
  if (!existsSync(ready)) {child.kill(); throw new Error('fake review broker did not start')}
  const count = (op:string) => existsSync(answer + '.log') ? readFileSync(answer + '.log', 'utf8').split('\n').filter(line => line === op).length : 0
  return {
    socket,
    probes: () => count('probe'),
    downloads: () => count('download'),
    captures: () => count('capture'),
    stop() { child.kill(); if(process.platform!=='win32') rmSync(dirname(socket), {recursive: true, force: true}) },
  }
}
