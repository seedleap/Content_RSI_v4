# 1214 接入说明

适用于同房展示、各自操作和各自结算的游戏。暂不处理实时对抗、交易和必须等待队友的回合。

## 底座已负责的部分

- 保留 App、useSession、RoomNotice、continuity、prejoinPractice、RoomKit、启动脚本与 server/dev.mjs。关键资源加载后即可试玩。玩家在前台、房间已开局且本人进度可用时，试玩立即转为正式局。场景不重建，位置、镜头和按住的操作接着走，见“试玩转正式”。不必等试玩演完、弹确认框或再点开始。
- 正式局中途断线可继续练习，回座不重建 Game。断线后底座自动重连，玩家只看到“重连中”：SDK 先恢复原座位，座位失效后底座在前台按原请求重新进入，回到原房还是进了新房间都不另作提示。朋友的邀请进不去时有“匹配其他房间”按钮。同一标签页刷新或重开时先回自己上一间房，回不去就直接匹配。切后台或主动离开就停止重连。连接、读档和恢复的五语提示由底座统一处理。读档或写档失败在后台一直重试，不提示玩家。
- 顶部胶囊与安全区由底座提供。背景铺满，两个 data-lp-hud 安全区同级，右上避开官方胶囊，不再整体减一行。只给短指引标 data-lp-guide，联网提示会临时隐藏它。正式局用 game.playState.notify(文案, 毫秒, 去重键) 排队显示反馈，explain(文案) 可短暂解释操作要求。可用 --lp-notice-y 和 --lp-notice-width 让出操作区。所有重要信息都有对应的本地化文字。
- 画面清晰度由 src/renderQuality.ts 统一，保留它和 main.tsx 里最先的导入。按设备原生像素比渲染，低于 2 按 2，高于 3 按 3，区间内保留原值，WebGL 一律开抗锯齿。three.js（含 R3F 和 scene3d）的像素比在引擎内固定为这个倍率，作品里的封顶、按帧率或像素预算降档都不生效，不必再写。2D 画布和其他引擎按 window.devicePixelRatio 原值设置后备尺寸，它已是这个倍率，不要再封顶。Runtime 画布辅助传 maxPixelRatio: 3。帧率不足时精简模型、阴影和后处理，不降分辨率。

## 可选的本机试玩

工坊的 `play` 只在本机房间启动已验收的成品，不提供测试身份、强制分组或模拟老档。已登记实验时沿用随包发送器，不在试玩入口重新分组。老玩家场景按“云存档”一节在服务端测试中用合成数据覆盖，不在玩法里写死试玩值，禁止放入真实用户存档。

## 创作者接入

1. 实现 server/shared/protocol.ts、server/rules.ts、src/view.ts 和 src/Game.tsx。客户端只发当次操作，服务端校验并结算。纯计算可以放在 server/shared 下供练习复用。挂好画面、触控与玩法数据后调用 useGameReady，不等匹配完成。持续渲染时读取最新 session。
2. 在 src/view.ts 的 toView(state, sessionId) 返回本人 progress 和玩法数据。无持久进度的游戏保留默认 ready。有云档时，读取中返回 loading，读档失败正在重试返回 retrying，本页已不能再存档返回 failed。只在本人旧档已应用或确认空档并完成初始化的同一快照中返回 ready。需要只读登记才触发读档时，入座后用 game.register 登记，不等 game.canAct。登记须幂等，禁止用来发送玩法动作。
3. 只写一套玩法。game.canMove 允许本地操作，game.canAct 允许正式操作，game.paused 时暂停。game.preview 期间的动作可随时中断。把本局状态放在 Game 内，卸载时清理动画、手势、计时器和音效。自定义输入用 game.onInputReset 清理。转正式时在原场景里接上，见“试玩转正式”。
4. 推荐流会先在后台预加载，此时 game.preview 与 game.paused 同为 true。场景搭好后，在这段时间把试玩开场完整画一帧，再停下等前台。这一帧要走正式的绘制流程，包含首屏可见的模型、贴图和阴影，只编译或只清屏不算。只画一次：不推进时间和随机数，不调用 useGameReady，不进房，不出声，不上报。切到前台的第一帧照常重算出生点、镜头和倒计时，再报就绪。漏掉它，着色器编译和贴图上传会全压在切过来的那一刻，玩家先看到空底色，画得久还会拖慢进房。
5. 单次操作用 game.send(input, localFeedback)。首次试玩时 game.playState 为 undefined，只做本地反馈，随时可以中断。正式开局后才跟踪跨帧动作。中途断线时，未提交的动作转为练习，恢复后从下一次新动作开始计分。试玩和练习都不能扣道具、记分、领奖、购买、升级、写档或补发。

