import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { configureAccounts } from '../release/accounts.ts'
import { autoRelease } from '../release/automatic.ts'
import type { Receipt } from '../release/index.ts'
import { productionReader } from '../release/readiness.ts'
import { digestSource, sha, writeJSON } from '../workshop/files.ts'
import type { Game } from '../workshop/ledger.ts'

test('改版查态复用启用池的第六个原号，账号异常在测试端交付前停止',async t=>{
  const home=realpathSync(mkdtempSync(join(tmpdir(),'v4-reader-')))
  const env={...process.env}
  for(const key of Object.keys(env))if(key.startsWith('CONTENT_RSI_V4_'))delete process.env[key]
  Object.assign(process.env,{HOME:home,USERPROFILE:home,TMPDIR:home,PATH:home})
  t.after(()=>{
    for(const key of Object.keys(process.env))if(!(key in env))delete process.env[key]
    Object.assign(process.env,env)
    rmSync(home,{recursive:true,force:true})
  })
  assert.equal(homedir(),home)
  function file(name:string,content:string){
    const path=join(home,name)
    mkdirSync(dirname(path),{recursive:true})
    writeFileSync(path,content,{mode:0o700})
    return path
  }
  const runtime='.loopit-ops/toolkits/current/runtime'
  const binary=file(runtime+'/bin/launch-loopit','#!/bin/sh\nexit 73\n')
  const lib=runtime+'/dist/localkit/'
  file(lib+'package.json','{"type":"module"}')
  file(lib+'browser-login.js',`
    import {readFileSync} from 'node:fs'
    export const DEFAULT_LOCAL_API_URL='https://example.invalid'
    export const readSavedCredentials=env=>JSON.parse(readFileSync(env.LOOPIT_HOME+'/credentials.json'))
  `)
  const pid='abcdef01-2345-6789-abcd-0123456789ab'
  file(lib+'api.js',`
    export class LocalApi{
      constructor(url,key){if(url!=='https://example.invalid'||!key.startsWith('lpk_prod_6_'))throw Error()}
      async call(verb,url,body){
        if(verb!=='POST'||url!=='/projects/${pid}/pull'||body.cursor!==0||body.limit!==1)throw Error()
        return {value:{files:['private'],total:12,base_task_id:'next',busy:false,uncommitted:false}}
      }
      async publication(id){
        return {project_id:id,task_id:'live',visibility:'public',state:'live',audit_status:'approved'}
      }
      async delivery(task){return {task_id:task,project_id:task==='next'?'${pid}':'other',status:'succeeded'}}
    }
  `)
  const aliases=['one','two','three','four','five','six']
  const accounts=Object.fromEntries(aliases.map((id,i)=>{
    const keyId=String(i+1)
    file('.loopit-profiles/'+id+'/credentials.json',JSON.stringify({key:'lpk_prod_'+keyId+'_'+'x'.repeat(43)}))
    return [id,{id,env:'prod',keyId,enabled:true,loopitHome:id}]
  }))
  const pool={allocationMode:'random',splitAccounts:aliases,accounts}
  const config=file('.loopit-publisher-private/official-accounts.json',JSON.stringify(pool))
  const profile=sha(join(home,'.loopit-profiles/six'))
  const staging=dirname(file('.loopit-profiles/staging/credentials.json','{}'))
  const gameId='demo', dir=join(home,gameId)
  const binding=file('demo/releases/official.json',JSON.stringify({gameId,accountId:'six',profile}))
  const {prod}=configureAccounts(dir)
  const read=()=>productionReader(prod.accountId,prod.profile,binary)
  const probe=await read()
  const state={target:'prod',profile,projectId:pid,taskId:'next',baseTaskId:'live'} as Receipt
  const signal=new AbortController().signal
  const result=await probe(state,signal)
  assert.equal(result.stage,'ready')
  assert.doesNotMatch(JSON.stringify(result),/private|lpk_/)
  assert.equal((await probe({...state,taskId:'drift'},signal)).stage,'drift')
  await assert.rejects(probe({...state,profile:sha(staging)},signal),/原账号/)
  await assert.rejects(productionReader('five',profile,binary),/正式查态/)
  await assert.rejects(productionReader('six',profile,binding),/正式查态/)
  accounts.six.enabled=false
  writeJSON(config,pool)
  await assert.rejects(read(),/正式查态/)
  accounts.six.enabled=true
  accounts.six.keyId='7'
  writeJSON(config,pool)
  await assert.rejects(read(),/正式查态/)
  const prior={gameId,releaseId:'prev',status:'live',step:'release-status',taskId:'live',coverDigest:sha('cover')}
  writeJSON(join(dir,'releases/prod.json'),{...prior,target:'prod',profile,projectId:pid})
  const original={...prior,target:'staging',profile:sha(staging),projectId:'staging'}
  const receipt=join(dir,'releases/staging.json')
  writeJSON(receipt,original)
  for(const name of ['package.json','pnpm-lock.yaml','server/package.json','server/pnpm-lock.yaml','public/colyseus.json','README.md'])
    file('demo/candidate/'+name,'stub')
  const candidate=dirname(file('demo/candidate/release.en.json','{"title":"Demo","description":"Test game"}'))
  const current={methodId:sha('method'),runId:'revise',digest:digestSource(candidate)}
  const g:Game={gameId,current,status:'ready',schemaVersion:1,title:'Demo',url:'',createdAt:'',updatedAt:'',
    run:{...current,phase:'done',repairs:0,inputTokens:null,outputTokens:null}}
  await assert.rejects(autoRelease(dir,g,signal,()=>{},candidate),/正式查态/)
  assert.deepEqual(JSON.parse(readFileSync(receipt,'utf8')),original)
  assert.deepEqual(JSON.parse(readFileSync(binding,'utf8')),{gameId,accountId:'six',profile})
})
