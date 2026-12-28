// 无运行时依赖。每次挂载一份状态，暂停、断线和换房不重置首操或重放事件。
import { trialSchema } from './trial-schema.ts'
import { roomDigest, sha256 } from './room-digest.ts'

type Scalar = string | number | boolean | null
type Raw = Record<string, Scalar>
// 仅发布构建带已核验的成品摘要。开发预览与 Node 校验没有版本标记。
type Build = ImportMeta & { env?: { PROD?: boolean; VITE_RSI_CREATIVE_REV?: string; VITE_RSI_PUBLICATION_REV?: string } }
const tag = (import.meta as Build).env?.VITE_RSI_CREATIVE_REV
const revision = (import.meta as Build).env?.PROD && tag && /^v3_[a-f0-9]{64}$/.test(tag) ? tag : undefined
// 核心事件记录发布标记，普通事件沿用源码摘要。
const publication = (import.meta as Build).env?.VITE_RSI_PUBLICATION_REV
const coreTag = revision && publication?.startsWith(revision + '_') && /^v3_[a-f0-9]{64}_[a-f0-9]{32}$/.test(publication)
  ? publication : undefined
const coreEvents = new Set(['enter_game', 'room_joined', 'first_core_action', 'round_or_milestone'])
export function eventRaw<T extends Raw>(raw: T) {
  return revision ? { ...raw, creative_rev: revision } : raw
}
type Event = { eventType: string; elementId: string; elementType: 'game'; raw: Raw }
type Connection = 'idle' | 'connecting' | 'connected' | 'awaiting_seat' | 'reconnecting' |
  'disconnected' | 'failed' | 'offline' | 'left'
type State = {
  active: boolean; ready: boolean; mode: 'blocked' | 'practice' | 'live' | 'pending'
  connection: Connection; roomId?: string; ended?: boolean; trialUser?: string; opening?: boolean
}