```ts
const play = game.playState
play?.begin()                        // 动作起手
if (!play || play.practice) showLocalEffect()
else if (play.submit()) game.send(input) // 实际提交点只发一次

play?.confirm() // 收到服务端最终回执时
play?.finish()  // 动作结束或取消时
```

6. 正式动作提交后断线，底座显示“结果待确认”。只读已有服务端快照的进行中记录和最终结果。完成则保留一次，确认未收到则明确告知未计入。服务器明确拒绝且允许当场重试时用 play.reject()。等待时允许玩家结束演出并继续练习，play.finish() 会保留待确认标记。晚到结果用 play.confirm() 和 notify，不打断正在进行的练习。无需新增离线账本、缓存队列或存档字段。
7. 保留 enter_game、room_joined。仅在正式操作生效和真实里程碑时调用 game.firstAction、game.milestone。保留底座测试并在 server/ 增加 *.test.ts，用两个真实房间客户端分别操作，检查双向可见的玩法变化及练习不写进度。
8. 震动用 `@seedleap/loopit-runtime` 的 `const { vibrate } = useVibration()`，触发时调用 `vibrate('light')`，强度和类型可选 light、medium、heavy、success、warning、error。设备不支持或应用在后台时不震动，也不抛错。

## 试玩转正式

- 试玩、正式局和断线练习始终是同一个 Game。渲染器、模型和监听只建一次，不要把 game.preview、房间号或 sessionId 用作 Game 或画布的 key，也不要让搭建场景的 effect 依赖它们，否则画面会重建一次。
- game.playState 首次出现时，在同一帧换成本人快照里的分数、道具、等级和任务，清掉试玩得到的分数、掉落和临时道具。人物位置、朝向、镜头和正在按住的摇杆、按钮都不动，不重播开场。`createMotion` 的 `live` 首次会收到试玩末位置 `fromPractice`，从它接着走。
- 试玩里起手、还没做完的动作可以接着做完。转正式的那一刻补一次 `play.begin()`，之后照常 `submit()`，由服务端校验。不补则这一下只当练习，从下一次新动作开始计分。
- 位置只作展示的作品不用再做什么，首次 `game.publishPose` 就是当前位置。服务端自己推算位置或判断距离的作品，让首条正式操作带上当前位置。服务端只在这个座位首次操作前接受一次，核对数值有限、在界内且能站立，不合格就用出生点。它只改位置，不发奖励。
- 试玩出生点在几个安全位置里随机选，避免同时进来的人叠在一起。换房和断线回座仍读回服务器的位置，不用试玩位置。
- 自测：按住摇杆或拖动时让房间就绪，核对人物不跳回起点、手指不用重按、画面不闪，对方看到的位置一致，分数和道具等于存档。

## 移动与多人同步

- 人物和镜头使用同一个本地展示位置。摇杆、寻路、出手和跳跃按下就给可撤销的画面反馈，结算等正式回执。不要用「上次操作已发出」锁住渲染或后续移动。松手、取消、切后台、换座都要清掉旧手势。
- 点地移动参考 `SharedScene` 与 `server/shared/movement.ts`。每个角色单独创建 `createRoute<T>()`，接受目标后 `start(goal, nowMs)`，每帧 `advance(nowMs, walk)`，碰撞步长用秒，抵达时返回 true。延迟只限制本次推进量，不能用收包间隔取消已确认的目标。手动接管、目标失效、重置或换房时调用 `cancel()`。服务端需要持续寻路时，在自己的模拟时钟里用经过校验的目标推进，断线停止正式操作，恢复后重新核对目标。展示时钟不能积累奖励。
- 有持续方向输入时，可每帧调用 `game.presence.steering.sample(nowMs,x,z,sendDirection)`。零到移动和松开立刻发送，持续移动最多每 100 毫秒采样一次。仅在正式可操作时采样，`sendDirection` 只发送当前方向，单独校验，不能覆盖结算回执或触发奖励。配合 `game.onInputReset(game.presence.steering.reset)` 并在卸载时解绑。服务端要为失联的持续输入设置失效条件。没有连续方向输入的作品不必发送空更新。
- 位置只作展示，用 `game.publishPose` 逐帧提交最新值，底座限频并抑制静止和细小抖动。远端角色的平滑由底座统一完成，作品直接画读到的位置。
- 保留 `server/game.ts`、`PresenceState`、`withPresence` 和两端 RoomKit。座位专属字段用 `state.personal(id)`，id 取房间核实的操作者。仅本人可见的帧、存档与回执分别写入 `frame`、`save`、`receipt` 三个字符串。只在内容变化时写需要的增量或小快照，进度和回执不要混入逐帧数据。`toView(state,sessionId)` 从 `state.details?.get(sessionId)` 取本人记录。字段初值为空字符串，须检查就绪再解析，不能凭存在记录就判定读档成功。此通道用于同步，不替代服务端校验、结算和持久化。
- 旧游戏按需迁移。把个人详情从公开 Schema 移除，同时修改自己的读取和同伴展示。只在前端过滤或者把同一份大数据再抄到个人通道，仍会浪费带宽。双端测试要验证本人收到了应有的变化、旁观者只收到公开摘要，以及断线回座后仍然成立。

