import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { boundOfficial } from './accounts.ts'
import type { Receipt } from './index.ts'

type Identity={pid:string;account:string;task:string;base:string;parent?:string}
type Probe={
  live:{ok:boolean;owned:boolean;pid:string;account:string;head?:{baseTaskId?:string;busy?:boolean;uncommitted?:boolean}
    publication?:{projectId?:string;taskId?:string;visibility?:string;state?:string;auditStatus?:string}}
  delivery:{ok:boolean;taskId?:string;projectId?:string;status?:string;unsupported?:boolean}
}
type Read=()=>Promise<Probe>
export function classifyReadiness(expected:Identity,{live,delivery}:Probe){
  const {pid,account,task,base,parent}=expected
  const head=live.head,pub=live.publication
  if(!pid||!base||!task||task===base||!account||live.account!==account||live.pid!==pid||
    (parent!==undefined && (!parent||parent===task||parent===base))||
    (pub?.projectId && pub.projectId!==pid)||(head?.baseTaskId && ![task,parent??base].includes(head.baseTaskId))||
    (delivery.projectId && delivery.projectId!==pid)||(delivery.taskId && delivery.taskId!==task))return 'drift'
  if(!live.ok||!live.owned||!pub||!head||pub.projectId!==pid)return 'unverified'
  if(pub.taskId===task){
    if(pub.visibility==='public' && (pub.state==='live'||pub.state==='in_review'))return 'already_visible'
    return 'drift'
  }
  if(pub.taskId!==base||pub.visibility!=='public'||pub.state!=='live'||pub.auditStatus!=='approved')return 'drift'
  if(delivery.unsupported)return 'unsupported'
  if(!delivery.ok||delivery.taskId!==task||delivery.projectId!==pid)return 'unverified'
  if(['failed','cancelled','canceled','rejected','aborted'].includes(delivery.status??''))return 'delivery_failed'
  if(!['succeeded','completed'].includes(delivery.status??''))return 'delivery_in_progress'
  if(head.busy!==false||head.uncommitted!==false||head.baseTaskId!==task)return 'head_not_ready'
  return 'ready'
}
type Stage=ReturnType<typeof classifyReadiness>|'deadline'
export type Readiness={stage:Stage,observations:Stage[],waitedMs:number}

// Runs only in the original authorized call before the first release. Never retries a write.
export async function pollReadiness(expected:Identity,read:Read,signal:AbortSignal,
    waits:readonly number[]=[2000,4000,8000,12000,15000,15000]):Promise<Readiness>{
  const start=Date.now(), observations:Stage[]=[]
  const deadline=AbortSignal.any([signal,AbortSignal.timeout(60000)])
  let stage:Stage='unverified'
  for(let i=0;i<=waits.length;i++){
    signal.throwIfAborted()
    try{
      if(i)await sleep(waits[i-1],undefined,{signal:deadline})
      deadline.throwIfAborted()
      let rejectRead:()=>void=()=>{}
      try{
        const end=new Promise<never>((_,reject)=>{
          rejectRead=()=>reject(Error('readiness timeout'))
          deadline.addEventListener('abort',rejectRead,{once:true})
        })
        stage=classifyReadiness(expected,await Promise.race([read(),end]))
      }finally{deadline.removeEventListener('abort',rejectRead)}
    }catch{
      signal.throwIfAborted()
      stage=deadline.aborted?'deadline':'unverified'
    }
    observations.push(stage)
    if(!['delivery_in_progress','head_not_ready','unverified'].includes(stage))break
  }
  return {stage,observations,waitedMs:Date.now()-start}
}

// Creator 的只读接口。只查第一页的项目头，不拉整份源码或保留平台响应。
export async function productionReader(id:string,profile:string,binary:string|undefined){
  try{
    const {home,keyId,lib}=boundOfficial(id,profile,binary)
    const {LocalApi}=await import(pathToFileURL(join(lib,'api.js')).href)
    const login=await import(pathToFileURL(join(lib,'browser-login.js')).href)
    const saved=await login.readSavedCredentials({LOOPIT_HOME:home})
    const key=String(saved.key??'').trim(), match=/^lpk_prod_(\d+)_[\w-]+$/.exec(key)
    if(!match || (keyId!=null && match[1]!==String(keyId)))throw Error()
    const client=new LocalApi(saved.api_url||saved.apiUrl||saved.url||login.DEFAULT_LOCAL_API_URL,key)
    if(typeof client.call!=='function'||typeof client.publication!=='function'||typeof client.delivery!=='function')throw Error()
    return async (state:Receipt,signal:AbortSignal)=>{
      const expected={account:id,pid:state.projectId!,task:state.taskId!,base:state.baseTaskId!,parent:state.uploadParentTaskId}
      const {pid,task}=expected
      if(!pid || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(pid) ||
        !task || !/^[\w-]{1,128}$/.test(task) || state.profile!==profile || state.target!=='prod')
        throw Error('正式查态项目、原账号或交付编号不符')
      const api=client.until?.(Date.now()+60_000)??client
      return pollReadiness(expected,async()=>{
        const [pull,pub,delivery]=await Promise.all([
          api.call('POST','/projects/'+pid+'/pull',{cursor:0,limit:1}),
          api.publication(pid),api.delivery(task).catch(()=>undefined)
        ])
        const page=pull?.value??pull
        const owned=Array.isArray(page?.files)&&page.files.length<=1&&typeof page.total==='number'
        return {
          live:{account:id,pid,owned,ok:owned&&!!pub,
            head:{baseTaskId:String(page?.base_task_id??''),busy:page?.busy,uncommitted:page?.uncommitted},
            publication:{projectId:String(pub?.project_id??pub?.projectId??pid).trim().toLowerCase(),taskId:String(pub?.task_id??pub?.taskId??''),
              visibility:pub?.visibility,state:pub?.state,auditStatus:pub?.audit_status??pub?.auditStatus}},
          delivery:{ok:!!delivery,taskId:String(delivery?.task_id??task),projectId:delivery?.project_id?.trim().toLowerCase(),
            status:String(delivery?.status??delivery?.state??'').trim().toLowerCase()}
        }
      },signal)
    }
  }catch{throw Error('正式查态账号或工具不符，未发起交付')}
}
