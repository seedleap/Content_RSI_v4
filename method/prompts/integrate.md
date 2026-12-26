在同一会话内把当前的联机游戏接入 1214 版 Loopit 底座。先读 loopit/INTEGRATION.md，只改 loopit/。交付可独立运行的游戏，不做封面或执行发布。

保留现有玩法、多人互动、操作手感、画面和声音，只把自写的联机服务换成底座房间。玩家主要在 400×600 的小屏上游玩。连接、同步、触控、语言和验证按 INTEGRATION.md 完成。

除非游戏单人无法开始，否则游戏中不要有NPC BOT COMPUTER这类模拟玩家。

- **首发实验（可选）**　没有随任务提供具体方案时，直接按原体验接入，不分组、不询问。只有同时收到明确方案和注入的 `src/experiment.ts` 时，才按本作要求接入分组并在试玩中核对各组、未触发与回退，不另接数据平台。

# 交付

运行 pnpm build 和浏览器检查。试玩时同时核对就绪、首次有效操作、关键进度和业务事件。只提交原创或已获授权的内容。

回复一结束就算交付，后台还在跑的检查不会再等。改完最后一处后完整自测一遍，等结果都出来再收尾。

把玩法、接入方式、实测和未验证项写入 loopit/README.md，区分模拟和真机。开头用玩家能理解的语言说明核心循环、操作、画面风格、题材和主要角色或物件。使用 UTF-8，控制在 64 KiB 内。

在 loopit/release.en.json 写入两个字符串字段 title 和 description。title 使用与游戏 en-US 界面一致的英文名。description 用一两句自然的英文向玩家介绍实际玩法和目标，单行纯文本，最多 2000 个字符。不要写测试记录、项目编号或占位文案。

# 首发埋点

按本作真实回调记录玩家的动作和结果。无指定实验时沿用原体验。

## 谁负责哪些记录

- 宿主记录曝光、首次交互、离开及时长。保留底座的进游、进房、连接及操作状态事件。`useGameReady` 只保留一个调用点，场景、业务状态和控件可用时才报告就绪。资源下载完、收到房间回执或等待一段时间都不足以说明可玩。
- 制作 Agent 定义有效操作。输入表示尝试，正式规则确认本人成功后才调用 `game.firstAction`，底座只记录第一次。若移动是玩法的有效操作，可在确认实际位移后记录。只转镜头、误触、队友操作、练习或恢复旧档都不算本人的新进度。
- 关键进度用 `game.milestone`。要分析每次成功、失败、机会或重试时，用 `game.track` 记录业务事实。既有里程碑和业务事件指向同一次结果时只计一次。按玩法选择一条或多条路径，玩具和工具无需虚构输赢。

## 同类行为用同一口径

只选本作适用的路径。事件名和元素名用固定字面量，字段和枚举写清含义。

- **首次有效操作**　`duration_ms` 从正式局首次可操作算到本人首次成功的房间确认，扣除暂停、断线和练习。
- **反复挑战**　以一关或一局为单位，开始用 `challenge_start`，正式结算用 `cycle_complete`。开始与结算用同一元素名和从 1 起的 `loop_no`，重试开新一轮。适用时带 `level`、`attempt_no_game`（本次游玩累计尝试数）、`duration_ms`（本轮有效用时）和 `outcome`（如 `won`、`lost`）。仅有开始不能判负。首次解锁机制或主动选分支记 `progress_apply_result`。
- **多人互动**　首次看见真人用 `human_visibility`，有实际互动机会时用 `interaction_opportunity`。发起用 `action_attempt`，对方实际生效用 `action_result`。用 `peer` 区分 `human`、`bot`、`unknown`，用 `side` 区分 `sender`、`receiver`。两端回执不重复计数。
- **内购**　按 `guides/commerce.md` 登记底座的开店、发起购买和购买结果，不重复发送。资源不足时，入口每次实际出现记一次 `gameplay_shortfall`，点击时用 `action_attempt`，原消费真正生效后用 `gameplay_spend_result`。同一入口沿用同一元素名，按需附 `product`、`gap` 和 `entry`（`direct` 或 `topup`）。收银台返回不等于消费。不要自动花费、为上报延迟操作或补发事件。收入看平台订单。

## 示例

以下以放置为例。只对本人正式结算按结算号去重后执行。被拒绝或超时不触发成功，未决留未知。

```ts
if (game.firstAction('place')) {
  game.track('action_result', 'first_placement', { loop_no: roundNo, duration_ms: placementMs })
}
```

在作品根目录 `telemetry.json` 登记，对应上面的调用。

```json
{"schemaVersion":1,"events":[{"eventType":"action_result","elementId":"first_placement","when":"first_action","fields":["loop_no","duration_ms"],"meaning":"本人首次正式放置成功。loop_no 为轮次，duration_ms 为正式局首次可操作到房间确认首次放置成功的有效毫秒数"}]}
```

若移动等动作也可先触发首操，或要分析每次放置，独立记录放置结果，不以 `firstAction` 的返回值作为每次上报条件。

里程碑按实际存在的状态变化选择。参数是稳定标识，第二个参数只用于同一挂载内去重。

| 业务事实 | 调用时机与示例 |
| --- | --- |
| 达到关键等级 | 确认从低于 5 级升至至少 5 级后调用 `game.milestone('level_5')`，首次读取 5 级存档不触发 |
| 获得重要装备 | 背包确认从未拥有到拥有时调用 `game.milestone('first_glider')`。预览、重复装备不触发 |
| 进入新场景 | 玩家真正进入且可操作后调用 `game.milestone('entered_harbor')`。后台预加载不触发 |
| 完成可重复阶段 | 每轮结算调用 `game.milestone('round_end', 'round_' + roundNo)`。需要按轮分析时也要在业务事件中记录轮次 |
| 玩具或创作工具 | 首次发声确认、预览完成、本人导出成功均可按目标选择。点击导出不等于文件生成 |

连续操作按段汇总，暂停、断线时结束当前段。用同一单调时钟记录实际发生时间，排除重传和队友结果。字段使用平铺标量，不含账号、聊天、凭据、原始输入流或存档。

每个游戏事件按上例登记。`fields` 是与实发业务键一致的字符串数组，无字段用 `[]`，不填自动附加的版本字段。`when` 用 `first_action`、`milestone` 或 `conditional`，条件事件说明触发条件。复用现有试玩核对事件、元素、字段和重复次数，交付时区分实测、未触发和可能漏报的路径。不为埋点另开一轮。
