import { useEffect, useLayoutEffect, useState } from 'react'
import { useAppVisibility, useGameRuntime } from '@seedleap/loopit-runtime'

// Runtime 管理清单音乐。游戏用代码合成音效时，在操作回调内取这一个上下文。
function createControls() {
  const resets = new Set<() => void>()
  let audio: AudioContext | undefined
  let active = false
  let resume = false
  function reset() {
    for (const clear of resets) clear()
  }
  return {
    reset,
    onInputReset(clear: () => void) {
      resets.add(clear)
      return () => { resets.delete(clear) }
    },
    audioContext() {
      if (!active || document.hidden || typeof AudioContext === 'undefined') return
      if (!audio || audio.state === 'closed') audio = new AudioContext()
      if (audio.state !== 'running') void audio.resume().catch(() => {})
      return audio
    },
    setActive(next: boolean) {
      if (active === next) return
      active = next
      if (!active) {
        reset()
        resume = audio?.state === 'running'
        if (resume) void audio.suspend().catch(() => {})
      } else if (resume) {
        resume = false
        void audio.resume().catch(() => {}) // 系统限制自动唤醒时等下次交互。
      }
    },
    dispose() {
      resets.clear()
      if (audio && audio.state !== 'closed') void audio.close().catch(() => {})
      audio = undefined
    },
  }
}

export function useActivity() {
  const { paused } = useGameRuntime()
  const [controls] = useState(createControls)
  const [frozen, setFrozen] = useState(false)
  const { isHidden } = useAppVisibility({
    onBlur: controls.reset,
    onFreeze: () => setFrozen(true),
    onResume: () => setFrozen(false),
    onShow: () => setFrozen(false),
  })
  const active = !paused && !isHidden && !frozen
  useLayoutEffect(() => { controls.setActive(active) }, [controls, active])
  useEffect(() => {
    const suspend = () => setFrozen(true)
    window.addEventListener('pagehide', suspend)
    return () => {
      window.removeEventListener('pagehide', suspend)
      controls.dispose()
    }
  }, [controls])
  return { active, controls }
}