## 云存档

- 保留 `backend/src/handler.ts` 和 `backend/dock.indexes.json`。需要保存进度时，房间用 `server/cloudSave.ts` 的 `createDockSaveAdapter` 连接配套的读写接口，并用同一文件的 `createSaver` 管理存档，不要直接用 `server/room/persist.ts` 里的。只使用宿主核实的玩家身份。底座限制单次请求最长 8 秒。玩家还在房间时，读档和写档失败都会按 2、4、8、16、30 秒的间隔一直重试，沿用原内容和操作号，作品不要再写自己的重试。玩家离开时调用 `flush()`，按有限次数写完最后一份。
- 入座即可互见。读档没成功前只允许试玩。`onError` 收到 load 时把 progress 设为 retrying，底座不显示提示，读到后在原场景转为正式局。`isSuperseded()` 为真说明同一账号已从别处打开，本页不能再存档，返回 failed，底座会提示重进。只有明确读到空档才启用新档，不能把异常当成空档。拒绝过期写入，旧请求晚到不得覆盖新进度。读档超时不应触发换房。
- 在本地模拟登录玩家，测试首次空档、正式操作、退出重进、跨用户隔离、无响应和迟到回执。工坊验收不连接云存档，读写与重进只由这些测试覆盖，在 README 标为会话自测。游客进房与模拟读写不能替代线上登录复测。发布由工坊统一部署并核对绑定。

## 内购（按需）

只在用户要求内购时接入。没有要求就保持底座原样，不要创建 `public/commerce.json`，本节其余内容可以跳过。

付款、扣币和到账由平台负责，底座负责把到账换成权益。作品只写三样：卖什么、长什么样、买到后玩法里发生什么。

```text
商店 buy() → App 收银台扣 Loopit 币 → 平台发货到付费余额
  → 玩家本人的会话核销并存记录（backend/src/commerce.ts）→ 房间读记录（server/commerce.ts）→ 本作的 apply 生效并进存档
```

### 接入步骤

1. 运行 `node scripts/commerce.mjs init`，得到商品表 `public/commerce.json`、后端入口 `backend/src/extend.ts` 和商店起步样式 `src/Shop.tsx`。这三个文件归本作所有。
2. 改商品表。价格是 Loopit 币，80 币约 0.5 美元。商品图放在 `public/assets/` 下，写成 `public/assets/image/crown@r1.png` 这样的路径，备好后把 `enabled` 改为 true。商品名和说明用英文，五种语言的文字写在 Shop.tsx。
3. 分清两类资产。**永久**的什么都不用声明，买一次一直拥有。**用掉就没有**的，如金币包，在 `extend.ts` 的 `consume` 里列出资产编号。每件商品只发 1 份，1 份值多少写在 `apply` 里。
4. 在 `server/rules.ts` 用 `withCommerce` 包住玩法，写 `apply`。
5. 在 `src/view.ts` 从 `../server/shared/purchases` 引用 `purchasesOf`，返回 `purchases: purchasesOf(state, sessionId)`。view.ts 会被官方房间检查单独加载，不能引用 `src/` 里的其他模块，刚入座时 `state` 可能还是空的。再在 `src/Game.tsx` 调用一次 `useCommerce(game, game.view?.purchases)`，把结果交给商店。

