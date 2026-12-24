import { useCallback, useEffect, useLayoutEffect, useState } from 'react'
import { ROOM_NAME, type Input } from '../server/shared/protocol'
import { isNativeRoomHost, watchNativeAutoEntry } from './room/managedSession'
import { useGameRoom } from './room/useGameRoom'
import { toView } from './view'
import { useActivity } from './activity'
import { reportCustomProjectEvent } from '@seedleap/loopit-runtime'
import { createGameEvents } from './events'
import { usePlayer } from './player'
import { createPrejoinPractice } from './prejoinPractice'
import { createPlay, retryDelay, type Link } from './continuity'
import { createJoystickZone } from './joystickZone'
import { bindPresence, createPresence } from './presence'
import type { Pose, PoseInput } from '../server/shared/pose'

function usePresenceRoom() {
  // 让 RoomKit 按实时场景管理连接。入座后立即允许原座重连，位置帧和玩法视图分开读取。
  return useGameRoom<ReturnType<typeof toView>, void, ReadonlyMap<string, Pose>, Input | PoseInput>(
    ROOM_NAME, toView, { bindFrame: bindPresence },
  )
}
type Room = ReturnType<typeof usePresenceRoom>
const ignore = () => false

// 入座后房间号会写进地址栏。同一标签页刷新或重开时，它是自己的上一间房，不是朋友发来的邀请：
// 先试着回去，回不去就直接匹配，不停在“无法加入邀请房间”。
const ROOM_KEY = 'loopit.room'
const ownRoom = (() => {
  try {
    const roomId = new URLSearchParams(location.search).get('roomId')
    return !!roomId && sessionStorage.getItem(ROOM_KEY) === roomId
  } catch { return false }
})()

function useEntry(room: Room, nickname: string, active: boolean) {
  const { status, play, queueAutoPlay, quickPlay, retry: reconnect, leave, invited, code,
    usesRuntimeEntry, autoEntryRevision, autoEntryFailure } = room
  const phase = status.phase
  const [attempts, setAttempts] = useState(0)
  const [hasJoined, setHasJoined] = useState(false)
  // 不再指定房间：玩家点了“匹配其他房间”，或自己的上一间房已经回不去。
  const [elsewhere, setElsewhere] = useState(false)
  const [exited, setExited] = useState(false)
  const [offline, setOffline] = useState(() => navigator.onLine === false)
  const exit = useCallback(() => { setExited(true); leave() }, [leave])
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const update = () => setOffline(navigator.onLine === false)
    window.addEventListener('online', update, { signal })
    window.addEventListener('offline', update, { signal })
    window.addEventListener('pagehide', e => { if (!e.persisted) exit() }, { signal })
    return () => controller.abort()
  }, [exit])

  // 只在首次空闲时排队。原生 Feed 可提前预热，由 Runtime 决定何时真的匹配。
  useEffect(() => {
    if (exited || hasJoined || phase !== 'idle' || autoEntryFailure) return
    if (!isNativeRoomHost()) {
      if (active) queueAutoPlay(nickname, false, 'browser')
      return
    }
    const queue = () => queueAutoPlay(nickname, false, 'foreground')
    const stop = usesRuntimeEntry ? undefined : watchNativeAutoEntry(allowed => { if (allowed()) queue() })
    if (usesRuntimeEntry) queue()
    // 旧版 Feed 和 World 可能只允许真实首触。失败后的操作不能触发重进。
    const start = (event: Event) => {
      if (event.isTrusted && active) play(nickname)
    }
    window.addEventListener('pointerdown', start, true)
    window.addEventListener('keydown', start, true)
    return () => {
      stop?.()
      window.removeEventListener('pointerdown', start, true)
      window.removeEventListener('keydown', start, true)
    }
  }, [phase, exited, hasJoined, active, nickname, usesRuntimeEntry, autoEntryRevision, autoEntryFailure, play, queueAutoPlay])

  const failed = phase === 'failed' || phase === 'disconnected' || (phase === 'idle' && !!autoEntryFailure)
  const seated = !exited && !offline && phase === 'connected' && !status.reconnecting && !!room.room.me
  const invite = invited && !hasJoined && !elsewhere
  const friend = invite && !ownRoom
  const retryable = active && !exited && failed && !offline
  useEffect(() => {
    if (!seated) return
    setHasJoined(true)
    setAttempts(0)
    if (code) try { sessionStorage.setItem(ROOM_KEY, code) } catch { /* 宿主可能禁用存储 */ }
  }, [seated, code])

  const anyRoom = useCallback(() => {
    setAttempts(n => n + 1)
    setElsewhere(true)
    quickPlay(nickname)
  }, [quickPlay, nickname])
  // 自动重连只有一条路：原座位由 SDK 恢复，连接结束后在前台按原请求重新进入。回到原房还是进了
  // 别的房间，对玩家都只是“重连”。SDK 等待重试时只接受 retry，其他进入请求会被忽略。
  useEffect(() => {
    if (!retryable) return
    const timer = window.setTimeout(() => {
      // 入座前 SDK 不会等待重试。除了朋友的邀请要留给玩家决定，其余直接匹配任意房间。
      if (!hasJoined && !friend) return anyRoom()
      setAttempts(n => n + 1)
      reconnect()
    }, invite && !friend ? 0 : retryDelay(attempts))
    return () => window.clearTimeout(timer)
  }, [retryable, attempts, hasJoined, friend, invite, anyRoom, reconnect])
  let recovery: Link
  if (!exited && !seated) {
    if (offline) recovery = 'offline'
    else if (friend && failed) recovery = 'invite'
    else recovery = hasJoined ? 'reconnecting' : 'joining'
  }
  return { exited, exit, recovery, rematch: () => { if (friend) anyRoom() }, seated }
}

