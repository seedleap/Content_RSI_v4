import { useEffect, useState } from 'react'
import { baseText } from './baseCopy'
import { shareGame, shareLink } from './bridge'
import { inWebPage } from './guestRoom'
import { readPlayerToken } from './room/managedSession'
import type { Session } from './useSession'

// 没登录的玩家在浏览器里打开了分享页。App 有官方胶囊，官网有账号和自己的分享。
const onSharePage = async () => inWebPage() && !await readPlayerToken()
// 外层页面没给 iframe 剪贴板权限时，Chromium 里复制必定失败。其他浏览器没有这个查询，照常尝试。
function copyBlocked() {
  type Policy = { allowsFeature?(name: string): boolean }
  const { permissionsPolicy, featurePolicy } = document as Document & { permissionsPolicy?: Policy; featurePolicy?: Policy }
  return (permissionsPolicy ?? featurePolicy)?.allowsFeature?.('clipboard-write') === false
}

// 分享页里没有官方胶囊，它留出的位置正好空着，用来放邀请按钮。带房间的链接打开后直接进同一间。
export function InviteButton({ game }: { game: Session }) {
  const [guest, setGuest] = useState(false)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    let current = true
    void onSharePage().then(value => { if (current) setGuest(value) })
    return () => { current = false }
  }, [])
  const { shareUrl, recovery, paused } = game
  if (!guest || paused || recovery || !shareUrl) return null
  const link = open && shareLink(shareUrl)
  return (
    <div data-lp-web-guest onPointerDown={event => event.stopPropagation()}>
      <button type="button" data-lp-invite onClick={() => { if (copyBlocked()) setOpen(value => !value); else void shareGame(shareUrl) }}>{baseText('share.invite')}</button>
      {link ? (
        <div data-lp-invite-panel>
          <span>{baseText('share.hold')}</span>
          <input data-lp-invite-link readOnly value={link} aria-label={baseText('share.invite')} onFocus={event => event.target.select()} />
          <button type="button" onClick={() => setOpen(false)}>{baseText('close')}</button>
        </div>
      ) : <small>{baseText('share.unsaved')}</small>}
    </div>
  )
}