```ts
// server/rules.ts
export const rules = withPresence(withCommerce(gameplay, {
  // 每次收到整份权益。永久商品按整份覆盖，退款后会少。
  apply(state, id, { owned, granted }) {
    const seat = seats.get(id)
    if (!seat?.loaded) return false              // 本人存档还没读到，底座稍后再来
    seat.crown = !!owned.gold_crown
    // 消耗品：把没进存档的份数换成内容，并把已领份数写进同一份存档。
    const { items, claimed } = claim(seat.save.claimed, granted)
    for (const { asset, count } of items) if (asset === 'coin_ticket') seat.save.coins += 500 * count
    if (items.length) { seat.save.claimed = claimed; seat.saver.markDirty(); seat.saver.commit() }
  },
}))
```

### 规则

- **消耗品必须有云存档。** `claimed` 和发放的内容写在同一份存档里，存成了就不会再发，没存成下次会重新算出来。没有存档的作品只卖永久商品。
- **权益只由房间生效。** 页面不加币、不解锁，也不根据 `delivered` 自己发货。商店按 `product.state` 显示：`available` 可买，`pending` 上一笔没有结论，`owned` 已付款正在生效，`active` 已生效。
- **购买只调用 `commerce.buy(id)`**，不另做确认弹窗。用 `outcomeText(结果)` 显示返回值，里面的“没有扣费”只用在确定没有提交的结果上。
- 试玩和断线练习时不能付款，购买按钮按 `commerce.canBuy` 禁用。不要用商店打断开局、强制弹出或挡住核心操作。
- 上线后不改资产编号和类别，不删已卖过的资产。改价格或发放内容时把 `product_version` 加 1，只改文字和图片不用加。
- 老 App 和外部浏览器不能付款，`buy` 返回 `unavailable`，其余玩法照常。

### 本机跑通

有 `public/commerce.json` 时，`pnpm dev` 自动启用本机模拟平台：每台浏览器一个模拟账号，付款时弹出测试收银台，可以确认、取消或拒绝，不产生真实订单。云存档也接到同一个模拟平台，数据在内存里，重启清空。地址后加 `?local_uid=1001` 可指定账号。

`pnpm -s qa shop` 核对取消不扣、付款后生效、同房他人不受影响、重进后还在。它按标记操作：商店入口标 `data-lp-shop`，购买按钮标 `data-lp-buy="商品编号"`、`data-lp-state={product.state}`，消耗品再标 `data-lp-consumable`。入口要先走别的步骤时写 `qa/game.mjs` 的 `shop`。卖消耗品时要写 `ledger`，它会核对到账且重进不重复。

`node scripts/commerce.mjs check` 核对商品表和接线，`pnpm build` 会自动运行。真实扣币、App 收银台和线上到账不在本机范围内，写进 README 的未验证项。

### 埋点

`useCommerce` 会上报下面三个事件，在 `telemetry.json` 登记：

```json
{"eventType":"gameplay_shop_open","elementId":"shop","when":"conditional","fields":[],"meaning":"打开商店"}
{"eventType":"gameplay_purchase_start","elementId":"shop","when":"conditional","fields":["product","price"],"meaning":"点击购买，价格为 Loopit 币"}
{"eventType":"gameplay_purchase_result","elementId":"shop","when":"conditional","fields":["product","price","outcome"],"meaning":"收银台返回的结果。成交和收入以平台订单为准"}
```

## 双指验收

- 摇杆用 `motion.bindPointer`，独立的即时动作按钮可用 `const off = game.bindAction(button, press, end)`。每次按下只触发一次 `press()`，可选的 `end(cancelled)` 清理长按。取消、丢失捕获或输入重置时不能结算蓄力。控件拆除或替换前调用 `off()`。不要再给同一动作绑定 click 委托。自定义输入也须按 pointerId 分开，副指没有 click 也要响应。不要全屏补发点击，购物和滚动列表保留原来的确认方式。
- 实时控件用 `touch-action: none`。按住摇杆，用第二指跳跃、交互、切换工具或触发技能，分别先松动作指、先松移动指，并测试中断、单指点按和连续操作。验证动作真的发生且只发生一次，未松开的控件不受影响。
- 工坊在隔离的本机房间注入两根手指。用真实控件标记一组可同时操作的摇杆和按钮。摇杆底盘的 `data-lp-stick` 根据游戏实际读取的方向更新为 `idle` 或 `moving`。按钮的 `data-lp-action` 从 0 开始，仅在玩法实际接受动作时累加，例如角色起跳时加一。不要统计收到的触摸事件。画布自绘可用不拦截事件的等尺寸定位元素。开场需点开始或跳过时给对应入口标 `data-lp-enter`，进入玩法后隐藏或移除。没有移动和动作组合的游戏只在一个可见元素上用 `data-lp-single` 注明具体原因。
- 本地自由移动每个渲染帧用 `game.advanceLocal(dt, walk)`，dt 为秒。慢帧自动拆分碰撞步。必须固定步模拟时保留原判定，按剩余时间比例在相邻姿态间插值。每帧用同一展示姿态更新模型、跟随镜头和昵称，不用低频房间快照覆盖本机角色。以 60、90、120 Hz 和不均匀帧间隔跑一段无遮挡直行，检查角色位置是否反复停帧、跳动，画面随动是否平稳。