const kinds = new Set([
  'action_attempt', 'action_result', 'tutorial_state', 'goal_state', 'progress_opportunity',
  'continuation_state', 'interaction_opportunity', 'challenge_start', 'cycle_complete',
  'feedback_state', 'progress_apply_result', 'progress_restore_result', 'human_visibility',
])
const resultKinds = new Set(['action_result', 'cycle_complete', 'progress_apply_result'])
// 收银台打开时，安卓 App 会暂停网页，页面变成不可见，购买结果在恢复之前就返回。它只是如实记一笔，
// 不受前后台、断线和结算的限制，其余校验照旧。
const cashierResult = 'gameplay_purchase_result'
const sensitive = /password|passwd|secret|token|apikey|auth|credential|cookie|privatekey|signature|sessionid|userid|account|nickname|username|playerid|realname|email|phone|address|deviceid|fingerprint|location|chat|message|save|rawinput|clipboard|^(__proto__|proto|prototype|constructor|uid|rid|ip|name|user|text|input|url|payload|body|key|arm|experimentid)$/i
const secretValue = /^(?:sk[-_]|gh[pousr]_|github_pat_|bearer|eyJ|\d{10,}$|[a-f\d]{32,}$|[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$|(?:\d{1,3}\.){3}\d{1,3}$)/i
function label(v: unknown): v is string {
  return typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/.test(v) && !secretValue.test(v)
}

// 原生桥有自己的封装字段。只在这个事件中解释它们，普通 track 的私有字段禁令不变。
// 按实验标识存配置。历史两组沿用同一摘要、同一半区。只接受已登记的组。
type Split = {arms:readonly string[], weights:readonly number[]}
const defaultSplit:Split={arms:['A','B'],weights:[1,1]}
const plans=new Map<string,Split>()
// Only generated trial clients register outcome routes. Gameplay never supplies room or bucket keys.
type OutcomeRoute = {id:string,epoch:string,revision:string,unit:'room'|'user',event:string,element:string,missElement?:string}
const routes = new Map<string,OutcomeRoute>()
export function registerTrialOutcome(route:OutcomeRoute) {
  const key=JSON.stringify([route.id,route.revision,route.epoch,route.unit])
  const old=routes.get(key)
  if(old && (old.event!==route.event || old.element!==route.element || old.missElement!==route.missElement))
    throw Error('实验结果事件定义冲突')
  routes.set(key,{...route})
}
const split=(id:string)=>plans.get(id)??defaultSplit
export function registerSplit(id:string,arms:readonly string[],weights:readonly number[]){
  const plan={arms:[...arms],weights:[...weights]}
  if(!id || arms.length<2 || arms.length!==weights.length || new Set(arms).size!==arms.length ||
      arms.some(a=>!label(a) || a==='U') || weights.some(w=>!Number.isFinite(w)||w<=0) ||
      !Number.isFinite(weights.reduce((a,b)=>a+b,0)))throw Error('实验分组无效')
  if(plans.has(id) && JSON.stringify(split(id))!==JSON.stringify(plan))throw Error('同一实验存在不同分配规则')
  plans.set(id,plan)
}
export function hasArm(id:string,arm:unknown):arm is string{
  return typeof arm==='string' && split(id).arms.includes(arm)
}
export function pickTrialArm(id:string,digest:string){
  const {arms,weights}=split(id)
  const roll=parseInt(digest.slice(0,12),16)/2**48 * weights.reduce((a,b)=>a+b,0)
  let edge=0
  for(let i=0;i<arms.length;i++)if(roll<(edge+=weights[i]))return arms[i]
  return arms[arms.length-1]
}
export function armBp(id:string,arm:unknown){
  const {arms,weights}=split(id)
  const i=arms.findIndex(a=>a===arm)
  if(i<0)return 0
  const sum=weights.reduce((a,b)=>a+b,0),before=weights.slice(0,i).reduce((a,b)=>a+b,0)
  return Math.round(10000*(before+weights[i])/sum)-Math.round(10000*before/sum)
}
export function trialEffect(id:string,arm:string){
  const control=split(id).arms[0]===arm
  return {control_unchanged:control,treatment_applied:!control}
}
const {event:trial, elements, wire:names} = trialSchema.native
const cancellation = trialSchema.cancellation
type CancelReason = 'account_switched' | 'v3_identity_lost' | 'v3_room_changed'
type TrialOwner = { cancelPage: (page:string, reason:CancelReason) => unknown }
const wire: Readonly<Record<string,string>> = names
const definitions = Object.entries(trialSchema.fields).filter(([,f]) => f.source === 'game')
const trialKeys = new Set(['stage', ...definitions.map(([name]) => wire[name] ?? name)])
const cancelKeys = new Set(['stage', ...cancellation.fields.map(name=>wire[name] ?? name)])
function phaseOf(id: string) {
  return Object.entries(elements).find(([,element]) => element === id)?.[0]
}
// 五阶段与撤销分别投影。桥和宿主负责自己的时间、可见性和发送序号。
export function nativeTrialData(event: string, input: Raw): Raw | undefined {
  const phase = (Object.keys(elements) as (keyof typeof elements)[]).find(k => trialSchema.names.stages[k] === event || trialSchema.stages[k] === event)
  const element = phase ? elements[phase] : (event===trialSchema.names.cancel || event===cancellation.event) ? cancellation.element : undefined
  if (!element) return
  try {
    const out: Raw = {stage: element}
    if (!phase) {
      const outcome = Object.getOwnPropertyDescriptor(input,'outcome')
      if (!outcome || !('value' in outcome)) return
      out.outcome=outcome.value
    }
    for (const [name,spec] of definitions) {
      const key = wire[name] ?? name
      if (!phase && !cancelKeys.has(key)) continue
      const prop = Object.getOwnPropertyDescriptor(input, name) ??
        (key === trialSchema.names.id ? Object.getOwnPropertyDescriptor(input, key) : undefined)
      if (!prop) continue
      if (!('value' in prop) || !prop.enumerable) return
      for (const alias of [key, ...('aliases' in spec ? spec.aliases : [])]) {
        const other = Object.getOwnPropertyDescriptor(input, alias)
        if (other && (!('value' in other) || other.value !== prop.value)) return
      }
      out[key] = prop.value
    }
    const packet = trialInput(out, element)
    return packet && !trialFields(packet,element) ? out : undefined
  } catch { return }
}
// Preserve failures as counterevidence. They never confirm delivery or permit exposure for that opportunity.
function diagnostic(raw: Raw, phase?: string) {
  if (phase==='delivery') return raw.wrong_render===false &&
    (raw.fallback===true || raw.delivered_arm!==raw.assigned_arm)
  return phase==='render' && raw.wrong_render===true && raw.rendered_arm!==raw.assigned_arm &&
    raw.delivered_arm===raw.assigned_arm && raw.control_unchanged===null &&
    raw.treatment_applied===null && raw.effective==null
}
function trialFields(raw: Raw, id: string, declaration = false) {
  const cancel = id===cancellation.element
  const exp=String(raw[names.experiment_id])
  const phase = phaseOf(id)
  if ((!phase && !cancel) || !('stage' in raw)) return 'trial_fields'
  if (!declaration && (raw.stage !== id || raw.field_schema_version !== trialSchema.version || (!cancel && raw[names.allocation_bp] !== armBp(exp,raw.assigned_arm))))
    return 'trial_envelope'
  if (cancel) {
    if (Object.keys(raw).length!==cancelKeys.size) return 'trial_cancel_fields'
    if (declaration) return
    const reason = raw.outcome
    if (typeof reason!=='string' || !Object.prototype.hasOwnProperty.call(cancellation.reasons,reason) ||
        cancellation.reasons[reason as keyof typeof cancellation.reasons]!==raw[names.account_switched] ||
        (raw.unit!=='room' && cancellation.roomOnly.some(x=>x===reason))) return 'trial_cancel_reason'
  }
  const negative = !declaration && diagnostic(raw,phase)
  for (const [name, spec] of definitions) {
    const key = wire[name] ?? name, v = raw[key]
    if (cancel && (!cancelKeys.has(key) || name==='account_switched')) continue
    const needed = !('phases' in spec) || spec.phases.some(p => p === phase)
    if (name === 'rid') {
      if (declaration) continue
      if (raw.unit === 'user' && !(key in raw)) continue
      if (raw.unit !== 'room' || typeof v !== 'string' || !/^[a-f0-9]{64}$/.test(v)) return 'trial_room'
      continue
    }
    if (declaration) {
      if (needed && !('optional' in spec && spec.optional) && !(key in raw)) return 'trial_missing_' + key
      continue
    }
    if (!needed) {
      if (v != null) return 'trial_early_' + key
      continue
    }
    if (negative && v===null && (name==='fallback' && (raw.wrong_render || raw.delivered_arm!==raw.assigned_arm) ||
        raw.wrong_render && (name==='control_unchanged' || name==='treatment_applied' || name==='effective'))) continue
    if (v === undefined && 'optional' in spec && spec.optional) continue
    const valid = spec.type === 'bool' ? typeof v === 'boolean'
      : spec.type === 'ms' ? typeof v === 'number' && Number.isSafeInteger(v) && v >= 1e12 && v < 1e13
      : spec.type === 'int' ? typeof v === 'number' && Number.isSafeInteger(v) && v > 0
      : spec.type === 'arm' ? hasArm(exp,v)
      : spec.type === 'string' && label(v) && (!('enum' in spec) || spec.enum.some(x => x === v))
    if (!valid) return 'trial_invalid_' + key
  }
  if (declaration) return
  if (typeof raw.play_inst !== 'string' || !/^pi_[a-f0-9]{24}$/.test(raw.play_inst) ||
      raw.dedup_key !== raw.play_inst + '.' + raw.exp_seq || (raw.opportunity_id != null &&
      (typeof raw.opportunity_id !== 'string' || !/^op_[a-f0-9]{24}$/.test(raw.opportunity_id)))) return 'trial_nonce'
  if (raw.shared_room !== (raw.unit === 'room')) return 'trial_unit'
  if (cancel) return
  if (raw.pre_seat!==undefined && (phase!=='assignment' || raw.unit!=='user')) return 'trial_seat'
  if (raw.identity_source !== 'platform' || raw.identity_status !== 'known' ||
      raw.internal_override || raw.forced_override || raw.late_identity || raw[names.account_switched] ||
      !raw.foreground || (phase !== 'assignment' && !raw.eligible)) return 'trial_ineligible'
  if (negative) return phase==='render' && Number(raw.render_at)>Number(raw.event_at) ? 'trial_clock' : undefined
  if (raw.fallback || raw.wrong_render) return 'trial_ineligible'
  const arm = raw.assigned_arm
  if (!hasArm(exp,arm) || [raw.delivered_arm, raw.rendered_arm].some(v => v != null && v !== arm))
    return 'trial_arm'
  if (phase === 'render' || phase === 'exposure') {
    const expected = trialEffect(exp,arm)
    if (raw.control_unchanged !== expected.control_unchanged || raw.treatment_applied !== expected.treatment_applied ||
        raw.effective === false) return 'trial_effect'
    if (Number(raw.render_at) > Number(raw.event_at)) return 'trial_clock'
  }
}

// 只接受自身可枚举数据属性。识别新版失败时禁止转回宽松的旧事件。
function trialInput(raw: unknown, element:string): Raw | false | undefined {
  try {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
    const keys = Reflect.ownKeys(raw)
    const cancel = element===cancellation.element
    if (!cancel && !keys.some(k => ['field_schema_version','creative_rev','exp_seq','shared_room','rid','unit','pre_seat'].includes(String(k)))) return
    const proto = Object.getPrototypeOf(raw)
    if (proto !== Object.prototype && proto !== null) return false
    const data: Raw = Object.create(null)
    for (const k of keys) {
      if (typeof k !== 'string' || !(cancel ? cancelKeys : trialKeys).has(k)) return false
      const descriptor = Object.getOwnPropertyDescriptor(raw,k)
      if (!descriptor?.enumerable || !('value' in descriptor)) return false
      const v = descriptor.value
      if (v !== null && !['number','boolean','string'].includes(typeof v)) return false
      data[k] = v
    }
    return data
  } catch { return false }
}

// 仅复制标量数据属性。拒绝访问器、自定义序列化、嵌套对象和原始文字；整条拒收，不悄悄删字段。
function checked(eventType: string, elementId: string, raw: unknown): Raw | undefined {
  try {
    if (typeof eventType !== 'string' || (!kinds.has(eventType) && !/^gameplay_[a-z][a-z0-9_]{0,38}$/.test(eventType)) ||
        !label(elementId) || !/^[a-zA-Z0-9_-]+$/.test(elementId) || !raw || typeof raw !== 'object' || Array.isArray(raw)) return
    const proto = Object.getPrototypeOf(raw)
    if (proto !== null && proto !== Object.prototype) return
    const keys = Reflect.ownKeys(raw)
    const copy: Raw = {}
    for (const key of keys) {
      if (typeof key !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(key) ||
          /^creative_?rev$/i.test(key) || sensitive.test(key.replace(/_/g, ''))) return
      const prop = Object.getOwnPropertyDescriptor(raw, key)
      if (!prop?.enumerable || !('value' in prop)) return
      const v = prop.value
      if (v !== null && typeof v !== 'boolean' && !Number.isFinite(v) && !label(v)) return
      copy[key] = v
    }
    return copy
  } catch { /* 不可信输入不应中断玩法。 */ }
}

export function validTrack(eventType: string, elementId: string, raw: unknown, archived = false, declaration = false): boolean {
  if (eventType === trial && !archived) {
    const packet = trialInput(raw,elementId)
    if (packet !== undefined) return !!packet && !trialFields(packet,elementId,declaration)
  }
  return checked(eventType, elementId, raw) !== undefined
}

export function createGameEvents(report: (event: Event) => unknown,
  clock = () => performance.now(), canReport: (ended: boolean, opening?:boolean) => boolean = () => true) {
  let entered = false, acted = false, live = false, ended = false
  let connection: Connection | undefined, mode = '', lastRoom: string | undefined, playedRoom: string | undefined
  const rooms = new Set<string>(), milestones = new Set<string>()
  const recent: number[] = [], trialRecent = new Map<string,number[]>()
  // The first business call immediately following a confirmed action can use
  // the existing result reserve. Never buffer events or replay a stale context.
  let detail: object | undefined
  function reserveDetail() {
    const turn = detail = {}
    queueMicrotask(() => { if (detail === turn) detail = undefined })
  }
  let trackError: string | undefined
  let user: string | undefined, trialError: string | undefined, opening = false, ready = false
  const owners = new Map<string, TrialOwner>()
  type Binding = {scope:string, user:string, room?:string, seq:number, at:number, locked:boolean, preSeat:boolean, blocked?:string|null,
    result?:{event:string,element:string,missElement?:string,fields:Raw}}
  const pages = new Map<string,Binding>()
  function outcome(event:string,element:string) {
    if (!coreTag || !user || !routes.size || (!live && !ended)) return
    let match:Raw|undefined
    for (const page of pages.values()) {
      const result=page.result
      if (!result || page.locked || page.user!==user || (page.room && page.room!==lastRoom) ||
          result.event!==event || (result.element!==element && result.missElement!==element)) continue
      if (match) return // Ambiguous parallel trials must not duplicate a business receipt.
      match=result.fields
    }
    return match
  }
  function allowed(beforeSeat=false) {
    try { return canReport(ended,beforeSeat) === true } catch { return false }
  }
  function nowMs() {
    try { return clock() } catch { return NaN }
  }

  function emit(eventType: string, elementId: string, raw: Raw = {}, versioned = false) {
    try {
      const link = versioned ? undefined : outcome(eventType,elementId)
      const data = link ? { ...raw, ...link } :
        versioned ? raw : coreTag && coreEvents.has(eventType) ? { ...raw, creative_rev: coreTag } : eventRaw(raw)
      const result = report({ eventType, elementId, elementType: 'game', raw: data })
      if (result && typeof result === 'object') void Promise.resolve(result).catch(() => {})
      // The runtime acknowledges local acceptance synchronously. This never proves ingestion.
      return result === true
    } catch { return false }
  }
  function change(type: string, raw: Raw) {
    const at = nowMs()
    if (Number.isFinite(at)) emit(type, 'game', { ...raw, at_ms: Math.round(at), clock_origin: 'navigation' })
  }
  function observe(s: State) {
    detail = undefined
    live = ended = false
    user = typeof s.trialUser==='string' && s.trialUser.trim()===s.trialUser &&
      !/^(?:anon|guest|null$|undefined$|unknown$|0$)|[\p{Cc}\p{Cs}]/iu.test(s.trialUser) ? s.trialUser : undefined
    ready = s.ready
    opening = s.opening===true && s.active && !s.roomId && !s.ended && !playedRoom &&
      (s.connection==='idle' || s.connection==='connecting' || s.connection==='awaiting_seat')
    // State changes can outlive Game's preview component. Cancellation must still use its original page and sender.
    for (const [page,binding] of pages) {
      const reason = !user ? 'v3_identity_lost' : binding.user!==user ? 'account_switched' :
        binding.room && s.connection==='connected' && s.roomId && binding.room!==s.roomId ? 'v3_room_changed' : undefined
      if (!reason || binding.locked) continue
      binding.locked=true
      for (const owner of owners.values()) {
        try { owner.cancelPage(page,reason) } catch { trialError='trial_cancel_failed' }
      }
    }
    if (!s.active && !entered) return
    if (!entered) {
      entered = true
      emit('enter_game', 'game')
    }
    const state = s.connection === 'reconnecting' && !lastRoom ? 'awaiting_seat' : s.connection
    const seated = s.active && state === 'connected' && !!s.roomId && /^[A-Za-z0-9_-]{1,128}$/.test(s.roomId)
    if (seated && s.roomId && !rooms.has(s.roomId)) {
      rooms.add(s.roomId)
      emit('room_joined', 'room', { rid: s.roomId })
    }
    if ((s.active || state === 'left') && (connection !== state || (seated && s.roomId !== lastRoom))) {
      const previous = connection ?? 'unknown'
      connection = state
      const room = seated ? (lastRoom === s.roomId ? 'restored' : lastRoom ? 'changed' : 'first') : 'none'
      if (seated) {
        if (s.roomId !== lastRoom) playedRoom = undefined
        lastRoom = s.roomId
      }
      change('game_connection_change', { state: connection, previous, room })
    }
    live = seated && s.ready && s.mode === 'live' && !s.ended
    if (live) playedRoom = s.roomId
    ended = seated && s.ready && !!s.ended && s.mode === 'blocked' && playedRoom === s.roomId
    const next = !s.active ? 'paused' : !s.ready ? 'loading' : ended ? 'ended' :
      s.mode === 'live' && !live ? 'blocked' : s.mode
    if (next !== mode) {
      mode = next
      change('game_operability_change', { mode, scope: 'session' })
    }
  }
  const events = {
    observe,
    // Preview may start a personal experiment. It cannot open a live page or send gameplay.
    // A sender retained by keepTrial may finish or revoke only its pre-seat page.
    previewTrack(eventType:string,elementId:string,raw:Raw={}):boolean {
      if (eventType!==trial) return false
      const packet=trialInput(raw,elementId)
      if (!packet || packet.unit!=='user' || (elementId===elements.assignment ? !opening :
          !pages.get(String(packet.play_inst))?.preSeat)) return false
      return events.track(eventType,elementId,packet)
    },
    // 组件卸载或控制条件切换后，即使旧回调仍存活也不可沿用上一个快照的权限。
    suspend() { live = ended = opening = false; user = undefined; detail = undefined },
    // One client per registered trial across preview, seating and UI remounts.
    keepTrial<T extends TrialOwner>(id:string,create:()=>T):T {
      if (!owners.has(id)) owners.set(id,create())
      return owners.get(id) as T
    },
    trialError() { return trialError },
    trackError() { return trackError },
    firstAction(id: string) {
      if (!live || acted || !label(id) || !allowed()) return false
      acted = true
      emit('first_core_action', id)
      reserveDetail()
      return true
    },
    milestone(id: string, occurrenceId = '') {
      if ((!live && !ended) || !allowed() || !label(id) || (occurrenceId !== '' && !label(occurrenceId))) return false
      const key = id + '/' + occurrenceId
      if (milestones.has(key)) return false
      milestones.add(key)
      emit('round_or_milestone', id)
      reserveDetail()
      return true
    },
    track(eventType: string, elementId: string, raw: Raw = {}) {
      const paired = eventType !== trial && detail !== undefined
      if (paired) detail = undefined
      trackError = eventType === trial ? undefined : 'not_live'
      if (eventType === trial) trialError = 'trial_not_live'
      const packet = eventType === trial ? trialInput(raw,elementId) : undefined
      const beforeSeat = !!packet && opening && packet.unit==='user' && (ready || elementId===elements.assignment)
      const cancel = !!packet && elementId===cancellation.element
      const cashier = eventType === cashierResult && entered
      if (!cancel && !cashier && ((!live && !beforeSeat && !(ended && resultKinds.has(eventType))) || !allowed(beforeSeat))) return false
      const page = packet ? String(packet.play_inst) : ''
      const binding = pages.get(page)
      if (packet !== undefined) {
        if (!packet) { trialError = 'trial_packet'; return false }
        trialError = trialFields(packet,elementId)
        if (trialError) return false
        const exp = String(packet[names.experiment_id])
        const scope = JSON.stringify([exp,packet.creative_rev,packet[names.allocation_epoch],packet.unit])
        if (cancel) {
          if (!binding || binding.scope!==scope || Number(packet.exp_seq)<=binding.seq || Number(packet.event_at)<binding.at) {
            trialError='trial_cancel_unbound'; return false
          }
          // Withdrawals cannot consume gameplay quota or wait for a new seat after identity loss.
          binding.locked=true
          if (!emit(eventType,elementId,packet,true)) { trialError='trial_delivery_unknown'; return false }
          pages.delete(page)
          return true
        }
        if (!user || (!lastRoom && !beforeSeat)) {
          trialError = 'trial_identity'; return false
        }
        const room = packet.unit === 'room'
        const digest = room ? roomDigest(exp,lastRoom!) : sha256(exp + '|user|' + user)
        if ((room && packet.rid !== digest) || packet.assigned_arm !== pickTrialArm(exp,digest)) {
          trialError = 'trial_bucket'; return false
        }
        if (Object.values(packet).some(v => typeof v === 'string' && (v === user || v === lastRoom || (!room && v === digest)))) {
          trialError = 'trial_private'; return false
        }
        if (elementId===elements.assignment) {
          if (binding || (beforeSeat && packet.pre_seat!==true) || (!beforeSeat && packet.pre_seat===true)) {
            trialError='trial_seat'; return false
          }
        } else if (!binding || binding.locked || binding.user!==user || binding.scope!==scope ||
            Number(packet.exp_seq)<=binding.seq || Number(packet.event_at)<binding.at) {
          trialError='trial_page'; return false
        } else if (binding.blocked !== undefined && (binding.blocked === null ||
            elementId !== elements.opportunity || binding.blocked === packet.opportunity_id)) {
          // A failed assignment leaves only revocation available. A failed opportunity may be replaced.
          trialError='trial_delivery_unknown'; return false
        }
      }
      const now = nowMs()
      const key=packet ? String(packet[names.experiment_id]) : ''
      if(key && !trialRecent.has(key))trialRecent.set(key,[])
      const window = key ? trialRecent.get(key)! : recent
      while (window.length && now - window[0] >= 60000) window.shift()
      // 紧随首操或里程碑的详情及已绑定的结果共用原有余量，分配链按实验独立计数。
      const important=packet || paired || cashier || resultKinds.has(eventType) || /^cycle_|^loop_/.test(eventType) ||
        outcome(eventType,elementId) !== undefined
      const perSecond=important?10:8, perMinute=important?120:110
      if (!Number.isFinite(now) || window.length >= perMinute || (window.length >= perSecond && now - window[window.length - perSecond] < 1000)) {
        if (packet) trialError = 'trial_rate'
        else trackError='rate'
        return false
      }
      const data = packet ?? checked(eventType, elementId, raw)
      if (!data) { trackError='invalid_or_sensitive';return false }
      trackError=undefined
      window.push(now)
      if (eventType === trial) trialError = undefined
      if (!packet) {
        emit(eventType,elementId,data)
        return true
      }
      // Reserve the sequence before calling the host. On uncertain delivery keep the original page revocable.
      const current:Binding = {
        scope:JSON.stringify([packet[names.experiment_id],packet.creative_rev,packet[names.allocation_epoch],packet.unit]),
        result:binding?.result,
        user:user!,room:packet.unit==='room' ? lastRoom : undefined,seq:Number(packet.exp_seq),at:Number(packet.event_at),locked:false,
        preSeat:binding?.preSeat ?? beforeSeat,
        blocked:elementId===elements.assignment ? null : String(packet.opportunity_id),
      }
      pages.set(page,current)
      if (!emit(eventType,elementId,packet,true)) {
        trialError='trial_delivery_unknown'
        return false
      }
      // A reentrant identity change may already have revoked this page.
      const pending=pages.get(page)
      if (pending===current && !pending.locked && !diagnostic(packet,phaseOf(elementId))) {
        delete pending.blocked
        const route=routes.get(pending.scope)
        if (elementId===elements.assignment && route && coreTag) {
          const fields:Raw={experiment_id:route.id,allocation_epoch:route.epoch,
            assigned_arm:packet.assigned_arm,play_inst:page,publication_rev:coreTag,
            creative_rev:coreEvents.has(route.event) ? coreTag : route.revision}
          if (route.unit==='room') fields.rid=packet.rid
          pending.result={event:route.event,element:route.element,missElement:route.missElement,fields}
        }
      }
      return true
    },
  }
  return events
}
