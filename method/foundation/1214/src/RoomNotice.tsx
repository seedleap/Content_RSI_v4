import { useEffect, useState, useSyncExternalStore } from 'react'
import { baseText, type BaseText } from './baseCopy'
import type { Session } from './useSession'

type Notice = BaseText extends infer K ? K extends `room.${infer N}` ? N : never : never
const t = (key: Notice) => baseText(`room.${key}`)
const noSubscription = () => () => {}
export function RoomNotice({game}: {game: Session}) {
  const {playState: play, recovery, canAct, paused, rematch, progress, preview} = game
  useSyncExternalStore(play?.subscribe ?? noSubscription, () => play?.snapshot())
  const waiting = recovery ?? (progress !== 'ready' ? progress : undefined)
  const [success, setSuccess] = useState<'restored'|'entered'>()
  useEffect(() => {
    if (paused) return setSuccess(undefined)
    if (waiting) return setSuccess(preview ? 'entered' : 'restored')
    if (!canAct || !success) return
    const timer = setTimeout(() => setSuccess(undefined), 1500)
    return () => clearTimeout(timer)
  }, [waiting, canAct, paused, preview, success])
  // 读档失败由服务端在后台一直重试，期间不打扰玩家，读到后再提示正式开始。
  const quiet = waiting === 'retrying'
  const network = quiet ? undefined : play?.pending ? (play.practice ? 'unresolved' : 'pending') : waiting ??
    (play?.practice ? (canAct ? 'next' : 'practice') : canAct && success)
  const hint = !paused && !play?.pending ? play?.hint : undefined
  const visible = hint ?? (!paused && !network ? play?.message : undefined)
  useEffect(() => {
    if (!visible || !play) return
    const timer = setTimeout(() => play.dismiss(visible), visible.ms)
    return () => clearTimeout(timer)
  }, [visible, play])
  if (paused || (!network && !visible)) return null
  return (
    <div role="status" aria-live="polite" data-lp-notice={hint ? 'hint' : network ?? 'feedback'}>
      <span>{visible?.text ?? (network && t(network))}</span>
      {!hint && network === 'invite' && <button type="button" onClick={rematch}>{t('other')}</button>}
    </div>
  )
}
