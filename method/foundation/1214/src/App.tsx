import { InviteButton } from './InviteButton'
import { RoomNotice } from './RoomNotice'
import {
  AppContainer, GameView, buildAssetManifest, useAssetLoader, useGameInit, type AssetRef,
} from '@seedleap/loopit-runtime'
import declaration from '@/assets_declaration.json'
import { Game } from './Game'
import { useLoopitLayout } from './loopitLayout'
import { useSession, type Session } from './useSession'
import { useStartupTiming } from './startupTiming'
import { MAX_RENDER_SCALE } from './renderQuality'

// 每个资源使用静态 { type, id } 字面量。全工程只在这里加载一次。
const ASSET_REFS: AssetRef[] = []
// Runtime 给出的 pixelRatio 与底座渲染倍率用同一个上限。
const config = { autoStart: true, maxPixelRatio: MAX_RENDER_SCALE }
const MANIFEST = buildAssetManifest({ declaration, refs: ASSET_REFS, autoPlay: [] })

function Stage({ game }: { game: Session }) {
  return (
    <main data-game-stage data-lp-version="1214" data-lp-link={game.recovery ?? (game.canAct ? 'online' : 'starting')} data-phase={game.room.phase} data-paused={game.paused}
      data-can-move={game.canMove} data-control-mode={game.mode}
      data-state-connection={game.status.phase} data-state-players={game.room.players.length}>
      {/* 试玩、正式局和断线练习是同一个 Game，转正式不重建，由它在首个正式快照到达时原地接上。 */}
      <Game game={game} />
      <div data-lp-heads translate="no" ref={game.presence.mount}>
        {game.showPlayers && game.room.players.map(p =>
          <bdi key={p.sessionId} data-lp-head={p.sessionId} data-nickname translate="no" data-own={p.sessionId === game.room.me?.sessionId}
            hidden>{p.name || 'Player ' + (p.seat + 1)}</bdi>)}
      </div>
      <RoomNotice game={game} />
      <InviteButton game={game} />
    </main>
  )
}

export default function App() {
  useGameInit(config)
  useLoopitLayout()
  // 房间和资源同时准备。只让关键资源控制场景显示，入座仍由 RoomKit 和宿主裁定。
  const assets = useAssetLoader(MANIFEST)
  const game = useSession(assets.isReady)
  useStartupTiming(assets, game)
  return (
    <AppContainer>
      <GameView>{assets.isReady && <Stage game={game} />}</GameView>
    </AppContainer>
  )
}
