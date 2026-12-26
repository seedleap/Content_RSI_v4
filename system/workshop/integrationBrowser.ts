// macOS 的 workspace-write 沙箱允许回环连接，但直接启动 Chrome 会被系统终止。
// 用 Playwright 支持的 Selenium 接口按需提供无头 Chrome。只在本次接入回合内监听，
// 不接收命令、浏览器参数、程序或资料目录。浏览器参数来自工坊自己的自测套件。
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright'
import { base } from './foundation.ts'
import { cleanEnv } from './runtime.ts'

async function launch(){
  const {browserOptions}=await import(pathToFileURL(join(base,'qa/kit.mjs')).href)
  const {args,ignoreDefaultArgs}=browserOptions()
  const dir=mkdtempSync(join(tmpdir(),'v4-browser-'))
  const remove=()=>rmSync(dir,{recursive:true,force:true})
  const context=await chromium.launchPersistentContext(dir,{
    channel:'chrome',headless:true,env:cleanEnv(),ignoreDefaultArgs,
    args:[...args,'--mute-audio','--remote-debugging-port=0'],
  }).catch(e=>{remove();throw e})
  try{
    const [port,path]=readFileSync(join(dir,'DevToolsActivePort'),'utf8').split('\n')
    return {endpoint:'ws://127.0.0.1:'+port+path,close:()=>context.close().finally(remove)}
  }catch(e){await context.close().finally(remove);throw e}
}

export async function integrationBrowser(){
  const path='/'+randomUUID()+'/session'
  const sessions=new Map<string,ReturnType<typeof launch>>()
  const close=async(id:string)=>{
    const pending=sessions.get(id)
    sessions.delete(id)
    if(pending)await pending.then(browser=>browser.close()).catch(()=>{})
  }
  const server=createServer(async(req,res)=>{
    req.resume()
    res.setHeader('Content-Type','application/json')
    if(req.method==='POST' && req.url===path){
      const sessionId=randomUUID()
      const pending=launch()
      sessions.set(sessionId,pending)
      try{
        const {endpoint}=await pending
        res.end(JSON.stringify({value:{sessionId,capabilities:{'se:cdp':endpoint}}}))
      }catch{
        sessions.delete(sessionId)
        res.writeHead(500).end(JSON.stringify({value:{message:'无法启动本机无头 Chrome'}}))
      }
    }else if(req.method==='DELETE' && req.url?.startsWith(path+'/')){
      await close(req.url.slice(path.length+1))
      res.end('{"value":null}')
    }else res.writeHead(404).end()
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  return {
    url:'http://127.0.0.1:'+(server.address() as AddressInfo).port+path.slice(0,-'session'.length),
    async close(){
      server.close()
      server.closeAllConnections()
      await Promise.all([...sessions.keys()].map(close))
    },
  }
}
