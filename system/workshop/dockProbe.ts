// 在单独的进程里加载 Creator 的部署函数。它先查类型，通过后才发部署请求。请求全部由替身拦下，不联系平台。
import { pathToFileURL } from 'node:url'

const [publisher, workspace] = process.argv.slice(2)
let asked = false, problem = ''
const stop = async () => { asked = true; throw new Error('模拟请求，禁止上传') }
globalThis.fetch = stop
try {
  const { deployDock } = await import(pathToFileURL(publisher).href)
  await deployDock(workspace, {
    LOOPIT_USER_ID:'mock', LOOPIT_TASK_ID:'check', LOOPIT_PROJECT_ID:'demo',
    SUPABASE_DEPLOY_URL:'https://deploy.invalid/*', SUPABASE_FUNCTION_URL:'https://dock.invalid/*',
  }, stop)
  problem = '没有发出部署请求'
} catch (e) { problem = e instanceof Error ? e.message : String(e) }
console.log('DOCK CHECK ' + JSON.stringify(asked ? {passed:true} : {passed:false,problem:problem.slice(0,65536)}))
