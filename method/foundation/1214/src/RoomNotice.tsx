import { useEffect, useState, useSyncExternalStore } from 'react'
import type { Session } from './useSession'

const strings = {
  joining: ['连接中 · 自由试玩','Connecting · Try it out','Conectando · Teste livre','Conectando · Prueba libre','Menghubungkan · Coba dulu'],
  unreachable: ['暂时连不上房间 · 可继续试玩','Can’t reach a room · Keep trying it out','Sala indisponível · Continue testando','Sala no disponible · Sigue probando','Ruang belum tersambung · Lanjut coba'],
  loading: ['读取进度中 · 可试玩','Loading progress · Practice only','Carregando progresso · Só treino','Cargando progreso · Solo práctica','Memuat progres · Latihan'],
  failed: ['读档失败 · 仅试玩，重进可重试','Practice only · Reopen to retry load','Só treino · Reabra para tentar de novo','Solo práctica · Vuelve a abrir para cargar','Latihan · Buka lagi untuk memuat'],
  reconnecting: ['重连中 · 练习不计分','Reconnecting · Practice only','Reconectando · Só treino','Reconectando · Solo práctica','Menyambung ulang · Latihan'],
  offline: ['离线练习 · 不计成绩','Offline practice · No score','Treino offline · Sem pontos','Práctica sin conexión · Sin puntos','Latihan offline · Tanpa skor'],
  invite: ['无法加入邀请房间','Unable to join the invitation','Não foi possível entrar','No se pudo entrar','Tidak bisa bergabung'],
  other: ['匹配其他房间','Find another room','Buscar outra sala','Buscar otra sala','Cari ruang lain'],
  next: ['本次练习 · 下次计分','Practice · Next attempt counts','Treino · A próxima vale','Práctica · La próxima cuenta','Latihan · Berikutnya dihitung'],
  practice: ['练习中 · 不计成绩','Practice · No score','Treino · Sem pontos','Práctica · Sin puntos','Latihan · Tanpa skor'],
  unresolved: ['上次结果待确认 · 本次练习','Last result pending · Practice','Resultado pendente · Treino','Resultado pendiente · Práctica','Menunggu hasil · Latihan'],
  pending: ['结果待确认','Result pending','Aguardando resultado','Resultado pendiente','Menunggu hasil'],
  restored: ['已恢复连接','Reconnected','Reconectado','Conexión restablecida','Terhubung kembali'],
  entered: ['已就绪 · 正式开始','Ready · Let’s play','Tudo pronto · Vamos jogar','Todo listo · A jugar','Siap · Mulai bermain'],
}
const noSubscription = () => () => {}
export function RoomNotice({game}: {game: Session}) {
  const {playState: play, recovery, canAct, paused, rematch, progress, preview} = game
  useSyncExternalStore(play?.subscribe ?? noSubscription, () => play?.snapshot())
  const lang = (document.documentElement.lang || navigator.language).slice(0,2).toLowerCase()
  const t = (key: keyof typeof strings) => strings[key][['zh','en','pt','es','id'].indexOf(lang)] ?? strings[key][1]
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