## 首个核心操作回放

- 工坊签收前用 400×580 竖屏和新玩家身份进入隔离的本机房间，等到正式局后按 `data-lp-core` 标记真实触控，直到底座记录本作的 `game.firstAction`。开局需点开始或跳过时仍用 `data-lp-enter`。
- 在玩家此刻要触碰的真实目标上标 `data-lp-core`，随引导推进移到下一个目标，4 步内到达首个正式核心操作。值为 `tap`（默认，点按）、`hold`（按住 0.8 秒）或 `drag-up`、`drag-down`、`drag-left`、`drag-right`（从中心沿该方向拖动约一个标记边长，停 0.5 秒后松开）。同时可见多个标记时取文档中的第一个。画布自绘用不拦截事件的等尺寸定位元素。
- 只在服务端确认正式操作后调用 firstAction。没有触控就记录、一次挂载记录多次或 8 步内没有记录都算未证实。首次验收未证实交给原会话返修，返修后仍未证实则签收但不自动公开，等人工确认。
- 不要为回放另开捷径或跳过引导。回放只证明新玩家能完成一次被认可的核心操作，不代替完整试玩。

## 同房角色和昵称

- 首屏进房后就能看到自己和同房玩家。保留 PresenceState、withPresence、App 的昵称层和 useSession。SharedScene.tsx 是可运行的二维示例，有人物或载具时把同步接到原作模型，移除示例。纯棋盘、点按等无角色玩法可用带昵称的座位形象展示实时状态。
- 每帧读取最新的 `game.showPlayers` 和 `const snap = game.latest(now)`。已入座且在前台就展示同房玩家，别等存档、计分资格或对方操作。等待入座和掉线练习时隐藏远端角色，保留本地练习。用 `game.canAct` 控制正式操作。
- 按 `snap.room.players` 的 sessionId 增删角色，用 `snap.room.me.sessionId` 识别自己。首个位置到达前按 seat 错开出生点。保留 useSession 的 bindPresence，让 RoomKit 从入座起就能恢复原座位。重连读回最新位置，离座或换房时清掉旧模型和插值，不能按昵称或座位号复用角色。
- 用 `game.publishPose({x,y,z,yaw})` 逐帧交给底座当前正式角色的世界坐标和朝向，底座限频发送。对端每帧用 `game.latest(now)` 取快照，`now` 传 `requestAnimationFrame` 的时间，再把 `snap.poses.get(sessionId)` 直接赋给模型。底座已按对方的节奏平滑好位置和朝向，不要再加缓动或插值，否则会更滞后。只作展示，不能参与判定或结算。不得上传练习轨迹。若玩法已有权威位置同步，直接用权威位置。避免加入时双方出生点重叠。
- 镜头更新后调用 `game.presence.draw(snap.room, heads)`。heads 是本帧可见角色的 `{sessionId,x,y}` 数组，含自己。坐标为头顶在整个舞台的比例，左上为 (0,0)，右下为 (1,1)。三维投影后用 (ndc.x+1)/2 和 (1-ndc.y)/2，排除镜头背面与裁剪范围外的点。隐藏场景传空数组。昵称层自动跟随房间补名，不拦触控，--lp-head-z 可调层级。
- 昵称以服务器的玩家名单为准。资料未到时先显示房间分配的名字，资料到达后自动更新两端。不要把昵称送进翻译、替换为“我”或写成 HTML。
- 用两个独立浏览器确认房间号相同。先让一人移动，再让另一人加入，核对双方模型和昵称跟随。入座后 5 秒内短断网，恢复后核对双方 sessionId 不变、无重复角色、仍能互见移动。退出后对方屏幕上的角色和昵称一起消失。仅有房间人数、榜单、作品或固定替身不通过。

## 实局埋点

