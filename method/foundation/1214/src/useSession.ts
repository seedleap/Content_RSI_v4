import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ROOM_NAME, type Input } from '../server/shared/protocol'
import { isNativeRoomHost, watchNativeAutoEntry } from './room/managedSession'
import { useGameRoom } from './room/useGameRoom'
import { toView } from './view'
import { useActivity } from './activity'
import { useGameEvents } from './events'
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

// 本地刷新时上一间临时房可能已销毁。正常打开邀请链接仍然去指定的房间。
const localReload = import.meta.env.DEV &&
  (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined)?.type === 'reload'

function useEntry(room: Room, nickname: string, active: boolean) {
  const { status, play, queueAutoPlay, quickPlay, leave, invited,
    usesRuntimeEntry, autoEntryRevision, autoEntryFailure } = room
  const phase = status.phase
  const [attempts, setAttempts] = useState(0)
  const [hasJoined, setHasJoined] = useState(false)
  const [rematching, setRematching] = useState(false)
  const [exited, setExited] = useState(false)
  const exit = useCallback(() => { setExited(true); leave() }, [leave])
  useEffect(() => {
    const hide = (event: PageTransitionEvent) => { if (!event.persisted) exit() }
    window.addEventListener('pagehide', hide)
    return () => window.removeEventListener('pagehide', hide)
  }, [exit])

  // 只在首次空闲时排队。原生 Feed 可提前预热，由 Runtime 决定何时真的匹配。
  useEffect(() => {
    if (exited || hasJoined || rematching || phase !== 'idle' || autoEntryFailure) return
    if (!isNativeRoomHost()) {
      if (active && !document.hidden) queueAutoPlay(nickname, localReload, 'browser')
      return
    }
    const queue = () => queueAutoPlay(nickname, false, 'foreground')
    const stop = usesRuntimeEntry ? undefined : watchNativeAutoEntry(allowed => { if (allowed()) queue() })
    if (usesRuntimeEntry) queue()
    // 旧版 Feed 和 World 可能只允许真实首触。失败后的操作不能触发重进。
    const start = (event: Event) => {
      if (event.isTrusted && active && !document.hidden) play(nickname)
    }
    window.addEventListener('pointerdown', start, true)
    window.addEventListener('keydown', start, true)
    return () => {
      stop?.()
      window.removeEventListener('pointerdown', start, true)
      window.removeEventListener('keydown', start, true)
    }
  }, [phase, exited, hasJoined, rematching, active, nickname, usesRuntimeEntry, autoEntryRevision, autoEntryFailure, play, queueAutoPlay])

  const [offline, setOffline] = useState(() => navigator.onLine === false)
  const [slow, setSlow] = useState(false)
  const failed = phase === 'failed' || phase === 'disconnected' || (phase === 'idle' && !!autoEntryFailure)
  const seated = !offline && phase === 'connected' && !status.reconnecting && !!room.room.me
  const invite = invited && !localReload && !hasJoined && !rematching
  const retryable = active && !exited && failed && !offline
  const inFlight = useRef(false)
  useEffect(() => {
    const update = () => setOffline(navigator.onLine === false)
    window.addEventListener('online', update)
    window.addEventListener('offline', update)
    return () => {
      window.removeEventListener('online', update)
      window.removeEventListener('offline', update)
    }
  }, [])
  useEffect(() => {
    if (seated) {
      setHasJoined(true)
      setAttempts(0)
      setRematching(false)
      setSlow(false)
    }
    if (seated || !active || exited || hasJoined) return
    const timer = window.setTimeout(() => setSlow(true), 2000)
    return () => clearTimeout(timer)
  }, [seated, active, exited, hasJoined])
  // The SDK owns the seat while reconnecting. A terminal error is the only
  // automatic transition to quick play. Never retry hidden pages or old inputs.
  const rematch = useCallback(() => {
    if (!retryable || inFlight.current || document.hidden || navigator.onLine === false) return
    inFlight.current = true
    setAttempts(n => n + 1)
    setRematching(true)
    quickPlay(nickname)
  }, [retryable, quickPlay, nickname])
  useEffect(() => {
    inFlight.current = false
    if (!retryable) return
    const timer = window.setTimeout(() => {
      if (invite) {
        if (document.hidden || navigator.onLine === false) return
        setAttempts(n => n + 1)
        play(nickname)
      } else rematch()
    }, retryDelay(attempts))
    return () => window.clearTimeout(timer)
  }, [failed, retryable, attempts, rematch, invite, play, nickname])
  let recovery: Link
  if (!exited && !seated) {
    if (offline) recovery = 'offline'
    else if (invite && failed) recovery = 'invite'
    else if (rematching && (hasJoined || invited)) recovery = 'matching'
    else if (hasJoined) recovery = 'reconnecting'
    else if (slow) recovery = 'joining'
  }
  return { exited, exit, recovery, rematch, seated }

}