export function useSession(assetsReady: boolean) {
  const { active, controls } = useActivity()
  const player = usePlayer(active)
  const room = usePresenceRoom()
  const entry = useEntry(room, player.nickname, active)
  const { code, latest: current, frame, send, setName } = room
  // 渲染循环传入 requestAnimationFrame 的时间，对方的移动才会逐帧均匀。
  const latest = useCallback((now = performance.now()) => {
    const snap = current()
    return snap && { ...snap, poses: frame(now) }
  }, [current, frame])
  const [presence] = useState(createPresence)
  const me = room.room.me
  const connected = entry.seated
  const inRoom = connected && room.room.phase === 'playing'
  const progress = inRoom ? room.view?.progress ?? 'loading' : undefined
  const canAct = active && assetsReady && progress === 'ready'
  const canMove = active && !entry.exited && (!connected || inRoom)
  const mode = canAct ? 'live' : canMove ? 'practice' : 'blocked'

  // 只保留当前场景。首次正式开局才创建结算状态，回座沿用原来的状态。
  const scene = (play?: ReturnType<typeof createPlay>) => ({
    play, input: createPrejoinPractice<Input>(send, controls.onInputReset, play),
  })
  const [{ play, input }, setScene] = useState(() => scene())
  if (canAct && !play) setScene(scene(createPlay()))

  // 空昵称由房间按座位命名。每个座位仅有一次补名机会，只提交真实资料。
  useEffect(() => {
    if (connected && player.nickname && player.nickname !== me?.name) setName(player.nickname)
  }, [connected, me?.sessionId, me?.name, player.nickname, setName])

  useLayoutEffect(() => presence.reset(), [presence, mode, code, me?.sessionId, room.room.round])
  const publishPose = useCallback((pose: Pose) => {
    if (input.canAct()) presence.publish(pose, send)
  }, [input, presence, send])
  const [events] = useState(() => createGameEvents(event => reportCustomProjectEvent(event),
    () => performance.now(), (ended, opening) => {
      const state = current()?.room
      if (document.hidden || navigator.onLine === false) return false
      return opening ? !state?.me : !!state?.me && state.phase === (ended ? 'ended' : 'playing')
    }))
  useLayoutEffect(() => {
    if (play) controls.reset()
    return controls.onInputReset(input.reset)
  }, [controls, input, play])
  useLayoutEffect(() => {
    play?.connect(progress === 'ready')
    input.setMode(mode, inRoom)
    if (active && !canMove) controls.reset()
    return () => input.setMode('blocked')
  }, [play, input, mode, inRoom, progress, active, canMove, controls])
  const connection = entry.exited ? 'left' : entry.recovery === 'offline' ? 'offline' :
    room.status.phase !== 'connected' ? room.status.phase : room.status.reconnecting ? 'reconnecting' :
    connected && code ? 'connected' : 'awaiting_seat'
  const trialOpening = !!player.userId && active && !play && !connected && !entry.exited &&
    (connection==='idle' || connection==='connecting' || connection==='awaiting_seat')
  useLayoutEffect(() => {
    const observe = () => events.observe({
      active: active && !entry.exited && !document.hidden, ready: assetsReady,
      mode: play?.practice ? 'practice' : play?.pending ? 'pending' : mode,
      connection, roomId: connected ? code : undefined, ended: connected && room.room.phase === 'ended',
      trialUser: player.userId, opening: trialOpening,
    })
    observe()
    const unsubscribe = play?.subscribe(observe)
    return () => { unsubscribe?.(); events.suspend() }
  }, [events, play, active, entry.exited, assetsReady, mode, connection, connected, code, room.room.phase, player.userId, trialOpening])
  const playerName = useCallback((sessionId: string) =>
    latest()?.room.players.find(p => p.sessionId === sessionId)?.name ?? '', [latest])

  return {
    ...room, latest, presence, publishPose, showPlayers: active && connected, leave: entry.exit,
    preview: !play, playState: play, progress, mode, canMove, canAct, paused: !active,
    send: input.submit, register: input.register, createMotion: input.createMotion, createJoystickZone,
    bindAction: input.bindAction, advanceLocal: input.advanceLocal,
    identity: { userId: player.userId, sessionId: me?.sessionId, name: me?.name || player.nickname },
    playerName, onInputReset: controls.onInputReset, audioContext: controls.audioContext,
    firstAction: play ? events.firstAction : ignore, milestone: play ? events.milestone : ignore,
    track: play ? events.track : events.previewTrack, trialOpening, keepTrial: events.keepTrial, trialError: events.trialError,
    recovery: entry.recovery, rematch: entry.rematch,
  }
}

export type Session = ReturnType<typeof useSession>
