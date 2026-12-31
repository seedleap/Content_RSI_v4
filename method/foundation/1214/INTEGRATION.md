# 1214 接入说明

适用于同房展示、各自操作和各自结算的游戏。暂不处理实时对抗、交易和必须等待队友的回合。

有两份说明按需再读，没有对应要求就跳过：用户要求内购时读 [guides/commerce.md](guides/commerce.md)，本作已提供首发实验时读 [guides/experiment.md](guides/experiment.md)。

## 底座已负责的部分

宿主能力走现有接口。首帧用 `useGameReady`，前后台看 `game.paused`，全屏按 `useLoopitLayout` 收到的视口绘制，震动用 `useVibration`，埋点用 `game.track`。缺少可选能力时保持能玩。支付和登录由平台处理，内购走 [commerce.buy](guides/commerce.md)，别自己发桥消息。

- **进房和重连**　关键资源加载后即可试玩，房间开局且本人进度可用时立即转为正式局，场景不重建。断线后可继续练习，底座自动恢复原座位，座位失效就重新匹配，玩家只看到“重连中”。朋友的邀请进不去时有“匹配其他房间”按钮。
- **语言**　`src/locale.ts` 判断玩家语言并在首帧前写好 `html.lang`，15 种语言的写法见[文案与语言](#文案与语言)。
- **提示**　连接、读档和恢复的提示由底座统一处理，15 种语言都有。正式局用 `game.playState.notify(文案, 毫秒, 去重键)` 排队显示反馈，用 `explain(文案)` 短暂解释操作要求。`--lp-notice-y` 和 `--lp-notice-width` 可让出操作区。
- **顶部胶囊与安全区**　背景铺满，两个 `data-lp-hud` 安全区同级，右上避开官方胶囊，不再整体减一行。胶囊固定占右上角 200×68 px，有刘海时从刘海下方算起，不随屏宽缩放。首页可能让游戏顶到屏幕最上沿，这时不发全屏事件，所以刘海和底栏一律用底座的 `--safe-top` 等四个变量避让，不要只在全屏时处理，也不要自己写 `env()` 或把它们改成 0。左上区高 60 px，宽为屏宽减 216 px，360 宽时只有 144 px，超出部分会被裁掉。弹窗不在安全区内时要自己让开胶囊，标题、内容和关闭按钮都放在它下方。只给短指引标 `data-lp-guide`，联网提示会临时隐藏它。
- **小屏布局**　底座只留出安全区，中间怎么缩由作品负责。最小按 320×568 适配，那时左上区只剩 104 px 宽。先放顶部信息和底部按钮，剩下的宽高全给中间的玩法区，屏幕变矮变窄时缩小中间，不能把按钮挤出屏幕或切掉一块。界面用 DOM 时，在下方的 `data-lp-hud` 里用纵向 flex，中间加 `flex-1 min-h-0`，底部按钮加 `shrink-0`。用画布时按这块区域的实际宽高算格子大小和镜头，屏幕变化后重算，不按某一款手机写死。弹窗也一样，内容可以滚动，确认和关闭按钮一直露在外面。
- **昵称**　同房玩家由底座以空名字进房，RoomKit 读取 Loopit 昵称并同步到两端，作品不调用 `setName`。跨房全球榜需要展示昵称和头像时，按下方「全球排行榜（按需）」批量读取。
- **浏览器分享页**　外部玩家不用登录，点开作品链接就随机匹配进房，`src/guestRoom.ts` 负责让他们以游客身份入座。一直连不上时底座会如实提示，玩家可以继续试玩，后台照常重试。那里没有官方胶囊，底座在它留出的位置放“邀请好友”按钮，给出带当前房间的链接，好友打开直接同房，并提示关闭页面后进度不保留。App 里不显示。胶囊的位置在哪里都不要占用。
- **清晰度**　`src/renderQuality.ts` 统一渲染倍率和抗锯齿，所有设备固定按 2 倍渲染，保留它和 main.tsx 里最先的导入。three.js 不必再设像素比，2D 画布和其他引擎按 `window.devicePixelRatio` 原值设后备尺寸，不要再封顶。Runtime 画布辅助传 `maxPixelRatio: 2`。帧率不足时精简模型、阴影和后处理，不降分辨率。

## 创作者接入

1. 实现 server/shared/protocol.ts、server/rules.ts、src/view.ts 和 src/Game.tsx。客户端只发当次操作，服务端校验并结算。纯计算可放在 server/shared 供练习复用。挂好画面、触控与玩法数据后调用 useGameReady，不等匹配完成。
2. 在 src/view.ts 的 `toView(state, sessionId)` 返回本人 progress 和玩法数据，`state` 刚入座时可能还是空的。没有存档的游戏保留默认 ready。有存档时，读取中返回 loading，读档失败正在重试返回 retrying，本页已不能再存档返回 failed。只在旧档已应用或确认空档的同一快照中返回 ready。需要先登记才读档时，入座后用 `game.register`，登记须幂等，不能用来发玩法动作。
3. 只写一套玩法。`game.canMove` 允许本地操作，`game.canAct` 允许正式操作，`game.paused` 时暂停。本局状态放在 Game 内，卸载时清理动画、手势、计时器和音效。自定义输入用 `game.onInputReset` 清理。
4. 推荐流先在后台预加载，此时 `game.preview` 与 `game.paused` 同为 true。场景搭好后把试玩开场完整画一帧再停，走正式绘制流程，包含首屏可见的模型、贴图和阴影。只画一次：不推进时间和随机数，不调用 useGameReady，不出声，不上报。漏掉它，着色器编译和贴图上传会压在切到前台的那一刻。切到前台的第一帧照常重算出生点、镜头和倒计时，再报就绪。
5. 单次操作用 `game.send(input, localFeedback)`。首次试玩时 `game.playState` 为 undefined，只做本地反馈。正式开局后跟踪跨帧动作：

```ts
const play = game.playState
play?.begin()                        // 动作起手
if (!play || play.practice) showLocalEffect()
else if (play.submit()) game.send(input) // 实际提交点只发一次

play?.confirm() // 收到服务端最终回执时
play?.finish()  // 动作结束或取消时
```

6. 试玩和练习不扣道具、记分、领奖、购买、升级或写档，恢复后也不补发。提交后断线时底座显示“结果待确认”，只读服务端快照里的最终结果：完成就保留一次，确认未收到就告知未计入。服务器明确拒绝且可当场重试时用 `play.reject()`。晚到的结果用 `play.confirm()` 和 notify，不打断正在进行的练习。
7. 震动用 `@seedleap/loopit-runtime` 的 `const { vibrate } = useVibration()`，调用 `vibrate('light')`，可选 light、medium、heavy、success、warning、error。玩法用得上分享、复制、存图、选图、拍照、录音、倾斜或跳转时，按 [guides/bridge.md](guides/bridge.md) 接入，用不上就不接。
8. 沿用原作的 CSS，注意底座 Tailwind 的样式重置，以及原有类名与它的工具类冲突。

## 音效与音乐（按需）

在底座目录运行 `pnpm -s audio "描述想要的声音"`，通过本机 Codex CLI 的 Sound 插件生成原创音效和背景音乐。一次可以描述一个或多个声音。要并行生成多组声音或指定编码与时长参数时，用 `pnpm -s audio --file <清单.json>`（也可用 `--file -` 从标准输入读入 JSON），最多 4 组并行：

- 顶层支持共用默认值：`style`（风格说明）、`dir`（`public/assets/audio/` 下 1~3 层相对目录，顶层指定时未单设 `dir` 的批次直接平铺写入该目录，不再按 `name` 多套子目录；不填时新建 `set-*/`；同名文件绝不覆盖）、`channels`（`mono` 或 `stereo`，不填保留原声道）、`bitrate`（`48k`~`192k`，默认 `128k`）、`trimLead`（`true` 时切掉开头 ≤ -50dB 静音，默认关闭）、`loudness`（目标平均响度 `-30`~`-6` dB，峰值自动限制 ≤ -1.5dB，默认关闭）、`duration`（目标时长说明或秒数）与 `maxDuration`（硬性时长上限秒数，超过即裁剪）。
- `batches` 每组可覆盖以上参数，至少填 `prompt` 或结构化 `clips`（每条含 `file`、`desc`，可选 `duration`、`maxDuration`、`loop`）；填了 `clips` 时会在输出末尾提示缺失的预期文件名。部分组失败时保留已成功组并报错退出。
- 命令用本机 `ffmpeg`（需支持 `libmp3lame`）从 WAV 一次直出 48 kHz MP3，每组完成后实时输出路径与体检摘要（时长、声道、体积、平均/峰值响度和开头静音，以制表符分隔），清单模式末尾另附总文件数与总体积。每组成功移入 `public/assets/audio/` 后自动清理本次 `.tmp/audio-*` 临时目录，转码失败时保留 WAV 方便排查。游戏里引用时去掉 `public/` 前缀。
- **不可用时降级**：`pnpm -s audio` 是按需增强工具，不阻塞构建、验收和交付。遇到 Codex 额度用完/限流、登录失效、Sound 插件不可用、断网/上游服务异常或缺少 `codex`/`ffmpeg` 时，工具会明确报出不可用原因，清单模式会保留已成功组并立即跳过其余未开始的批次。此时**不要反复重试**，直接降级：已生成的部分 MP3 可照常使用，其余声音保留原型已有音频，或改用 Web Audio（在操作回调里取 `game.audioContext()`，底座已自动处理前后台暂停与恢复）合成清晰的交互音效，并将降级原因写入 `README.md` 后照常交付。单条被内容策略拦截时也不要原样重试，改写描述或直接降级。

## 试玩转正式

- 试玩、正式局和断线练习始终是同一个 Game。不要把 game.preview、房间号或 sessionId 用作 Game 或画布的 key，也不要让搭建场景的 effect 依赖它们，否则画面会重建。
- game.playState 首次出现时，在同一帧换成本人快照里的分数、道具、等级和任务，清掉试玩得到的内容。人物位置、朝向、镜头和正在按住的摇杆、按钮都不动。`createMotion` 的 `live` 首次会收到试玩末位置 `fromPractice`，从它接着走。
- 试玩里起手、还没做完的动作，转正式的那一刻补一次 `play.begin()`，之后照常 `submit()`。不补就只当练习。
- 服务端自己推算位置或判断距离的作品，让首条正式操作带上当前位置。服务端只在这个座位首次操作前接受一次，核对数值有限、在界内且能站立，不合格就用出生点。位置只作展示的作品不用处理。
- 试玩出生点在几个安全位置里随机选。换房和断线回座读回服务器的位置，不用试玩位置。

## 文案与语言

支持 15 种语言：en-US、zh-CN、pt-BR、pt-PT、es-ES、id-ID、th-TH、vi-VN、ru-RU、hi-IN、de-DE、fr-FR、ja-JP、ko-KR、tr-TR，其他语言显示英文。作品只写英文，其余 14 种自动翻译。

1. 屏上文字全部写进 `src/copy/en.json`，包括画布里的字、操作、帮助、结果、报错和 `aria-label`。键按位置取名，如 `btn.feed`、`hud.eggs`、`msg.hatched`。会变的部分写成 `{n}`，不要在代码里拼句子。
2. 用 `import { t } from './copy'` 取文字：`t('hud.eggs', { n: 3 })`，画布和 DOM 都能用。语言在打开时定下，本次不变。需要按语言格式化数字或日期时用 `src/locale.ts` 的 `language`。
3. 运行 `pnpm -s translate`，缺的和英文改过的译文会补进 `src/copy/generated.json`，通常一两分钟。这个文件不要手改。`pnpm -s translate --check` 只检查不联网，列出缺的译文、对不上的占位符和明显过长的译文。
4. 某种语言要用指定说法时写进 `src/copy/fixed.json`，如 `{"zh-CN": {"btn.feed": "投喂"}}`，它优先于自动译文。译文太长时先改布局或把英文写短，再考虑在这里指定。
5. 翻译不了（没有登录、没有额度或断网）时照常交付，缺的语言显示英文，工坊签收前会再补一次。

- **不要自己判断语言。** 不读 `window.__Game_Context__.language`，也不在 `index.html` 里写它。那是构建时写死的值，照它显示，所有玩家看到的都是同一种语言。原型自带的多语言代码换成上面的写法。
- **服务端只回代码。** `applyInput` 拒绝时写 `{ reject: 'coins' }` 这样的短代码，不写句子。客户端用 `t.maybe('reject.' + game.notice)` 取 `en.json` 里 `reject.coins` 的文字，没有这一条时返回 undefined，不显示。`game.notice` 也可能是房间自带的英文句子，所以不要直接显示它。同房广播同样只发代码和数值，由每台手机用自己的语言显示。
- **给译文留地方。** 德语、俄语常比英文长一半，按钮用内边距撑开，不写死宽度，放不下的圆形按钮只用图标加 `aria-label`。泰语、印地语和越南语字母上下有符号，行高不小于 1.25。画布和自带字体要在后面接 `system-ui, sans-serif`，否则这些文字会变成方框。

## 触控与移动

- 摇杆用 `motion.bindPointer`，独立的即时按钮用 `const off = game.bindAction(button, press, end)`，拆除前调用 `off()`。每次按下只触发一次 `press()`，`end(cancelled)` 清理长按，取消时不能结算蓄力。不要给同一动作再绑 click。自定义输入按 pointerId 分开，实时控件用 `touch-action: none`。
- 可点控件的有效点击区至少 44×44 px。图标可以更小，用内边距或伪元素把点击范围撑够。
- 人物和镜头用同一个本地展示位置，按下就给可撤销的反馈，结算等正式回执。不要用“上次操作已发出”锁住渲染或移动。
- 本地自由移动每个渲染帧用 `game.advanceLocal(dt, walk)`，dt 为秒，慢帧自动拆分碰撞步。不用低频房间快照覆盖本机角色。
- **固定步模拟必须插值再画**，否则 90、120Hz 手机上有的帧不走，镜头却在动，看起来一顿一顿，而 60Hz 的电脑上看不出来。每步之前留下上一步的姿态，画的时候按剩余时间取中间值。人物、镜头目标、`publishPose` 和昵称都用这个 `shown`，镜头缓动每帧用真实 dt。其他持续移动的物体同样处理。原型里没插值的循环接入时就改好，不算改手感。

  ```ts
  left += dt
  while (left >= STEP) { before = { ...me }; step(STEP); left -= STEP }
  const shown = mix(before, me, left / STEP) // 朝向走较短的一侧，瞬移后让 before 等于 me
  ```
- 点地移动参考 `SharedScene` 与 `server/shared/movement.ts`。每个角色单独 `createRoute<T>()`，接受目标后 `start(goal, nowMs)`，每帧 `advance(nowMs, walk)`，抵达时返回 true。手动接管、目标失效、重置或换房时 `cancel()`。服务端需要持续寻路时，在自己的模拟时钟里用校验过的目标推进，断线就停止。
- 服务端需要持续方向时，正式可操作期间每帧调用 `game.presence.steering.sample(nowMs,x,z,sendDirection)`，底座负责限频，`sendDirection` 只发当前方向。配合 `game.onInputReset(game.presence.steering.reset)`，服务端为失联的持续输入设置失效条件。

## 同房角色和昵称

- 首屏进房后就能看到自己和同房玩家。保留 PresenceState、withPresence、App 的昵称层和 useSession。SharedScene.tsx 是可运行的二维示例，有人物或载具时把同步接到原作模型后移除它。棋盘、点按等无角色玩法用带昵称的座位形象展示实时状态。
- 每帧读取 `game.showPlayers` 和 `const snap = game.latest(now)`，`now` 传 `requestAnimationFrame` 的时间。已入座且在前台就展示同房玩家，不等存档或对方操作。等待入座和掉线练习时隐藏远端角色。
- 按 `snap.room.players` 的 sessionId 增删角色，用 `snap.room.me.sessionId` 识别自己，不能按昵称或座位号复用。首个位置到达前按 seat 错开出生点。离座或换房时清掉旧模型。
- 用 `game.publishPose({x,y,z,yaw})` 逐帧提交当前正式角色的世界坐标和朝向，底座限频发送。把 `snap.poses.get(sessionId)` 直接赋给对方模型，底座已平滑好，不要再加缓动。位置只作展示，不参与判定，不上传练习轨迹。玩法已有权威位置时直接用权威位置。
- 镜头更新后调用 `game.presence.draw(snap.room, heads)`。heads 是本帧可见角色的 `{sessionId,x,y,foot}` 数组，含自己。x、y 为头顶在整个舞台的比例，左上为 (0,0)，右下为 (1,1)，foot 为脚底的纵向比例。昵称由底座让开胶囊、刘海和屏幕边缘，头顶放不下时改放到脚下，不传 foot 就只能停在胶囊或刘海下缘，可能盖住角色。三维投影后用 (ndc.x+1)/2 和 (1-ndc.y)/2，排除镜头背面与裁剪范围外的点。隐藏场景传空数组。`--lp-head-z` 可调昵称层级。昵称统一无底色加描边，不要另加底色。
- 昵称以服务器的玩家名单为准，读不到时是 `Player N`，重名会加编号，晚到时两端自动更新。需要文字时用 `game.playerName(sessionId)`，不要送进翻译或写成 HTML。
- 座位专属数据用 `state.personal(id)`，只有本人收得到。逐帧数据、存档与回执分别写入 `frame`、`save`、`receipt` 三个字符串，只在内容变化时写。初值为空字符串，检查后再解析，不能凭记录存在就判定读档成功。公开状态只放同伴要看的摘要。

## 同房人数

每房人数由作品自定，对应 server/rules.ts 的 `maxPlayers`，单人自动开局。满员后服务端锁房，再来的人进入另一房间。断线玩家的座位默认保留 20 秒，期间仍计入人数。人数提醒只由宿主胶囊展示。

## 云存档

- 保留 `backend/src/handler.ts` 和 `backend/dock.indexes.json`。需要保存进度时，用 `server/cloudSave.ts` 的 `createDockSaveAdapter` 和 `createSaver`，不要直接用 `server/room/persist.ts` 里的。只使用宿主核实的 `player.uid`。
- **没有 `player.uid` 就是游客**，来自浏览器分享页。直接给一份新进度，view 立刻返回 ready，整套玩法照常开放，进度只留在这个座位里，不读写云存档，也不要求登录。线上的房间总有云端，所以要按 `player.uid` 判断，不能只看 `dock.available`。
- 读档和写档失败由底座一直重试，作品不要再写自己的重试。每个 createSaver 都要在对应玩家离开、房间销毁或回合结束时执行 `flush()`，官方房间检查会核对。
- 入座即可互见，读档没成功前只允许试玩。`onError` 收到 load 时把 progress 设为 retrying。`isSuperseded()` 为真说明同一账号已从别处打开，返回 failed，底座会提示重进。只有明确读到空档才启用新档，不能把异常当成空档。

## 全球排行榜（按需）

需要展示全服排行榜（带昵称或头像）时，直接复用底座自带的排序索引和资料批量读取，**不要**在 `backend/src/extend.ts` 里循环 `saves.get()` 拼昵称（会触发 `dock_n_plus_one`），也**不要**挂载 `useSocial()` / `useSocialUserProfilesQuery()`（未登录或网页分享页会弹出全屏拦截遮罩）。

- **写分与排序索引**：通过 `createDockSaveAdapter` 的 `encode` 返回非负整数 `score` 即可自动进入底座自带的 `base_score_v1` 索引和 `GET /api/base/board?limit=20`（上限 50 条），无需额外写后端接口。
- **服务端读榜**：用 `server/board.ts` 的 `createBoardReader()`（每间房建一个实例），在 `playerJoined`、回合结束或玩家打开榜单的离散操作里调用 `await board.read(dock, 20)`，底座自带 60 秒单飞缓存、8 秒超时与失败兜底，只向客户端同步 `{ uid, score }`。不要在 `tick`、`step` 或定时器里读榜。
- **客户端补昵称与头像**：在榜单组件里用 `src/board.ts` 的 `useBoardProfiles(uids, { enabled: open })`（或 `readUserProfiles(uids)`）按需静默批量查询（自动过滤非法 UID、每批最多 50 个账号、10 分钟内存缓存；分享页匿名游客可用，本机或异常时静默降级）。查不到时回退默认称呼（如 `Player`）。
- **本机测试**：`server/localDock.mjs` 已模拟 `indexes.top()`，在 `server/*.test.ts` 里用 `cloud.put(uid, data, score)` 即可端到端验证排行榜读取。

```ts
// server/rules.ts：每间房持有一个 board，在入座或离散请求时刷新并下发 { uid, score }
const board = createBoardReader()
const rows = await board.read(dock, 20)

// src/Game.tsx：榜单打开时静默批量补昵称与头像
const profiles = useBoardProfiles(rows.map(r => r.uid), { enabled: showBoard })
```

## 房间和存档测试

`server/tests/kit.ts` 已备好真实双人房间、断线回座、内存云存档和离线推进，作品在 `server/*.test.ts` 里只写玩法断言。云端跑的是本作自己的 `backend/src/handler.ts`，数据只在内存里，禁止放入真实用户存档。

```ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { rules } from './rules.js'
import { createCloud, driveRules, openRoom, own, reconnect, settle, until } from './tests/kit.js'

test('两位玩家互相看到操作，进度各自保存', async t => {
  const cloud = await createCloud()
  await cloud.put('1001', { coins: 5 })                       // 预置老档，内容按本作存档
  const room = await openRoom(t, cloud)                       // 没有存档的作品用 openRoom(t)
  const [a, b] = await room.pair({ uid: '1001' }, { uid: '1002' })
  a.send('input', { type: 'pick', id: 3 })
  await until(() => b.state.picked.get(a.sessionId) === 3, 'B 没看到 A 的选择')
  await reconnect(a)                                          // 断线后回到原座位
  assert.equal(own(a).save.coins, 5)                          // 只有本人收得到的记录
})

test('读档失败不当成空档', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const cloud = await createCloud(), game = driveRules(rules, cloud)
  cloud.mode = 'down'                                         // 'hang' 是一直不返回
  game.join('a', '1001')
  await settle()
  assert.deepEqual(game.send('a', { type: 'pick', id: 3 }), { reject: 'loading' })
  cloud.mode = 'ok'
  t.mock.timers.tick(30_000)
  await settle()                                              // game.run(毫秒) 推进 tick，cloud.saved(uid) 读回云端
})
```

至少覆盖：两人分别操作后双向可见，练习不写进度。有存档时再覆盖首次空档、操作后退出重进、两人不串档、读档失败后恢复，以及同一账号在别处打开后旧房间不能覆盖新进度。这些结果和线上登录复测分开写进 README。

## 首个核心操作回放

- 工坊签收前用 400×580 竖屏和新玩家身份进入隔离的本机房间，等到正式局后按 `data-lp-core` 标记真实触控，直到底座记录本作的 `game.firstAction`。开局需点开始或跳过时给对应入口标 `data-lp-enter`，进入玩法后隐藏或移除。
- 在玩家此刻要触碰的真实目标上标 `data-lp-core`，随引导推进移到下一个目标，4 步内到达首个正式核心操作。值为 `tap`（默认，点按）、`hold`（按住 0.8 秒）或 `drag-up`、`drag-down`、`drag-left`、`drag-right`（从中心沿该方向拖动约一个标记边长，停 0.5 秒后松开）。同时可见多个标记时取文档中的第一个。画布自绘用不拦截事件的等尺寸定位元素。
- 只在服务端确认正式操作后调用 firstAction。没有触控就记录、一次挂载记录多次或 8 步内没有记录都算未证实。首次验收未证实交给原会话返修，返修后仍未证实则签收但不自动公开，等人工确认。
- 不要为回放另开捷径或跳过引导。回放只证明新玩家能完成一次被认可的核心操作，不代替完整试玩。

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

- 允许 action_attempt、action_result、tutorial_state、goal_state、progress_opportunity、continuation_state、interaction_opportunity、challenge_start、cycle_complete、feedback_state、progress_apply_result、progress_restore_result、human_visibility。本作专用名用 `gameplay_` 加小写字母开头的小写英文、数字、下划线，总长不超过 48。仅在同一真实对局进入已连接的结束态后，还可报里程碑和三种结果事件 action_result、cycle_complete、progress_apply_result。底座的 `gameplay_purchase_result` 例外，收银台一返回就报，不受前后台、断线和结算限制。
- 按分析需求登记普通事件的 `raw` 字段。发布构建自动附加 `creative_rev`，不得在玩法或清单中占用。
- 业务键以英文字母开头，仅用英文字母、数字、下划线。值限有限数、布尔、null 或枚举。枚举以英文字母或数字开头，后续可用英文字母、数字、下划线、点、冒号和连字符。禁止用户标识、凭据、聊天、原始操作流和存档。
- 自定义事件共用滚动窗口。普通事件在每秒 8 条或每分钟 110 条时让出余量。关键结果、循环、已绑定的实验结果，以及成功调用 `firstAction` 或 `milestone` 后紧接的第一条同步业务事件，可使用余量。合计上限仍为每秒 10 条、每分钟 120 条。
- 需要记录首操或里程碑详情时，在同一次回调里直接调用 `track` 即可。跨异步等待、刷新会话状态或暂停后不继承余量。`track` 返回 true 只表示本地受理。未受理时可立即查 `trackError()`。底座不缓存或重放旧事件。

## 作品随包实验

已提供 `src/experiment.ts` 时，按 [guides/experiment.md](guides/experiment.md) 用它完成分组与上报，不要手写第二份发送器。未提供实验计划时，不自行添加随机分组。

## 内购（按需）

只在用户要求内购时，按 [guides/commerce.md](guides/commerce.md) 接入。没有要求就保持底座原样，不要创建 `public/commerce.json`。

## 本机自测套件

- `pnpm -s qa` 跑完底座的通用自测，`pnpm -s qa room layout` 只跑指定套件，`pnpm -s qa --list` 列出套件。每个套件用独立的本机房间和浏览器，终端只回一行结论。明细、截图和拼图在 `.screenshots/qa/`，这个目录不进封存。未通过时先看那一行，需要时再看 `<套件>.log` 和失败截图。
- 通用套件只依赖底座的标记和事件，不含玩法假设，接入后不写任何代码就能跑。`core` 按 `data-lp-enter` 和 `data-lp-core` 真实触控，核对就绪、底座事件和首个核心操作只记一次，规则与工坊签收前的回放相同。`room` 让两台独立手机同房，核对互见昵称、刚进房断线回原座和离开后消失。`full` 按本作自定的人数核对满房、超员分房和满房断线回座。`share` 见下一条。`offline` 核对连不上和掉线时可练习、练习不记首操、恢复后回原房。`layout` 用五种主要语言（en-US、zh-CN、pt-BR、es-ES、id-ID）走五档尺寸，最小 320×568，每档核对卡片、沉浸首页和全屏，后两种模拟带刘海手机的安全区，每档尺寸出一张拼图。其余十种语言只看 400×580 的卡片和 320×568 的全屏，拼在 `layout-more`。有问题的格子标红。DOM 按钮压到官方胶囊、伸进刘海，或在大屏上完整、换到小屏却被挤出屏幕或切掉一成以上，都算未通过。胶囊的位置画成虚线框，框内不应有文字和按钮，文字和画布自绘的内容要自己看图。DOM 控件的有效点击区不足 44×44、文字被裁或伸出屏幕、换了语言仍显示英文时，在结论里提醒，不算未通过。跑马灯和故意截断的长名字也会被提醒，按画面判断。画布自绘的按钮和文字要自己核对。
- `share` 是**公开前必须通过**的一套，签收时工坊会用自己的那份再跑一遍，没过就不能发布，也不能用 `skip` 跳过。两位没登录的玩家各用一个独立的浏览器，在本机的分享页替身里打开游戏：第一位走普通作品链接随机匹配，第二位走邀请按钮给出的房间链接。核对画面不是一片黑、两人同房、互相看见、跑通 `together`，再由一位新玩家完成首个核心操作。替身和线上分享页一样只提供匿名身份，房间网关也和线上一样拒绝分享页的旧游客票据，房间接上本机云端替身，所以会一直等读档或等登录的作品在这里过不了。
- `pace` 核对本人的移动在 30、45、60、90、120Hz 下是否均匀。它用模拟时钟逐档回放，本机快慢不影响结论，读的是每帧交给 `publishPose` 和 `presence.draw` 的位置。默认按住拖动让角色走起来，走不起来时写 `move` 钩子。有问题只提醒，看到提醒就按[触控与移动](#触控与移动)修到没有为止，确实不适用的把原因写进 README。没有连续移动的玩法会写明没有核对，不用处理。它不测掉帧、发热和其他物体，平均帧率正常也不能代替它，这些仍要真机确认。
- 开启内购的作品多一个 `shop` 套件，用法见 [guides/commerce.md](guides/commerce.md)。没开启时不会列出。
- 本作专属的部分写在 `qa/game.mjs`，都是可选钩子。`loop` 在正式局完成一次核心循环，`practice` 在练习中做同样的操作，`ledger` 返回本人正式进度的可比较快照，`together` 核对两台同房手机之间的一次互动，`room` 和 `share` 都用它，**必须提供**，两台手机都刚进房，a 是英语，b 是中文，`screens` 列出首屏之外要核对各种语言的界面，五种主要语言在 400×580 和 320×568 各看一遍，其余只看 320×568，`dom` 在界面由 DOM 绘制时开启按钮在屏内、可点、不溢出的检查，`move` 让角色朝一个方向持续走并返回松手函数，`turn` 是单数时换相反方向，只在默认拖动走不起来时需要，`shop` 打开商店，只在入口不是一次点按时需要，`short` 逐个打开余额不够时有花费按钮的界面，`skip` 写明原因后跳过确实不适用的套件。没有提供的钩子会在结论里写明哪一步没有核对。
- 通用套件覆盖不到的玩法写成 `qa/own/<名字>.mjs`，默认导出 `async kit => {}`，用 `pnpm -s qa <名字>` 运行，和通用套件共用房间、日志和结论格式。拖牌、长按、双指组合、帧率、镜头和声音这类检查都放这里，写法和数量由本作决定。没有摇杆或角色的玩法不需要为套件补这些控件。
- `kit` 的常用能力：`guest({ link })` 开一台没登录、从分享页打开游戏的手机，`arrive(page)` 等它进到正式局，其余用法与 `phone` 相同。`phone({ locale, width, height })` 开一台竖屏手机，默认 400×580，与工坊验收的视口相同，`locale` 是手机的系统语言。`enter(page)` 进到正式局就绪。`stage(page)` 读底座标记给出的模式、房间、人数、昵称、语言和当前的核心操作标记。`events(page, 类型)` 读经底座上报的事件及字段。`tap` 和 `gesture` 是真实的单指点按、按住和拖动，`fingers` 是多指。`link('drop' | 'online')` 切换本机房间的网络，`reconnect(page)` 只断开一台手机并等它回座，`client()` 加一个不开页面的房间客户端。`fullscreen(page, 开关)` 走宿主的全屏切换，`immersive(page, 开关)` 模拟游戏顶到屏幕最上沿、但不发全屏事件的首页，`shot` 和 `sheet` 截图和拼图。测试页面不接开发服的热更新，改完代码可以直接跑。
- 套件默认用本机的 Google Chrome，`LP_QA_BROWSER` 可换成其他通道，`LP_QA_TIMEOUT` 调整单个套件的秒数上限，默认 300，`layout` 是 900。改完个别语言后复查，用 `LP_QA_LANGUAGES=en-US,de-DE` 只跑其中几种，点名的语言都走全部尺寸，交付前仍要不加它跑一遍。
- 套件是自测工具，结果属于自报，连同未核对的步骤写进 README 的实测范围。工坊签收仍以自己的验收为准，套件通过不代表完整试玩。

## 验收

- 所有屏上文字按[文案与语言](#文案与语言)写进 `src/copy/en.json`，`pnpm -s translate --check` 没有缺漏。全程可触屏操作，不出现 WASD 等键鼠提示。
- 在 400×580、360×640、390×844、430×932、320×568 逐项检查卡片、沉浸首页和全屏。对照当前联机版截图，核对主体构图、官方胶囊、顶部留空、提示与按钮遮挡、长译文和触屏操作。`pnpm -s qa layout` 的拼图覆盖这些组合的首屏，画布内的文字和构图仍要逐格看图。
- 运行 pnpm install --frozen-lockfile、pnpm build、pnpm dev。pnpm dev 每次启动都换端口，以终端打印的地址为准。服务端规则不会热更新，改完要重启并重新打开页面。页面一直停在“重连中”，通常是开发服已停止或页面还是旧地址。
- 由制作会话自测并写入 README：按住操作时转正式不跳位、不闪、不用重按，试玩动作中途读档成功，正式首操只记一次，本作的断线表现。只有房间人数、榜单或固定替身不算同房通过，要看到双方模型和昵称跟随、离开后一起消失。
- 工坊会另开本地开发服回放首个核心操作，并在验收副本上运行部署使用的官方 check-room.mjs，检查数据库读写和双人房间，还会跑一遍 `share`，未通过不签收。遇到 saver_missing_flush，按提示核对退出路径写完该存档，复测离开、回座和换房后的进度。
- 以下底座文件须与原版逐字节一致，验收逐个比对：src 下的 events.ts、useSession.ts、startupTiming.ts、trial-schema.ts、room-digest.ts、continuity.ts、prejoinPractice.ts、RoomNotice.tsx、presence.ts、guestRoom.ts、locale.ts、baseCopy.ts 和 room/ 全部文件，server 下的 game.ts、presence.ts、cloudSave.ts、cloudSave.test.ts、dev.mjs、room/ 全部文件和 shared/pose.ts，以及 backend/src/handler.ts、backend/dock.indexes.json、scripts/check-workshop.mjs。内购部分同样保持原版：src/commerce.ts、src/dock/ 的 index.ts 和 bootstrap.ts、server/commerce.ts、server/shared/purchases.ts、server/localDock.mjs、backend/src/commerce.ts、scripts/commerce.mjs、qa/suites/shop.mjs。本作自己的后端接口写在 backend/src/extend.ts，不能删除。首次验收发现改动时，工坊放回原版，由原会话把本作改动移到玩法文件。
