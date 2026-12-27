// 本作的自测钩子。全部可选：留空时只跑与玩法无关的通用检查。
// page 是一台已进入游戏的手机，kit 的用法见 INTEGRATION.md 的“本机自测套件”。
// 通用套件覆盖不到的玩法（拖牌、长按、双指、帧率等）写成 qa/own/<名字>.mjs，由 pnpm qa <名字> 运行。
export default {
  // 房间名与 server/shared/protocol.ts 的 ROOM_NAME 不同才需要写。
  // room: 'game',

  // 正式局里完成一次核心循环，如出战、结算再回到可操作状态。full 和 offline 会调用。
  // async loop(page, kit) {},

  // 练习中（未入座或断线）做同样的操作。offline 用它确认练习不记账、不记首操。
  // async practice(page, kit) {},

  // 返回本人正式进度的可比较快照，如金币加等级的字符串。offline 核对断线前后一致。
  // async ledger(page, kit) { return '' },

  // 两台同房手机之间的一次互动：a 做了什么，b 应当看到什么。room 会调用。
  // async together({ a, b }, kit) {},

  // 首屏之外要核对各种语言的界面。layout 在 400×580 逐个打开，再缩到 320×568 各截一张图，然后关闭。
  // screens: [{ name: 'shop', open: async (page, kit) => {}, close: async (page, kit) => {} }],

  // 界面由 DOM 绘制时开启，layout 会额外检查所有按钮在屏内、可点且文字不溢出。
  // dom: true,

  // 让角色朝一个方向持续走，返回松手函数。turn 是单数时换相反方向，免得一直顶着墙。默认按住拖动能走起来时不用写。pace 会调用。
  // async move(page, kit, turn) { return async () => {} },

  // 打开商店。商店入口标了 data-lp-shop 时不用写。shop 会调用。
  // async shop(page, kit) {},

  // 卖金币、钻石这类会花掉的资源时，逐个打开有花费按钮的界面，此时余额要不够。花费按钮就在商店首页时不用写。shop 会调用。
  // short: [async (page, kit) => {}],

  // 确实不适用的通用套件写明原因后跳过，例如 { full: '单人房间' }。消耗品都是买来立即生效、没有花费按钮时写 short。
  // skip: {},
}
