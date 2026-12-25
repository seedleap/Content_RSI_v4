---
name: loopit-create
description: 在当前 Claude 会话把一句创意、可选参考视频或已有网页原型做成 Loopit 游戏，接入 V4 同房联机、性能和存档，按要求预览或通过 Creator MCP 发布。也用于同步这种独立作品的底座。工坊编号的制作、改版、续办仍用原工坊。
---

# 用 V4 直接创作

你负责从玩法到交付。保留用户原话中的玩法、气质和约束，缺省细节自己决定。不要求先写方案、另开会话、提交检查表或等用户确认。用户已经说「做完发布」就从创作连续做到发布。只说做游戏时给本地试玩。

在终端把 `V="$HOME/.claude/skills/loopit-create/run.ts"` 指向本 Skill 旁的 run.ts，下文用 `node --experimental-strip-types "$V"`。游戏放在独立工作目录，避免放进底座仓库或已有项目内部。

## 开工

- 新作运行 `node --experimental-strip-types "$V" make "$GAME" '用户的创意'`。GAME 指定新的绝对目录。用安全的参数传递方式保留原话。可加 `--video "$VIDEO"`。视频在对话里能直接看就直接用。没有视频也直接做。
- 视频有返回 images 时读关键帧，按需用 `frames "$VIDEO" --at 6 --step 0.2` 细看动作。抓住手指做什么、画面如何预告和兑现、下一次有什么不同。看不见的部分按提示创作并说明。参考通用机制和用户提供的素材，原创表达。
- 已有原型加 `--from "$SOURCE"`。原件留在原处。读出游戏循环、渲染、操作、声音和资源，只迁移需要的部分。把自建联网和结算换成底座房间。已是独立 V4 工程就用 `sync "$GAME"`，按返回的 merge 和 retired 对照 foundation 处理本地改动、依赖和旧接口，保留绑定、旧档和玩法。工坊签收目录走原改版路径。
- 画布原型可加 `--canvas`，获得能拖动、双端互见、松手发操作、个人回执确认首操的最小示例。直接拖动要跟手，参考 Game.tsx 的 pointerup 和 pointercancel。持续方向用 createMotion 和 bindPointer。SharedScene 的限速点地行走只适合寻路。合并完用 `sync "$GAME" --accept src/App.tsx` 记住新基线，多个文件重复传 --accept。
- make 只铺好工程。由你接着写完整成品。先让第一下操作有明确目标、即时动效和声音，再让每次成功改变下一步的选择、风险或场景。画面留出手指和胶囊区域。用实际触控和截图修正手感、可读性与重玩动力。可以盲玩，不用等另一次评审。

## 接入要点

直接在返回的 workspace 工作。按需查 `INTEGRATION.md` 对应章节，底座中的工坊签收流程只用于原工坊。保留入口、App、RoomKit、renderQuality、启动计时和 Vite 配置。

- `src/Game.tsx` 画场景与控件。游戏自己有声音，可用已有 tone 和 game.audioContext。后台预加载完整画静态首帧，前台可操作后才报 useGameReady。暂停停循环，切正式保留镜头、手势和同一渲染器。保持底座像素比，优先减少重复绘制、分配、阴影和后处理。
- `server/shared/protocol.ts` 定义输入，`server/rules.ts` 校验与结算，`src/view.ts` 只映射本人进度。默认单人即玩，同房玩家有可见、能回应的轻互动。参考 SharedScene 用 publishPose、latest 和 presence.draw，不对远端位置二次平滑。碰撞、抢夺、胜负要由服务端额外裁定。练习只反馈，正式确认后记 firstAction 和里程碑。成长用 cloudSave，离开和销毁时 flush。双人和存档测试用 `server/tests/kit.ts`，只写玩法断言。昵称由 RoomKit 自动同步，不另查资料。
- 用户要求商店或内购时，按 `guides/commerce.md` 接入，用 `pnpm -s qa shop` 跑通。没提就不做。商品会随公开发布真实上架，发布前说明卖什么、多少币。
- 在作品目录运行 `pnpm install`、`pnpm --dir server install`、`pnpm dev`，沿用终端打印的地址。共享电脑用静音无头浏览器。可用 `pnpm -s qa core room perf` 看真实触控、双端回座、性能数据，按需补 qa/game.mjs 的 together 和 loop。数字仅供优化，区分开发服模拟与真机。

Creator 在首条快照之前也会调用 `toView(undefined, sessionId)`。使用 `room?.details?.get(sessionId)` 等空值保护，有进度的游戏此时保持 loading。局域网本地试玩的进度放在 `.loopit/local/` 或 `.lan/`，让本地专用计时和文件读写远离正式房间业务。装好依赖后，用 `node --experimental-strip-types "$V" room "$GAME"` 在开发中直接跑官方本地双人检查。无需登录或上传，也不用等到发布。

## 一句话发布

在游戏根目录写玩家能看懂的 README.md 和 release.en.json（英文 title、description）。封面用作品画面的 cover.png 或 `--cover "$IMAGE"`。把视频、草图和临时文件放在游戏外。

- 用户要上传预览时执行 `node --experimental-strip-types "$V" preview "$GAME"`。要发布到 Loopit 时直接执行 `node --experimental-strip-types "$V" publish "$GAME"`。复用当前 Creator 登录和原绑定，自动建新项目、部署后端、提交预览及按请求公开。不要额外调用上传或切换身份。
- `status "$GAME"` 查原项目。只把 live 说成已公开。in_review 为审核中，preview 为上传预览。未确认时保留原交付，查清再继续。报告作品路径、玩法、实测和实际回执。
