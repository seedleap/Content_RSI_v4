// 会话停下的原因里，哪些是上游、网络或账号的问题。都与作品无关，不算作品失败。
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readJSON } from '../workshop/files.ts'
import { hub } from '../workshop/opus.ts'
import { offline } from '../release/diagnostics.ts'

// Hub 主动收尾只说明原槽位触线。自动选槽没选到，也不代表原会话都不能继续。
export const wrapped = (problem='') => /^Claude 回合未完成 Slot reached quota wrap threshold\b/i.test(problem)
export const noSlot = (problem='') => /^Claude 回合未完成 Auto-pick failed: No eligible slot available\b/i.test(problem)

// 已入队作品的工坊版本不变。只按作品的原会话编号读 Hub 的绑定，不查会话内容、不指定或改换槽位。
export function sessionSlot(id:string) {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) return
  try {
    const file = join(homedir(),'.loopit-ops/control-hub-sessions',id+'.json')
    const {slotId} = readJSON<{slotId:string}>(file)
    if (/^\d+$/.test(slotId)) return String(slotId)
  } catch { /* 缺绑定的按未知槽位试跑 */ }
}

// 只用 Hub 明示的五小时收尾线，不拿它推算周限额。查不到时仍由原槽位单款试跑。
export function fullSlots() {
  const full = new Set<string>()
  try {
    const {ok,slots,wrapThreshold} = JSON.parse(execFileSync(process.execPath,[hub(),'slots'],
      {encoding:'utf8',timeout:3000,stdio:['ignore','pipe','ignore']}))
    if (ok && wrapThreshold>0) for (const slot of slots)
      if (slot.fiveHourPct>=wrapThreshold) full.add(String(slot.id))
  } catch { /* Hub 没响应不阻塞其他环节 */ }
  return full
}

// limit 限流或用量到顶　network 断线　overload 上游临时出错（5xx、529）　auth 登录或授权失效
export type Trouble = 'limit'|'network'|'overload'|'auth'
export const troubles:Record<Trouble,string> = {limit:'模型用量到顶或限流',network:'网络断开',overload:'模型服务临时出错',auth:'登录或授权失效'}

export const limited = (problem='') =>
  /usage limit|rate.?limit|limit (?:reached|exceeded|will reset)|(?:hit|reached) your .{0,24}limit|quota|credit balance|insufficient credits|\b(?:http|status|error)[ :]*429\b|限额|额度/i.test(problem)
// 断线、代理不通，或会话因为连不上模型而没能启动。
export const cutOff = (problem='') => offline.test(problem) ||
  /Terminal did not reach ready state|API Error: (?:Connection|Unable to connect)|stream disconnected|error sending request|UNEXPECTED_EOF_WHILE_READING|SSL_ERROR_SYSCALL|net::ERR_(?:INTERNET_DISCONNECTED|NETWORK_CHANGED|PROXY_CONNECTION_FAILED|NAME_NOT_RESOLVED|ADDRESS_UNREACHABLE|TIMED_OUT|CONNECTION_\w+)/i.test(problem)
const overloaded = /overloaded|(?:api error|status|http)[ :(]*5\d\d\b|internal server error|bad gateway|service unavailable|gateway time-?out/i
// 原因经 safeLine 处理过，token 这类词后面的内容已经隐去。
const locked = /(?:requires|run) \/login|not logged in|sign in again|invalid api key|authentication_error|permission_error|oauth token|refresh token|(?:api error|status|http)[ :(]*40[13]\b|(?:account|organization) (?:has been|is) (?:disabled|suspended)/i
// 明说整个账号用量到顶。限流和“某个 Slot 到顶”可能只碰上这一款。
export const everyone = (problem:string) => /usage limit|(?:hit|reached) your|credit|限额|额度/i.test(problem)

// 除了用量，只认会话自己的报错。验收报错里也会出现本机服务的 ECONNREFUSED 和 HTTP 500，那是作品的问题。
export function troubleOf(problem:string, session=problem.startsWith('Claude 回合未完成')):Trouble|undefined {
  if (session && locked.test(problem)) return 'auth'
  if (limited(problem)) return 'limit'
  if (session && cutOff(problem)) return 'network'
  if (session && overloaded.test(problem)) return 'overload'
}

const minute = 60*1000, hour = 60*minute, day = 24*hour
const units:Record<string,number> = {d:day,h:hour,m:minute,s:1000}
const months = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec']
// 某个时区此刻钟面上的时间，按 UTC 记。没给时区就按本机的。
function wall(at:number, timeZone?:string) {
  const parts = new Intl.DateTimeFormat('en-US',{timeZone,hourCycle:'h23',year:'numeric',month:'numeric',day:'numeric',hour:'numeric',minute:'numeric',second:'numeric'}).formatToParts(at)
  const of = (type:string) => Number(parts.find(p => p.type===type)!.value)
  return Date.UTC(of('year'),of('month')-1,of('day'),of('hour'),of('minute'),of('second'))
}
// 报错里写明的用量重置时间。at 是报错的时刻。看不懂的不猜，由调用方定时试。
export function resetAt(problem:string, at:number):number|undefined {
  const found = read(problem,at)
  return found!==undefined && Number.isFinite(found) && found<at+8*day ? found : undefined
}
function read(problem:string, at:number) {
  const epoch = /\|(\d{10})\b/.exec(problem)
  if (epoch) return Number(epoch[1])*1000
  const text = /\b(?:resets?|again|until|retry)\b.*/is.exec(problem)?.[0]
  if (!text) return
  const iso = /\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)/.exec(text)
  if (iso) return Date.parse(iso[0])
  const span = /\b(?:in|after)[ :]+((?:\d+ ?(?:days?|hours?|hrs?|minutes?|mins?|seconds?|secs?|[dhms])\b[ ,]*(?:and )?)+)/i.exec(text)
  if (span) return at+[...span[1].matchAll(/(\d+) ?([dhms])/gi)].reduce((sum,[,n,unit]) => sum+Number(n)*units[unit.toLowerCase()],0)
  const m = /(?:\b([a-z]{3})[a-z]* (\d{1,2})(?:st|nd|rd|th)?,?(?: (\d{4}),?)? (?:at )?)?\b(\d{1,2})(?::(\d\d))? ?(am|pm)?\b(?: ?\(?(UTC|GMT|[A-Z][a-z]+\/[\w/+-]+)\)?)?/i.exec(text)
  if (!m || (m[5]===undefined && !m[6])) return
  const [,month,date,year,h,min,half,zone] = m
  const named = month===undefined ? undefined : months.indexOf(month.toLowerCase())
  if (named===-1 || Number(h)>23) return
  try {
    const here = new Date(wall(at,zone)), hours = half ? Number(h)%12+(/pm/i.test(half) ? 12 : 0) : Number(h)
    const on = (y:number) => {
      const clock = Date.UTC(y,named ?? here.getUTCMonth(),Number(date ?? here.getUTCDate()),hours,Number(min ?? 0))
      return clock-(wall(clock,zone)-clock)
    }
    const reset = on(Number(year ?? here.getUTCFullYear()))
    // 只写了几点的，已经过去一小时以上就是明天。年底报的一月是明年。
    if (named===undefined) return reset<at-hour ? reset+day : reset
    return year===undefined && reset<at-180*day ? on(here.getUTCFullYear()+1) : reset
  } catch { /* 不认识的时区 */ }
}
