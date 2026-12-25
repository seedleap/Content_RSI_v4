import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { check, checkBundle } from './release/loopit.ts'
import type { ReleaseTags } from './release/revs.ts'

// Legacy adapters may intentionally filter all native lifecycle events. Use the
// platform sink directly, never the outcome route or the game's event filter.
const marker = `import { reportCustomProjectEvent as reportTrialVersion } from '@seedleap/loopit-runtime'
function sendTrialVersion() {
  type Build = { env?: { PROD?: boolean; VITE_RSI_PUBLICATION_REV?: string; VITE_RSI_CREATIVE_REV?: string } }
  const tag = (import.meta as Build).env?.VITE_RSI_PUBLICATION_REV
  if (!(import.meta as Build).env?.PROD || typeof tag !== 'string' || !/^v3_[a-f0-9]{64}_[a-f0-9]{32}$/.test(tag) ||
      tag.slice(0,67) !== (import.meta as Build).env?.VITE_RSI_CREATIVE_REV) return
  try {
    reportTrialVersion({eventType:'iteration_version',elementId:'public',elementType:'game',raw:{creative_rev:tag}})
  } catch { /* Transport failure leaves the version unknown. Do not change assignment or input. */ }
}
`

export function withTrialMarker(body:string) {
  const assigned='    page.assigned = true\n'
  check(body.split(assigned).length===2,'分配确认路径已变化，请先复核版本上报')
  return marker+body.replace(assigned,assigned+'    sendTrialVersion()\n')
}

export function hasRuntime(work:string) {
  const file=join(work,'package.json')
  if(!existsSync(file))return false
  const pkg=JSON.parse(readFileSync(file,'utf8'))
  return !!(pkg.dependencies?.['@seedleap/loopit-runtime'] || pkg.devDependencies?.['@seedleap/loopit-runtime'])
}

export function hasTrialMarker(work:string) {
  const file=join(work,'src/trial-client.ts')
  return existsSync(file) && readFileSync(file,'utf8').replaceAll('\r\n','\n').startsWith(marker)
}

export function checkTrialMarker(work:string,tags:ReleaseTags|undefined) {
  if(!hasTrialMarker(work))return
  check(tags,'旧作实验缺本次候选的发布标记')
  try { checkBundle(work,[tags.VITE_RSI_PUBLICATION_REV,'iteration_version']) }
  catch { throw new Error('旧作实验成品缺独立版本事件或本次完整发布号，检查分配入口和构建环境变量') }
}
