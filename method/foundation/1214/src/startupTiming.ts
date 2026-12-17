import { eventRaw } from './events'
import { useLayoutEffect, useState } from 'react'
import { events, getMergedConfigSnapshot, reportCustomProjectEvent, type useAssetLoader } from '@seedleap/loopit-runtime'
import type { Session } from './useSession'

type Assets = Pick<ReturnType<typeof useAssetLoader>, 'isReady' | 'criticalLoadTimeout' | 'loadCount'>
type Phase = 'region' | 'selected' | 'runner' | 'ready' | 'matchmake' | 'matched' | 'socket' | 'open' | 'joined' | 'snapshot' | 'seated'
type Attempt = Partial<Record<Phase, number>> & {
  start: number
  probe?: number
  selection?: 'direct' | 'discovery' | 'probe'
  launches?: number
}

// 一次挂载内使用同一单调时钟。只观察本次启动，不另发测速请求、不接管连接。
function createTimer() {
  const now = () => performance.now()
  const started = now()
  let assetsStart = started
  let assetsEnd: number | undefined
  let failures: number | undefined
  let assetCount = 0
  let firstVisible: number | undefined
  let current: Attempt | undefined
  let attempts = 0
  let done = false
  let selectionStart: number | undefined
  let selected: number | undefined
  let probe: number | undefined
  let lastPhase = 'idle'

  function begin(at = now()): Attempt {
    if (!current) {
      attempts++
      current = { start: at }
    }
    return current
  }

  function report(outcome: 'ok' | 'failed' | 'disconnected' | 'asset_timeout' | 'left') {
    if (done || firstVisible === undefined) return
    const a = current
    const end = now()
    // 中断时记录尚未走完的阶段及已经等待的时间，不把它算成完整耗时。
    const waiting = () => {
      if (outcome === 'ok') return ['complete', end] as const
      if (outcome === 'asset_timeout' || a?.seated !== undefined) return ['assets', assetsStart] as const
      if (a?.snapshot !== undefined) return ['seating', a.snapshot] as const
      if (a?.joined !== undefined) return ['first_state', a.joined] as const
      if (a?.open !== undefined) return ['join', a.open] as const
      if (a?.socket !== undefined) return ['ws_connect', a.socket] as const
      if (a?.matched !== undefined) return ['reservation', a.matched] as const
      if (a?.matchmake !== undefined) return ['matchmake', a.matchmake] as const
      if (a?.ready !== undefined) return ['admission', a.ready] as const
      if (a?.runner !== undefined) return ['runner', a.runner] as const
      if (selectionStart !== undefined) return ['region', selectionStart] as const
      return ['waiting', a?.start ?? started] as const
    }
    const [stage, since] = waiting()
    const raw: Record<string, string | number> = {
      outcome, attempt: attempts, stage,
      asset_count: assetCount, start_ms: Math.round(started), time_base: 'navigation',
    }
    // 缺少起点或终点就省略该段。缓存命中、本地直连和邀请可能跳过选区。
    const span = (name: string, from?: number, to?: number) => {
      if (from !== undefined && to !== undefined && to >= from) raw[name] = Math.round(to - from)
    }
    span('elapsed_ms', started, end)
    span('visible_elapsed_ms', firstVisible, end)
    if (outcome !== 'ok') span('stage_elapsed_ms', since, end)
    span('assets_ms', assetsStart, assetsEnd)
    span('to_assets_ready_ms', started, assetsEnd)
    if (failures !== undefined) raw.asset_errors = failures
    if (a) {
      if (a.selection) raw.selection = a.selection
      if (a.probe !== undefined) raw.probe_rtt_ms = a.probe
      if (a.launches !== undefined) raw.launch_attempts = a.launches
      span('region_ms', a.region, a.selected)
      span('runner_ms', a.runner, a.ready)
      span('matchmake_ms', a.matchmake, a.matched)
      span('ws_connect_ms', a.socket, a.open)
      span('join_ms', a.open, a.joined)
      span('first_state_ms', a.joined, a.snapshot)
      span('room_ms', a.start, a.seated)
      span('to_room_ready_ms', started, a.seated)
      span('to_first_state_ms', started, a.snapshot)
      if (assetsEnd !== undefined && a.seated !== undefined) {
        raw.overlap_ms = Math.round(Math.max(0, Math.min(assetsEnd, a.seated) - Math.max(assetsStart, a.start)))
        span('both_ready_ms', started, Math.max(assetsEnd, a.seated))
      }
    }
    try {
      const native = getMergedConfigSnapshot?.()?.native as { perf_timing_enabled?: boolean } | undefined
      if (native?.perf_timing_enabled === false) return
      reportCustomProjectEvent({ eventType: 'game_startup_timing', elementId: 'startup', elementType: 'game', raw: eventRaw(raw) })
    } catch { /* 埋点不可用时，启动和重试照常进行。 */ }
  }

  // 旧桥的选区通知没有 phase，等 STARTING_RUNNER 确认是前台启动再归入该次尝试。
  function onPlatform(event: Event) {
    const detail = (event as CustomEvent).detail
    if (done || !detail) return
    if (detail.phase === 'prewarm') {
      if (detail.state === 'STARTING_RUNNER') selected = selectionStart = probe = undefined
      return
    }
    const at = now()
    switch (detail.state) {
      case 'FETCHING_REGIONS':
        selectionStart = at
        selected = probe = undefined
        break
      case 'REGION_SELECTED':
        selected = at
        if (Number.isFinite(detail.latency) && detail.latency >= 0) probe = Math.round(detail.latency)
        break
      case 'STARTING_RUNNER': {
        const a = begin(selectionStart ?? selected ?? at)
        a.start = Math.min(a.start, selectionStart ?? selected ?? at)
        a.runner = at
        a.region = selectionStart
        a.selected = selected
        if (selected !== undefined) a.selection = probe !== undefined ? 'probe' : selectionStart !== undefined ? 'discovery' : 'direct'
        a.probe = probe
        a.launches = 1
        selectionStart = selected = probe = undefined
        break
      }
      case 'WAITING_READY':
      case 'READY':
        if (current?.runner === undefined) return
        if (Number.isSafeInteger(detail.attempt)) current.launches = Math.max(current.launches ?? 1, detail.attempt)
        if (detail.state === 'READY') current.ready = at
        break
    }
  }

  function onTransport(event: Event) {
    if (done || current?.seated !== undefined) return
    const phase = (event as CustomEvent).detail
    if (phase !== 'matchmake' && phase !== 'matched' && phase !== 'socket' &&
        phase !== 'open' && phase !== 'joined' && phase !== 'snapshot') return
    const a = begin()
    if (a[phase] !== undefined) return
    a[phase] = now()
  }

  const onAssets = () => { if (!done && assetsEnd === undefined) assetsStart = now() }
  const onCritical = (data?: { failureCount: number }) => {
    assetsEnd ??= now()
    failures = data?.failureCount
  }
  const onLeave = (event: PageTransitionEvent) => {
    if (!event.persisted && !done) { report('left'); done = true }
  }
  return {
    listen() {
      events?.assets?.loadingStarted?.on(onAssets)
      events?.assets?.criticalLoaded?.on(onCritical)
      window.addEventListener('loopit:colyseus-status', onPlatform)
      window.addEventListener('workshop:transport', onTransport)
      window.addEventListener('pagehide', onLeave)
      return () => {
        events?.assets?.loadingStarted?.off(onAssets)
        events?.assets?.criticalLoaded?.off(onCritical)
        window.removeEventListener('loopit:colyseus-status', onPlatform)
        window.removeEventListener('workshop:transport', onTransport)
        window.removeEventListener('pagehide', onLeave)
      }
    },
    observe(assets: Assets, game: Session) {
      if (done) return
      const visible = !document.hidden && !game.paused
      if (visible) firstVisible ??= now()
      assetCount = assets.loadCount?.critical?.total ?? 0
      if (assets.isReady) assetsEnd ??= now()
      const status = game.status
      const phase = status.phase
      if (phase === 'connecting') begin()
      if (phase === 'connected' && !status.reconnecting && game.room.me) begin().seated ??= now()
      if ((phase !== lastPhase || current) && (phase === 'failed' || phase === 'disconnected')) {
        begin(selectionStart)
        report(phase)
        current = undefined
        selectionStart = selected = probe = undefined
      }
      lastPhase = phase
      if (visible && (assets.criticalLoadTimeout || (assets.isReady && current?.seated !== undefined))) {
        report(assets.criticalLoadTimeout ? 'asset_timeout' : 'ok')
        done = true
      }
    },
  }
}

export function useStartupTiming(assets: Assets, game: Session) {
  const [timer] = useState(createTimer)
  useLayoutEffect(() => timer.listen(), [timer])
  useLayoutEffect(() => timer.observe(assets, game))
}
