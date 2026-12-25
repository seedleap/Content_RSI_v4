import { useGameReady } from '@seedleap/loopit-runtime'
import type { Session } from './useSession'
import { SharedScene } from './SharedScene'

// 在这里实现游戏。App 已维护同一间房、全屏和重连。
// game.room.players 按 sessionId 关联角色。参照 SharedScene 在游戏中调用 game.publishPose 和 game.presence.draw。
// game.preview 时只做本地反馈。转正式和重连都不重建 Game：进度换成本人快照，位置、镜头和按住的操作接着走，
// 见 INTEGRATION.md 的“试玩转正式”。将本局数据放在组件内，卸载时清理手势、计时器、动画与声音。
// game.canMove 包括本地试玩和断线练习，game.canAct 表示本人进度和房间都可用。
// 可移动游戏在场景初始化时调用 game.createMotion({ spawn, advance, live })，每帧用 motion.frame(nowMs)。
// motion.bindPointer(element, read) 可绑定摇杆或拖动，键盘用 hold/release。重连由 live 接管位置。
// 同时操作用 game.bindAction(button, press, end)，每个按钮独立绑定并在卸载时解绑。见 INTEGRATION.md 的“触控与移动”。
// 连续方向可用 game.presence.steering.sample，点地移动见 SharedScene。移动不等结算回执。
// 本地步行用 game.advanceLocal(dt秒, walk)，再用同一位置绘制人物和跟随镜头。
// 摇杆与镜头共用画面时，第三个参数传 game.createJoystickZone(底盘元素)。仅在按下时分配操作，区外拖动留给镜头。
// 单次操作用 game.send(input, localFeedback)。本地反馈可随时停止，不会补发。
// 首次打开常在后台预加载，此时 game.preview 与 game.paused 同为 true。先把开场完整画一帧再停，见 INTEGRATION.md。
// 暂停时停止更新，自定义输入用 game.onInputReset(clear) 清理。首次有效操作和里程碑用 game.firstAction(id)、game.milestone(id)。
// 只有正式局有 game.playState。跨帧结算用法见 INTEGRATION.md，指引标 data-lp-guide。
export function Game({ game }: { game: Session }) {
  useGameReady({ ready: false }) // 替换为场景、控制和核心玩法数据都已就绪的条件。
  return (
    <>
      <SharedScene game={game} />
      {/* 背景和画布铺满父级 main，触控和关键文案放到下方安全区。 */}
      <div data-lp-hud="top-left" />
      <div data-lp-hud />
    </>
  )
}