- 底座在首次前台发一次 `enter_game`，真实入座后每个房间发一次 `room_joined`，同房重连不补发。连接变化见 `game_connection_change`，`room` 区分 first、restored、changed、none。会话操作条件变化见 `game_operability_change`，含 loading、practice、live、pending、blocked、paused、ended。两者的 `at_ms` 均取自当前页面导航起点的单调时钟。操作条件反映会话、资源和本人进度状态，实际可玩仍由场景调用 useGameReady。曝光、离场、时长与回访沿用宿主口径。
- 首次有效操作调用 `game.firstAction('drop')`，整次挂载只记一次。经规则确认后调用 `game.milestone('tower')`，同标识只记一次。同类事件确实发生多轮时可传稳定的本局轮次键，如 `game.milestone('tower', 'round_2')`。轮次键只用于本地去重。不要在渲染、练习或发出 send 时猜测成功。
- 保留 `src/events.ts`、`src/useSession.ts` 和 `src/startupTiming.ts`。在项目根目录的 `telemetry.json` 登记本作事件。游戏专属事件按玩法需要登记，不限制条数。每项都要与源码调用对应，至少一项对应首操 `first_action` 或里程碑 `milestone`。可选分支用 `conditional` 并写明触发条件。事件名和元素名使用固定字面量。元素名以英文字母或数字开头，后续仅用英文字母、数字、下划线和连字符。字段名与实际发送的业务内容一致。按本作玩法改写下面的示例。

```json
{"schemaVersion":1,"events":[{"eventType":"action_result","elementId":"drop","when":"first_action","fields":["height"],"meaning":"首次落到下一层时的高度"}]}
```

```ts
// 首次落地经服务端确认后只执行一次。拒绝、练习和结果待确认时不执行。
game.firstAction('drop')
game.track('action_result', 'drop', { height })
```

- 允许 action_attempt、action_result、tutorial_state、goal_state、progress_opportunity、continuation_state、interaction_opportunity、challenge_start、cycle_complete、feedback_state、progress_apply_result、progress_restore_result、human_visibility。本作专用名用 `gameplay_` 加小写字母开头的小写英文、数字、下划线，总长不超过 48。仅在同一真实对局进入已连接的结束态后，还可报里程碑和三种结果事件 action_result、cycle_complete、progress_apply_result。
- 按分析需求登记普通事件的 `raw` 字段。发布构建自动附加 `creative_rev`，不得在玩法或清单中占用。
- 业务键以英文字母开头，仅用英文字母、数字、下划线。值限有限数、布尔、null 或枚举。枚举以英文字母或数字开头，后续可用英文字母、数字、下划线、点、冒号和连字符。禁止用户标识、凭据、聊天、原始操作流和存档。
- 自定义事件共用滚动窗口。普通事件在每秒 8 条或每分钟 110 条时让出余量。关键结果、循环、已绑定的实验结果，以及成功调用 `firstAction` 或 `milestone` 后紧接的第一条同步业务事件，可使用余量。合计上限仍为每秒 10 条、每分钟 120 条。
- 需要记录首操或里程碑详情时，在同一次回调里直接调用 `track` 即可。跨异步等待、刷新会话状态或暂停后不继承余量。`track` 返回 true 只表示本地受理。未受理时可立即查 `trackError()`。底座不缓存或重放旧事件。

## 作品随包实验

已提供 `src/experiment.ts` 时，使用该模块完成分组与五阶段上报。不要手写第二份发送器。每次进入作品记录一次访次起点，复用真实账号、同房状态和原生前台证据。分组前核对入组资格，交付和实际生效分别从对应回调获取。未提供实验计划时，不自行添加随机分组。

以下是发送器与底座之间的协议，供维护与旧桥适配时使用。

个人开场或引导按 `unit: 'user', sharedRoom: false` 登记。平台身份可信且 `game.trialOpening` 为真时即可分配，传 `mode: 'opening', seated: false` 和仅供本地校验的 `platformUserId`，不要等房间建立。分配包会带 `pre_seat: true`。仅在前台、资源就绪、本人遇到共同机会后继续交付与实绘。匿名、预载、练习操作不作为正式干预。入座前与推荐流曝光前是两个不同条件，曝光前分配仍须预先登记。

每个实验和版本用 `game.keepTrial(注册键, () => createTrialClient(config))` 取同一实例。用 `client.state()` 检查是否已分配、撤销或投递未决，避免预览切换到正式局时重发。预览回调不能发送普通业务事件或新开正式页。跨场景保留的发送器只能沿用或撤销已在入座前分配的个人实验页。入座后刷新本人的真实座位证据。个人实验不传房间摘要，同房可异组，同人换房保持原分配。会影响其他玩家的干预使用 room，仅在已入座的正式局按本人当前房间摘要分配。