export function useSession() {
  const { active, controls } = useActivity()
  const player = usePlayer(active)
  const room = usePresenceRoom()
  const entry = useEntry(room, player.nickname, active)
  const { code, latest: current, frame, send, setName } = room
  const latest = useCallback(() => {
    const snap = current()
    return snap && { ...snap, poses: frame(performance.now()) }
  }, [current, frame])
  const [presence] = useState(createPresence)
  const me = room.room.me
  const connected = !entry.exited && entry.seated
  const [play] = useState(createPlay)
  const showPlayers = active && connected
  const canAct = showPlayers && room.room.phase === 'playing'
  const practicing = active && !entry.exited && !connected
  const mode = canAct ? 'live' : practicing ? 'practice' : 'blocked'
  const events = useGameEvents(active && !entry.exited, connected ? code : undefined)

  // 空昵称由房间按座位命名。每个座位仅有一次补名机会，只提交真实资料。
  useEffect(() => {
    if (connected && player.nickname && player.nickname !== me?.name) setName(player.nickname)
  }, [connected, me?.sessionId, me?.name, player.nickname, setName])

  const [input] = useState(() => createPrejoinPractice<Input>(send, controls.onInputReset))
  useLayoutEffect(() => presence.reset(), [presence, mode, code, me?.sessionId, room.room.round])
  const publishPose = useCallback((pose: Pose) => {
    if (input.canAct() && !play.practice) presence.publish(pose, send)
  }, [input, play, presence, send])
  const previous = useRef(mode)
  useLayoutEffect(() => controls.onInputReset(input.reset), [controls, input])
  useLayoutEffect(() => {
    play.connect(connected && room.room.phase === 'playing')
    input.setMode(mode)
    // 正常入座时延续手指方向。切后台已由 useActivity 释放操作。
    if (active && mode === 'blocked' && previous.current !== 'blocked') controls.reset()
    previous.current = mode
    return () => input.setMode('blocked')
  }, [input, controls, active, mode, connected, room.room.phase, play])
  const firstAction = useCallback((id: string) => {
    if (input.canAct() && !play.pending && !play.practice) events.firstAction(id)
  }, [input, events, play])
  const milestone = useCallback((id: string) => {
    if (!play.pending && !play.practice && (input.canAct() || (connected && latest()?.room.phase === 'ended'))) events.milestone(id)
  }, [connected, latest, input, events, play])
  const playerName = useCallback((sessionId: string) =>
    latest()?.room.players.find(p => p.sessionId === sessionId)?.name ?? '', [latest])

  // Registration reads the current save even when an old practice animation is finishing.
  const submit = useCallback((command: Input, feedback?: () => void) => {
    if ((play.practice || play.pending) && input.canAct()) { feedback?.(); return }
    input.submit(command, feedback)
  }, [input, play])
  return {
    ...room, latest, presence, publishPose, showPlayers, leave: entry.exit, send: submit, register: input.submit, canAct, paused: !active,
    playState: play,
    practicing, canMove: canAct || practicing, createMotion: input.createMotion, createJoystickZone,
    bindAction: input.bindAction, advanceLocal: input.advanceLocal,
    identity: { userId: player.userId, sessionId: me?.sessionId, name: me?.name || player.nickname },
    playerName, onInputReset: controls.onInputReset, audioContext: controls.audioContext,
    firstAction, milestone,
    recovery: entry.recovery, rematch: entry.rematch,
  }
}

export type Session = ReturnType<typeof useSession>
