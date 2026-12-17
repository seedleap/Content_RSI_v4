import { useEffect, useState, useSyncExternalStore } from 'react'
import type { Session } from './useSession'

const strings = {
  joining: ['连接中 · 自由试玩','Connecting · Try it out','Conectando · Teste livre','Conectando · Prueba libre','Menghubungkan · Coba dulu'],
  loading: ['读取进度中 · 可试玩','Loading progress · Practice only','Carregando progresso · Só treino','Cargando progreso · Solo práctica','Memuat progres · Latihan'],
  retrying: ['读档重试中 · 可试玩','Retrying load · Practice only','Tentando de novo · Só treino','Reintentando · Solo práctica','Mencoba lagi · Latihan'],
  failed: ['读档失败 · 仅试玩，重进可重试','Practice only · Reopen to retry load','Só treino · Reabra para tentar de novo','Solo práctica · Vuelve a abrir para cargar','Latihan · Buka lagi untuk memuat'],
  reconnecting: ['重连中 · 练习不计分','Reconnecting · Practice only','Reconectando · Só treino','Reconectando · Solo práctica','Menyambung ulang · Latihan'],
  matching: ['自动换房中 · 练习不计分','Joining another room · Practice only','Trocando de sala · Só treino','Cambiando de sala · Solo práctica','Pindah ruang · Latihan'],
  offline: ['离线练习 · 不计成绩','Offline practice · No score','Treino offline · Sem pontos','Práctica sin conexión · Sin puntos','Latihan offline · Tanpa skor'],
  invite: ['无法加入邀请房间','Unable to join the invitation','Não foi possível entrar','No se pudo entrar','Tidak bisa bergabung'],
  other: ['匹配其他房间','Find another room','Buscar outra sala','Buscar otra sala','Cari ruang lain'],
  next: ['本次练习 · 下次计分','Practice · Next attempt counts','Treino · A próxima vale','Práctica · La próxima cuenta','Latihan · Berikutnya dihitung'],
  practice: ['练习中 · 不计成绩','Practice · No score','Treino · Sem pontos','Práctica · Sin puntos','Latihan · Tanpa skor'],
  unresolved: ['上次结果待确认 · 本次练习','Last result pending · Practice','Resultado pendente · Treino','Resultado pendiente · Práctica','Menunggu hasil · Latihan'],
  pending: ['结果待确认','Result pending','Aguardando resultado','Resultado pendiente','Menunggu hasil'],
  restored: ['已恢复连接','Reconnected','Reconectado','Conexión restablecida','Terhubung kembali'],
  entered: ['已就绪 · 正式开始','Ready · Let’s play','Tudo pronto · Vamos jogar','Todo listo · A jugar','Siap · Mulai bermain'],
  joined: ['已加入新房间','Joined a new room','Nova sala conectada','En una sala nueva','Masuk ruang baru'],
}
const noSubscription = () => () => {}
export function RoomNotice({game}: {game: Session}) {
  const {playState: play, recovery, canAct, paused, rematch, progress, preview} = game
  useSyncExternalStore(play?.subscribe ?? noSubscription, () => play?.snapshot())
  const lang = (document.documentElement.lang || navigator.language).slice(0,2).toLowerCase()
  const t = (key: keyof typeof strings) => strings[key][['zh','en','pt','es','id'].indexOf(lang)] ?? strings[key][1]
  const waiting = recovery ?? (progress !== 'ready' ? progress : undefined)
  const [success, setSuccess] = useState<'restored'|'entered'|'joined'>()
  useEffect(() => {
    if (paused) return setSuccess(undefined)
    if (waiting) return setSuccess(preview ? 'entered' : waiting === 'matching' ? 'joined' : 'restored')
    if (!canAct || !success) return
    const timer = setTimeout(() => setSuccess(undefined), 1500)
    return () => clearTimeout(timer)
  }, [waiting, canAct, paused, preview, success])
  const network = play?.pending ? (play.practice ? 'unresolved' : 'pending') : waiting ??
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
