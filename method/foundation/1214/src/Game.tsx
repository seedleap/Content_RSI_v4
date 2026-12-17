import { useGameReady } from '@seedleap/loopit-runtime'
import type { Session } from './useSession'
import { SharedScene } from './SharedScene'

// 在这里实现游戏。App 已维护同一间房、全屏和重连。
// game.room.players 按 sessionId 关联角色。参照 SharedScene 在游戏中调用 game.publishPose 和 game.presence.draw。
// 首帧挂载场景和操作，不等房间。game.canMove 包括进房前及掉线时的本地练习，game.canAct 只允许真实玩法。
// 可移动游戏在场景初始化时调用 game.createMotion({ spawn, advance, live })，每帧用 motion.frame(nowMs)。
// motion.bindPointer(element, read) 可绑定摇杆或拖动，键盘用 hold/release。入座时保持方向，由 live 接管位置。
// 同时操作用 game.bindAction(button, press, end)，每个按钮独立绑定并在卸载时解绑。见 INTEGRATION.md 双指验收。
// 本地步行用 game.advanceLocal(dt秒, walk)，再用同一位置绘制人物和跟随镜头。
// 摇杆与镜头共用画面时，第三个参数传 game.createJoystickZone(底盘元素)。仅在按下时分配操作，区外拖动留给镜头。
// 无移动也可直接 game.send(input, localFeedback)，练习时在本地完成整次动作，入房后由服务端裁定。
// 暂停时停止更新，自定义输入用 game.onInputReset(clear) 清理。首次有效操作和里程碑用 game.firstAction(id)、game.milestone(id)。
// 参阅 INTEGRATION.md。跨帧操作用 game.playState 锁定，提示用 notify，指引标 data-lp-guide。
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
