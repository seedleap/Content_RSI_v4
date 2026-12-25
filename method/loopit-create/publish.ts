import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { check, dockBound, id, parse, project, verifyReceipt, type Json } from '../../system/release/loopit.ts'
import { copySource, digestSource, readJSON, withLock, writeJSON } from '../../system/workshop/files.ts'
import { safeLine } from '../../system/workshop/runtime.ts'
import { canCreate, local } from './base.ts'
import type { Call } from './mcp.ts'

const delivery = '.loopit/local/delivery.json'
const binding = '.loopit/local/project.json'
const include=(name:string)=>!name.split('/').some(p=>
  /^(?:CLAUDE(?:\.local)?\.md|GEMINI\.md|\.lan|\.gemini|\.github|\.loopit-inputs|\.mcp\.json|\.vscode|\.idea|\.netrc|credentials(?:\.json)?|auth\.json|config\.toml|reference\.(?:mp4|mov|webm|m4v|avi|mkv))$/i.test(p))

type Commit={projectId:string, taskId:string, digest:string, build?:string, cdnUrl?:string, warning?:string}
type Journal={
  linking?:boolean
  job?:{dir:string,projectId:string,base?:string,uploading?:{taskId:string,digest:string,dockUrl?:string}}
  commit?:Commit
}

function status(raw:Json, expected:{projectId:string,taskId?:string,build?:string}) {
  const rows=raw.results??raw.games
  check(rows?.length===1 && rows[0].projectId===expected.projectId,'Creator 返回了其他项目')
  const row=rows[0]
  if(['live','in_review'].includes(row.status)) {
    const receipt=verifyReceipt(JSON.stringify(raw),expected)
    return {...receipt,visibility:'public'}
  }
  return {status:row.status??'unknown',problem:row.error && safeLine(String(row.error.fix??row.error.message))}
}

