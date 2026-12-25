import { useEffect, useState } from 'react'
import { shareGame, shareLink } from './bridge'
import { isNativeRoomHost, readPlayerToken } from './room/managedSession'
import type { Session } from './useSession'

const strings = {
  invite: ['邀请好友','Invite friends','Convidar amigos','Invitar amigos','Undang teman'],
  unsaved: ['关闭页面后进度不保留','Progress is lost when you close','O progresso some ao fechar','El progreso se pierde al cerrar','Progres hilang saat ditutup'],
  hold: ['长按链接复制，好友打开就和你同房','Press and hold to copy. Friends who open it join your room','Segure para copiar. Quem abrir entra na sua sala','Mantén pulsado para copiar. Quien lo abra entra en tu sala','Tekan lama untuk menyalin. Teman yang membukanya masuk ke ruangmu'],
  close: ['关闭','Close','Fechar','Cerrar','Tutup'],
}

// 没登录的玩家在浏览器里打开了分享页。App 有官方胶囊，官网有账号和自己的分享，发布预览和直接打开的本机页面不是给玩家看的。
async function onSharePage() {
  if (window.parent === window || isNativeRoomHost()) return false
  if ([...new URLSearchParams(location.search).keys()].some(key => key.includes('loopit_preview'))) return false
  return !await readPlayerToken()
}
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
  const lang = (document.documentElement.lang || navigator.language).slice(0, 2).toLowerCase()
  const t = (key: keyof typeof strings) => strings[key][['zh','en','pt','es','id'].indexOf(lang)] ?? strings[key][1]
  const link = open && shareLink(shareUrl)
  return (
    <div data-lp-web-guest onPointerDown={event => event.stopPropagation()}>
      <button type="button" data-lp-invite onClick={() => { if (copyBlocked()) setOpen(value => !value); else void shareGame(shareUrl) }}>{t('invite')}</button>
      {link ? (
        <div data-lp-invite-panel>
          <span>{t('hold')}</span>
          <input data-lp-invite-link readOnly value={link} aria-label={t('invite')} onFocus={event => event.target.select()} />
          <button type="button" onClick={() => setOpen(false)}>{t('close')}</button>
        </div>
      ) : <small>{t('unsaved')}</small>}
    </div>
  )
}