1. 唯一发送出口是 `game.track`。用 `src/events.ts` 的 `nativeTrialData(实验短名, 共用发送器给出的字段)` 取可发送包。阶段短名见 `trialSchema.names.stages`，例如 `exp_render`。编号用 `exp_id`，旧桥同义字段同时存在时必须相等。不直接传整个旧桥对象。返回 undefined 时留作缺证，不补时间或代填处理效果。
2. 按 `src/trial-schema.ts` 中的 `native.elements` 在 Game 内逐阶段写明调用，并在 telemetry.json 登记发送的真实字段。例如实绘阶段使用 `game.track('gameplay_experiment','render',{...packet,exp_id:packet.exp_id,assigned_arm:packet.assigned_arm,stage:'render'})`，实参的 stage 必须与该阶段相同。返回 false 时检查 `game.trialError()`。仅 SDK 同步返回 `true` 表示本地受理，不代表已经入仓。`trial_delivery_unknown` 时保留原页和已用序号，不重发。分配未确认时停止本页实验，机会未确认时只能另取新机会。换号和失证仍须撤销原页。
3. 每包保留 `field_schema_version`、登记的 `creative_rev`、`exp_seq` 和实际发生的 `event_at`。只在实绘及其曝光确认中给同一帧 `render_at` 和实际观察到的 `control_unchanged`、`treatment_applied`。SDK 的 `seq`、可见性和封包时间由宿主记录。使用发送器的随机页面键和机会键，严禁编入账号、座位或真实房间号。
4. 实验包独立限流，每秒 10 条、每分钟 120 条，与普通事件各自计数。实验版本不会被普通事件的构建摘要覆盖。字段定义由统一源生成，切勿手改或旁路上报。
5. 在同一发送回调处理 `trialSchema.cancellation.event`，只对已登记的撤销原因投影，用 `game.track('gameplay_experiment','revoke',packet)` 发送并在清单登记。切号、身份失证、房间实验换房由原实例撤销原页，切号标志分别为 true、null、false。普通跳过不撤销。保留原分配和曝光分母，撤销不产生新机会。投递未知先核原回执，只有确认未送达才能用原键重试。回退、错交付和错绘仅保留为反证，不再确认同一机会的曝光。行动、结算等其他事件沿用已有入口。

## 同房人数

- 每房人数由作品自定，对应 server/rules.ts 的 `maxPlayers`。单人自动开局。
- 满员后由服务端锁房，再来的人通过正常匹配进入另一房间。打开带房号的链接而该房已满时进不去，由底座提供“匹配其他房间”。断线玩家的座位默认保留 20 秒，期间仍计入人数，及时重连沿用原身份，过期后让出。
- 人数提醒只由宿主胶囊展示。

## 本机自测套件

