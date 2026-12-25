# 作品随包实验

已提供 `src/experiment.ts` 时，使用该模块完成分组与五阶段上报。不要手写第二份发送器。每次进入作品记录一次访次起点，复用真实账号、同房状态和原生前台证据。分组前核对入组资格，交付和实际生效分别从对应回调获取。未提供实验计划时，不自行添加随机分组。

以下是发送器与底座之间的协议，供维护与旧桥适配时使用。

个人开场或引导按 `unit: 'user', sharedRoom: false` 登记。平台身份可信且 `game.trialOpening` 为真时即可分配，传 `mode: 'opening', seated: false` 和仅供本地校验的 `platformUserId`，不要等房间建立。分配包会带 `pre_seat: true`。仅在前台、资源就绪、本人遇到共同机会后继续交付与实绘。匿名、预载、练习操作不作为正式干预。入座前与推荐流曝光前是两个不同条件，曝光前分配仍须预先登记。

每个实验和版本用 `game.keepTrial(注册键, () => createTrialClient(config))` 取同一实例。用 `client.state()` 检查是否已分配、撤销或投递未决，避免预览切换到正式局时重发。预览回调不能发送普通业务事件或新开正式页。跨场景保留的发送器只能沿用或撤销已在入座前分配的个人实验页。入座后刷新本人的真实座位证据。个人实验不传房间摘要，同房可异组，同人换房保持原分配。会影响其他玩家的干预使用 room，仅在已入座的正式局按本人当前房间摘要分配。

1. 唯一发送出口是 `game.track`。用 `src/events.ts` 的 `nativeTrialData(实验短名, 共用发送器给出的字段)` 取可发送包。阶段短名见 `trialSchema.names.stages`，例如 `exp_render`。编号用 `exp_id`，旧桥同义字段同时存在时必须相等。不直接传整个旧桥对象。返回 undefined 时留作缺证，不补时间或代填处理效果。
2. 按 `src/trial-schema.ts` 中的 `native.elements` 在 Game 内逐阶段写明调用，并在 telemetry.json 登记发送的真实字段。例如实绘阶段使用 `game.track('gameplay_experiment','render',{...packet,exp_id:packet.exp_id,assigned_arm:packet.assigned_arm,stage:'render'})`，实参的 stage 必须与该阶段相同。返回 false 时检查 `game.trialError()`。仅 SDK 同步返回 `true` 表示本地受理，不代表已经入仓。`trial_delivery_unknown` 时保留原页和已用序号，不重发。分配未确认时停止本页实验，机会未确认时只能另取新机会。换号和失证仍须撤销原页。
3. 每包保留 `field_schema_version`、登记的 `creative_rev`、`exp_seq` 和实际发生的 `event_at`。只在实绘及其曝光确认中给同一帧 `render_at` 和实际观察到的 `control_unchanged`、`treatment_applied`。SDK 的 `seq`、可见性和封包时间由宿主记录。使用发送器的随机页面键和机会键，严禁编入账号、座位或真实房间号。
4. 实验包独立限流，每秒 10 条、每分钟 120 条，与普通事件各自计数。实验版本不会被普通事件的构建摘要覆盖。字段定义由统一源生成，切勿手改或旁路上报。
5. 在同一发送回调处理 `trialSchema.cancellation.event`，只对已登记的撤销原因投影，用 `game.track('gameplay_experiment','revoke',packet)` 发送并在清单登记。切号、身份失证、房间实验换房由原实例撤销原页，切号标志分别为 true、null、false。普通跳过不撤销。保留原分配和曝光分母，撤销不产生新机会。投递未知先核原回执，只有确认未送达才能用原键重试。回退、错交付和错绘仅保留为反证，不再确认同一机会的曝光。行动、结算等其他事件沿用已有入口。