export async function publish(dir:string, mode:'publish'|'preview'|'status', call:Call, cover?:string) {
  const home=local(dir), record=join(home,'create-release.json')
  return withLock(home, async()=>{
    const state:Journal=existsSync(record)?readJSON(record):{}
    const save=()=>writeJSON(record,state)
    // Creator writes the preview receipt before finalizing the binding. Require
    // both, even if stdout was lost after a successful commit.
    function finish(upload:Json) {
      const job=state.job!
      const {taskId,digest,dockUrl}=job.uploading!
      const workspace=join(home,job.dir), {projectId}=job
      const committed=project(workspace)
      check(upload.kind==='game.publication' && upload.status==='published' && upload.projectId===projectId &&
        committed.projectId===projectId && committed.taskId===taskId && !existsSync(join(workspace,delivery)) &&
        [upload.taskId,upload.task_id].every(n=>n==null || n===taskId),'Creator 未确认提交本次预览')
      check(!dockUrl || dockBound(workspace,projectId,dockUrl),'预览缺少本次 Dock 绑定')
      const before=project(dir)
      check(before.projectId===projectId && (before.taskId===job.base || before.taskId===taskId),'上传期间原绑定已改变')
      writeJSON(join(dir,binding),readJSON(join(workspace,binding)))
      const warning=upload.descriptionDoc?.status==='missing' ? '请补齐 README.md' :
        upload.runtimeBootstrap && !['ok','present'].includes(upload.runtimeBootstrap.status) ? '请检查 Runtime' : undefined
      state.commit={projectId,taskId,digest,build:upload.buildId??upload.build_id,cdnUrl:upload.cdnUrl,warning}
      delete state.job
      save()
    }
    if(state.job){
      const {dir:name,uploading}=state.job
      check(/^upload-[a-zA-Z0-9]+$/.test(name) && lstatSync(join(home,name)).isDirectory(),'原交付路径无效')
      if(uploading){
        const receipt=join(home,name,'.loopit/publish-game.json')
        check(existsSync(receipt),'上次上传结果未确认，先核对原交付 '+join(home,name))
        finish(parse(readFileSync(receipt,'utf8')).result)
        rmSync(join(home,name),{recursive:true,force:true})
      }
    }
    if(mode==='status'){
      const link=project(dir)
      const current=await call('get_release_status',{projectIds:[link.projectId]})
      return {...link,...status(current,link), pending:state.job?.dir}
    }
    const listing=join(dir,'release.en.json')
    const {title,description}=existsSync(listing)?readJSON<Json>(listing):{}
    check(!existsSync(join(dir,delivery)),'原目录已有 Creator 交付，请先核对原任务')
    if(!existsSync(join(dir,binding))){
      check(!state.linking && !state.job && !state.commit && canCreate(dir),
        '未找到原项目绑定。请用 Creator 核对原项目，避免重复建项')
      check(typeof title==='string' && title.trim(),'新作品需要 release.en.json 中的 title')
      state.linking=true
      save()
      const linked=await call('link_project',{workspace:dir,newProjectName:title})
      check(linked.linked && project(dir).projectId===linked.projectId,'Creator 未确认新项目绑定')
    }
    state.linking=false
    const link=project(dir), {projectId}=link
    check(!state.commit || state.commit.projectId===projectId,'原项目绑定已变化')
    const old=state.job
    if(old){
      check(old.projectId===projectId && old.base===link.taskId,'未完成的交付与原项目不符')
    }
    const workspace=mkdtempSync(join(home,'upload-'))
    try {
      copySource(dir,workspace,include)
      const digest=digestSource(workspace)
      if(old || !state.commit || state.commit.digest!==digest || link.taskId!==state.commit.taskId){
        local(workspace)
        writeJSON(join(workspace,binding),readJSON(join(dir,binding)))
        // Reuse Creator's idempotency key after a failed build/deploy, but rebuild
        // the source snapshot so a removed file can never reappear on retry.
        if(old){
          const path=join(home,old.dir,delivery)
          if(existsSync(path))writeJSON(join(workspace,delivery),readJSON(path))
        }
        const job:NonNullable<Journal['job']>={dir:basename(workspace),projectId,base:link.taskId}
        state.job=job
        save()
        if(old)rmSync(join(home,old.dir),{recursive:true,force:true})
        let taskId:string|undefined, dockUrl:string|undefined
        for(const tool of ['deploy_dock','deploy_colyseus']){
          const dock=tool==='deploy_dock'
          if(dock && !existsSync(join(workspace,'backend/src/handler.ts')))continue
          const result=await call(tool,{workspace}), d=result.deployment
          check(result.projectId===projectId && d?.projectId===projectId && d.deployed===true &&
            result.kind===(dock?'game.dock':'game.colyseus') && result.status===(dock?'ready':'registered'),
            tool+' 部署未确认')
          const task=id(d.taskId,'交付号')
          check((!taskId || taskId===task) && task!==link.taskId &&
            parse(readFileSync(join(workspace,delivery),'utf8')).task_id===task,'Creator 交付号不一致')
          taskId=task
          if(dock){
            check(d.functionUrl && d.healthFingerprint,'Dock 未就绪')
            dockUrl=d.functionUrl
          }
        }
        check(taskId,'未获得联机交付号')
        job.uploading={taskId,digest,dockUrl}
        save()
        finish(await call('publish_game',{workspace}))
      }
      const {digest:_,...receipt}=state.commit!
      if(mode==='preview')return {...receipt,status:'preview'}
      check(!receipt.warning,'预览已提交，'+receipt.warning)
      const head=project(dir)
      check(head.projectId===projectId && head.taskId===receipt.taskId,'本次预览与项目绑定不符')
      const coverImage=cover??['png','jpg','jpeg','webp','gif'].map(ext=>join(dir,'cover.'+ext))
        .find(path=>lstatSync(path,{throwIfNoEntry:false})?.isFile())
      const args={visibility:'public',games:[{workspace:dir,description,coverImage}]}
      const release=await call('release_games',args)
      // Only the official release operation is safe to repeat after an unknown result.
      const response=release.results?.[0]?.status==='unknown' ? await call('release_games',args) : release
      return {...receipt,...status(response,receipt)}
    } finally {
      if(state.job?.dir!==basename(workspace))rmSync(workspace,{recursive:true,force:true})
    }
  })
}