- `pnpm -s qa` 跑完底座的通用自测，`pnpm -s qa room layout` 只跑指定套件，`pnpm -s qa --list` 列出套件。每个套件用独立的本机房间和浏览器，终端只回一行结论。明细、截图和拼图在 `.screenshots/qa/`，这个目录不进封存。未通过时先看那一行，需要时再看 `<套件>.log` 和失败截图。
- 通用套件只依赖底座的标记和事件，不含玩法假设，接入后不写任何代码就能跑。`core` 按 `data-lp-enter` 和 `data-lp-core` 真实触控，核对就绪、底座事件和首个核心操作只记一次，规则与工坊签收前的回放相同。`room` 让两台独立手机同房，核对互见昵称、刚进房断线回原座和离开后消失。`full` 按本作自定的人数核对满房、超员分房和满房断线回座。`offline` 核对连不上和掉线时可练习、练习不记首操、恢复后回原房。`layout` 走五种语言、三档尺寸、卡片和全屏，全屏时模拟带刘海手机的安全区，每档尺寸出一张拼图，有问题的格子标红。
- 开启内购的作品多一个 `shop` 套件，见“内购（按需）”。没开启时不会列出。
- 本作专属的部分写在 `qa/game.mjs`，都是可选钩子。`loop` 在正式局完成一次核心循环，`practice` 在练习中做同样的操作，`ledger` 返回本人正式进度的可比较快照，`together` 核对两台同房手机之间的一次互动，`screens` 列出首屏之外要核对五种语言的界面，`dom` 在界面由 DOM 绘制时开启按钮在屏内、可点、不溢出的检查，`shop` 打开商店，只在入口不是一次点按时需要，`skip` 写明原因后跳过确实不适用的套件。没有提供的钩子会在结论里写明哪一步没有核对。
- 通用套件覆盖不到的玩法写成 `qa/own/<名字>.mjs`，默认导出 `async kit => {}`，用 `pnpm -s qa <名字>` 运行，和通用套件共用房间、日志和结论格式。拖牌、长按、双指组合、帧率、镜头和声音这类检查都放这里，写法和数量由本作决定。没有摇杆或角色的玩法不需要为套件补这些控件。
- `kit` 的常用能力：`phone({ locale, width, height })` 开一台竖屏手机，默认 400×580，与工坊验收的视口相同，宿主语言与浏览器语言一致。`enter(page)` 进到正式局就绪。`stage(page)` 读底座标记给出的模式、房间、人数、昵称、语言和当前的核心操作标记。`events(page, 类型)` 读经底座上报的事件及字段。`tap` 和 `gesture` 是真实的单指点按、按住和拖动，`fingers` 是多指。`link('drop' | 'online')` 切换本机房间的网络，`reconnect(page)` 只断开一台手机并等它回座，`client()` 加一个不开页面的房间客户端。`fullscreen(page, 开关)` 走宿主的全屏切换，`shot` 和 `sheet` 截图和拼图。测试页面不接开发服的热更新，改完代码可以直接跑。
- 套件默认用本机的 Google Chrome，`LP_QA_BROWSER` 可换成其他通道，`LP_QA_TIMEOUT` 调整单个套件的秒数上限，默认 300。改完个别语言后复查，用 `LP_QA_LANGUAGES=en-US,pt-BR` 只跑其中几种，交付前仍要跑全五种。
- 套件是自测工具，结果属于自报，连同未核对的步骤写进 README 的实测范围。工坊签收仍以自己的验收为准，套件通过不代表完整试玩。

## 验收

- 五种语言（zh-CN、en-US、pt-BR、es-ES、id-ID）覆盖所有屏上文字、画布、操作、帮助、结果与报错。优先使用宿主 language，其次浏览器，未知回退 en-US，设置 document.documentElement.lang。全程可触屏操作，不出现 WASD 等键鼠提示。
- 在 400×580、390×844、430×932 逐项检查卡片和全屏。对照当前联机版截图，核对主体构图、官方胶囊、顶部留空、提示与按钮遮挡、长译文和触屏操作。`pnpm -s qa layout` 的拼图覆盖这些组合的首屏，画布内的文字和构图仍要逐格看图。
- 运行 pnpm install --frozen-lockfile、pnpm build、pnpm dev。工坊会另开本地开发服，核对两台手机同房并回放首个核心操作。首次连不上时进入练习、短断网后恢复原房、长断网后自动重连进新房间由底座回归测试覆盖，本作的断线表现用 `pnpm -s qa offline` 自测。试玩动作中途读档成功、旧回调不生效、正式首操只记一次和掉线回座保留正式场景由制作会话自测，写入 README。
- pnpm dev 每次启动都换网页端口和房间端口，以终端打印的地址为准。服务端规则不会热更新，改完要重启，再用新打印的地址重新打开页面。页面一直停在“重连中”，通常是开发服已经停止或页面还是旧地址，不是玩法问题。
- 签收前工坊会在验收副本上运行部署使用的官方 check-room.mjs，检查数据库读写和双人房间，未通过不签收。每个 createSaver 都要在对应玩家离开、房间销毁或回合结束时执行 flush()。遇到 saver_missing_flush，按提示定位创建点，核对退出路径确实写完该对象的存档，复测离开、回座和换房后的进度。
- 以下底座文件须与原版逐字节一致，验收逐个比对：src 下的 events.ts、useSession.ts、startupTiming.ts、trial-schema.ts、room-digest.ts、continuity.ts、prejoinPractice.ts、RoomNotice.tsx、presence.ts 和 room/ 全部文件，server 下的 game.ts、presence.ts、cloudSave.ts、cloudSave.test.ts、dev.mjs、room/ 全部文件和 shared/pose.ts，以及 backend/src/handler.ts、backend/dock.indexes.json、scripts/check-workshop.mjs。内购部分同样保持原版：src/commerce.ts、src/dock/ 的 index.ts 和 bootstrap.ts、server/commerce.ts、server/shared/purchases.ts、server/localDock.mjs、backend/src/commerce.ts、scripts/commerce.mjs。本作自己的后端接口写在 backend/src/extend.ts，不能删除。首次验收发现改动时，工坊放回原版，由原会话把本作改动移到玩法文件。
