# Content_RSI_v4

一次输入一条公开测评链接，由同一个 Codex 会话制作游戏原型、接入 Loopit 和返修。**默认验收通过后公开发布到测试号和一个正式号。只想在本机试玩时加 `--local-only`。**

用 `git worktree list` 查看目录。第一项是主目录，固定在 `main`。下文的作品命令都在主目录根部执行，使用同一份本机游戏库。修改仓库代码或文档时使用[独立开发目录](#开发约定)。

## 从本机试玩开始

准备 Node.js 22.16 或更高版本、pnpm 10、已登录的 Codex CLI、已登录测评网站的桌面 Chrome 和 Loopit Creator 工具包。验收时会运行工具包中的官方房间检查。首次制作前请按下方「观看测评」配置 Chrome，并了解「制作环境」中会话的权限。在仓库根目录安装依赖。

```sh
npm ci
npm run -s v4 -- --help
```

将下面的地址换成真实的公开测评。命令会调用 Codex 并消耗模型额度。后续命令使用制作结果返回的游戏编号。

```sh
npm run -s v4 -- make 'https://example.org/review' --local-only
npm run -s v4 -- status game_1217_0001
npm run -s v4 -- play game_1217_0001
```

`play` 输出本机地址。按 Ctrl+C 停止试玩。它在临时副本里运行，保留验收过的成品。

## 观看测评

制作会话用你已登录的桌面 Chrome 看测评原视频。首次制作前在 Chrome 打开 `chrome://inspect/#remote-debugging`，勾选 **Allow remote debugging for this browser instance**，Chrome 询问时点“允许”。调试权限可控制整个浏览器，请只在本机发起观看时允许你信任的连接。用完可在同一页关闭远程调试，下次制作前再开启。

- **怎么看**　首轮、接入和返修会话都有两个观看工具。`review_watch` 连续播放一段，返回途中截取的画面和这段的网页字幕，默认播放 60 秒、截 12 张，最多 180 秒、16 张，可用 0.25 到 2 倍速。`review_frame` 暂停取当前一张，或从指定时刻起按间隔连续取至多 16 张高清画面。每张画面标注播放器时间，精确到毫秒。看哪些片段、截多少张由会话自己决定。每回合首次调用附带标题、简介、时长和分P。封面会话没有观看工具。
- **看不到就停**　首轮看不到视频画面时，会话停止并说明原因。观看工具把每次交给会话的画面数和报错写入本作目录的 `runs/<运行号>/review.jsonl`。工坊在封存原型前核对这份记录，首轮没有拿到任何测评画面就停止，不封存原型，也不再续作，并给出最后一次观看报错。`make` 和首轮续作在调用模型前确认能找到 Chrome 的调试连接，找不到时不新建作品、不续作。
- **并行**　所有会话共用一条本机调试连接，各自在屏幕右下角打开一个 640×480 的后台窗口，不抢焦点，不设并发上限。每个窗口只能打开本次测评，播放、进度和站点存储互不影响，也不打扰你自己的标签页。窗口在首次观看时打开，空闲 10 分钟或回合结束自动关闭，之后需要时重新打开并回到上次位置。请让窗口留在当前桌面，最小化或移到其他桌面可能导致视频停止加载。最后一个窗口关闭 2 小时后连接断开，重连时 Chrome 可能再次询问。
- **声音与字幕**　测评窗口沿用 Chrome 和播放器的音量与静音设置，多个窗口同时播放时声音可能重叠。观看工具不把音频传给会话。没有字幕时，会话只能根据画面和简介理解测评。

可用 `CONTENT_RSI_V4_CHROME` 指定本机调试地址，`CONTENT_RSI_V4_CHROME_LINGER_MS` 调整断开前的等待时间，`CONTENT_RSI_V4_REVIEW_IDLE_MS` 调整窗口的空闲关闭时间。

## 制作环境

首轮、接入和返修三个制作阶段都用 `codex exec --sandbox danger-full-access` 运行，不设工作区沙箱，也不指定试玩用的浏览器、启动参数或包缓存，怎么试玩由会话自己决定。

- **权限**　会话的命令以当前用户的权限直接运行，可以联网，也能访问本机文件。环境变量只传白名单，不含登录凭据和发布配置。外层说明只写工作目录和边界，末尾是原句「请不要查看当前工作目录以外的文件」。这条边界只靠说明约束，没有系统隔离。
- **工作目录**　首轮在仓库和游戏库之外新建的空目录里，只拿到创作提示和测评链接。原型封存后，原会话才在 `work/` 看到原型副本和 `loopit/` 底座。每款作品各用独立的目录和会话，可以多款并行。
- **原型封存**　首轮结束后不做浏览器验收，也不要求入口文件。工坊把首轮工作区原样复制、计算摘要，存为 `prototype/`。只拒绝没有源文件、含预留的 `loopit/`、含软链接或特殊文件的结果。依赖和缓存目录（如 `node_modules`、`.npm`、`.pnpm-store`）不进封存。
- **封面**　封面会话不属于制作阶段，仍在断网的 `workspace-write` 沙箱里绘制。
- **证据**　会话自己的试玩和实测属于自报，签收证据仍来自工坊的验收。

## 制作与公开发布

新作和新启动的封面会话默认使用 `gpt-6.3-astra`，推理强度为 `max`。子代理默认沿用所属会话的模型和推理强度。制作会话的配置在建档时固定，后续接入、返修和中断续作都沿用原配置。

- 每次执行 `make` 都会新建一款游戏。再次提交相同链接会生成新编号并重新制作。也可用 `--id game_MMDD_NNNN` 指定未使用的编号。验收失败时由原会话返修一次，仍失败就记录原因并退出。
- 验收在临时副本上只查影响上线的几项：底座固定文件与原版一致，`README.md` 和 `release.en.json` 齐全，`pnpm build` 保留底座的测试与入口检查并能通过，官方房间检查通过，两个独立的手机浏览器先后进入同一房间的正式局并发出 `useGameReady` 就绪信号，以及首个核心操作回放。官方房间检查与部署时 Creator 运行的是同一个 `check-room.mjs`，默认取自本机工具包，也可用 `CONTENT_RSI_V4_ROOM_CHECK` 指定绝对路径。找不到时 `make` 在调用 Codex 前停止，不新建作品。
- 底座固定文件被改动时，工坊先放回原版再验收，不单独占用返修。其他检查仍失败时，返修说明会列出恢复过的文件。
- 玩法、文案与语言、按键引导、布局、双指操作、断网恢复和测试写法不逐作检查，由制作会话自测并写进 README，`status` 列为会话自报或未验证。首次匹配失败练习、短断网回原房和长断网换房由底座文件实现，只在底座回归测试中检查。验收期间的页面报错只附在失败原因里供返修参考，不单独判失败。
- 首个核心操作回放按作品标出的 `data-lp-core` 真实触控，直到底座在正式局记录 `firstAction`。首次未证实交给原会话返修。返修后仍未证实时照常签收为 `ready`，但默认发布模式下的 `make` 和 `resume` 都不自动公开，并以退出码 1 提示。人工试玩确认后再运行 `publish`。
- 缺少工具、依赖下载失败、磁盘或权限不足等本机问题不占返修，保留工作副本。修复后运行 `npm run -s v4 -- check game_1217_0001` 按原编号复验。复验遇到作品问题且返修额度未用时，由原会话返修一次。接入或返修回合中断时请用 `resume` 续作。`check` 不发布。
- 要将本地成品公开上线，或核对并续办中断的发布，运行 `npm run -s v4 -- publish game_1217_0001`。先核对测试号已公开，再发正式号。两端都用成品 `release.en.json` 中的英文标题和描述，续发复用项目绑定和已固定的封面。
- 自动发布和手动发布都调用 **Loopit Creator 0.2.19** 随附的 CLI（Node.js 22.19 或更高版本）。每个账号在同一项目、同一交付任务中部署联机房间、部署 Dock 并上传客户端。旧作品没有 `backend/src/handler.ts` 时跳过 Dock。无需单独部署。回执中的 `dock: "bound"` 表示已核对本次上传的云存档绑定，玩家读写进度仍需在游戏内验证。
- `status` 只读取本机记录。`acceptance` 分列这次签收中工坊实测（`tool`）、制作会话自报（`self`）和未验证（`unverified`）的范围。`acceptance.evidence.core` 为 `verified` 才表示回放证实了首个核心操作。旧作品没有该字段。`ready` 表示制作通过，`live` 表示已收到当前成品和当前封面的双号公开回执。`incomplete` 时保留成品，用 `publish` 核对原任务。若无法确认提交结果，保留回执并人工核实，勿删除记录重发。
- 重定向标准输出时，结果为一个 JSON 对象，进度写入标准错误。

## 中断后续作

遇到 Ctrl+C、关闭终端、断网、Codex 报错或超时，先用 `status` 查看制作记录。如果结果中有 `resume` 字段，就用原编号续作。重新执行 `make` 会新建作品。

```sh
npm run -s v4 -- resume game_1217_0001
```

- 沿用原 Codex 会话和原工作区，从最后一个已完成阶段继续。回合报告已落盘的不再派发。未确认完成的回合在原会话里接着做，提示词附上本轮原始要求。首轮工作区或会话记录不符时停止，不另开工作区或新会话。首轮中断后续作仍只带首轮说明和创作提示，原型封存前不放入底座。
- 原型封存、接入复制和验收在本机执行，中断后重跑。返修次数沿用原记录，全程最多一次。首次验收已失败的接着返修，不再加一次。返修后验收仍失败、测评无法观看或首轮结果未能封存的作品不再续作。
- 沿用 `make` 时的发布模式。`--local-only` 的作品续作到本地验收为止。默认模式在验收通过且首个核心操作已证实后按回执核对或续发，已公开的版本不会重复提交。旧版本建档、没有记录模式的作品不自动发布，需要时运行 `publish`。
- 原进程仍在运行，或验收方法、1214 底座已与建档时不同，都会拒绝续作。`interrupted` 表示手动停止，可直接续作。

## 封面

- 首次发布前自动生成一次。本机启动成品，截取 1 至 3 张英文界面的实机画面，连同英文标题、英文描述和 README 开头，交给新的 Codex 会话按 `method/prompts/cover.md` 绘制 2:3 竖版封面。会消耗模型额度。
- 封面上的标题和其他文字只能是英文。绘制会话需逐字回报画面文字，系统检查回报只含英文且有准确标题，并在浏览器里核对图片能解码、比例正确、不是空白。这是模型自查，不是文字识别。不合格由同一会话重画一次，仍不合格就停止发布，不会触达平台，下次 `publish` 再画。
- 通过的图统一转为 1024 × 1536 PNG，存入 `releases/covers/<摘要>.png`，记在 `releases/cover.json`。之后测试号、正式号、重试、续发和新版本都上传这张图，不再绘制。存档被改动时停止发布，不会自动重画。`status` 的 `cover` 字段列出当前封面文件。旧作品沿用首发截图。
- 只有人工明确指定才换封面。`npm run -s v4 -- cover game_1217_0001 ./cover.png` 使用自备图片，格式为 PNG、JPEG 或 WebP，需为 2:3 竖版且至少 768 × 1152，同样转为 1024 × 1536 PNG。自备图的文字是否全为英文由提供者负责。`npm run -s v4 -- cover game_1217_0001 --redraw` 按实机画面重新绘制。有未确认的发布时拒绝更换。换图只改本机记录。已发布的作品需再运行 `publish`，两端按更新流程重新交付，换上新封面。

## 申请推荐

正式号公开上线后，可单独给当前成品申请首批推荐。`make` 和 `publish` 不会自动申请。

```sh
npm run -s v4 -- recommend game_1217_0001            # 预检：只读本机记录，不联网
npm run -s v4 -- recommend game_1217_0001 --status   # 查询：复核正式版并读取名单，不改名单
npm run -s v4 -- recommend game_1217_0001 --apply    # 申请：默认 500 VV，可加 --vv <数量>
```

**`--apply` 会改真实推荐名单**，获准后再执行。项目号只取自本作 `releases/prod.json`。每次联网都会复核正式版仍公开、构建一致、审核通过，测试项目不会写入。新项目放到名单首位，其他项目的顺序和额度不变。名单中已有的项目不会被置顶、补量或改额。

每个正式发布（`releaseId`）只留一份 `recommendations/<releaseId>.json`，同一发布至多提交一次：

| 状态 | 含义 |
| --- | --- |
| `synced` | 已写入并回读核对整张名单。再次申请直接返回原结果 |
| `already_present` | 名单中已有相同额度，本次没有新增投放 |
| `not_submitted` | 写入前失败，或名单版本已被其他会话更新。未写入，可重新申请 |
| `pending` / `unknown` | 结果未确认，禁止重发。先 `--status`：名单版本已变且整张名单与计划一致时补记 `synced`，否则保留记录，人工核实 |

查询结果中的 `currentVv` 是名单当前的配置量，`null` 表示不在名单中。名单同步不代表实际曝光，曝光需从数据端另查。

推荐沿用本机 `explore_pid_queue.py` 和它自己的登录配置，保留原工具的测试项目检查、写锁、写入前备份和版本核对。需要 Python 3。工具默认位于 `.Content_RSI_v4/tools/explore_pid_queue.py`（本机链接，不进 Git），也可用 `CONTENT_RSI_V4_EXPLORE_TOOL` 指定绝对路径。配置默认由工具决定，可用 `CONTENT_RSI_V4_EXPLORE_CONFIG` 指定绝对路径。正式账号与发布相同。HTTP 401、403（含 Cloudflare 1010）和 429 只报归类后的原因，不输出原始响应或凭据。

## 文件与账号

`method/prompts/` 存两轮制作提示词和封面提示词，`method/foundation/1214/` 是完整底座。每款作品都在 `games/<编号>/`，原型在 `prototype/`，工作副本在 `work/`，签收源码在 `current/`，回执和封面在 `releases/`。游戏库不进 Git，请单独备份。

默认使用本机 Loopit 工具包、`~/.loopit-profiles/staging` 和 `~/.loopit-publisher-private/official-accounts.json` 中的启用账号。首次随机选正式号并绑定。自定义 `CONTENT_RSI_V4_GAMES_DIR` 时，发布还需显式提供 `CONTENT_RSI_V4_STAGING_HOME` 与 `CONTENT_RSI_V4_PROD_HOME` 两个独立目录，可用 `CONTENT_RSI_V4_LOOPIT_BIN` 指定可执行文件绝对路径。不要把登录文件放进仓库。

## 开发约定

每项开发使用一个独立的 Git worktree。已有任务直接复用原目录。新任务从 `origin/main` 创建分支。以 `improve-checks` 为例，从主目录执行以下命令。

```sh
git fetch origin main
git worktree add --no-track -b codex/improve-checks "$HOME/.codex/worktrees/improve-checks/Content_RSI_v4" origin/main
cd "$HOME/.codex/worktrees/improve-checks/Content_RSI_v4"
npm ci
```

编辑、测试、提交、变基和解决冲突都在开发目录进行。通过 PR 合入 `main`。

`git fetch` 更新远程跟踪分支，主目录的文件保持原样。需要同步时，确认主目录位于 `main`、工作区干净且没有作品任务运行，再在主目录手动执行 `git pull --ff-only origin main`。无法快进时保留现场，不强制重置。

### 修改制作流程

保持两轮渐进式披露，`make` 和 `resume` 使用同一顺序。

1. 首轮只把创作提示和测评链接交给制作会话，在仓库和游戏库之外的空目录做原型。首轮中断后只续接本作原会话和原草稿目录。观看记录里没有测评画面时停止，不封存原型。
2. 原型封存后，才把 1214 底座放进原型副本，向原会话发送接入要求。验收失败由原会话返修一次。接入和返修可用同一观看工具回看测评。

两轮提示词按原文发送，续作只在原文前加续作说明。外层会话说明只写工作目录和边界。改动流程时补上对应测试，把操作细节写在 README 的相应章节。`AGENTS.md` 只保留目录分工和调度边界。

## 开发验证

产线和提示词基于 [71ede4e](https://github.com/seedleap/Content_RSI_v3/commit/71ede4e4c923e4f1922b84c209b5a205077476c0) 整理，1214 底座同步自 [923f88a](https://github.com/seedleap/Content_RSI_v3/tree/923f88a266ef4c0419889c773cf45281f9ccbd15/method/foundation)。检出本仓库即可安装，运行时无需原仓库或旧游戏库。

在开发目录运行以下命令。测试只用临时游戏库和模拟账号，不做真实制作、上传或公开发布。

```sh
npm run build
npm test
npm run test:workflow
```

`npm test` 的观看测试使用临时 Chrome 配置和本机 HTTPS 测评页，不连接你的日常浏览器。

`npm run test:workflow` 使用临时游戏库、真实底座、Chrome 和本机联机房间，走完首次验收恢复底座文件、双端同房、首个核心操作未证实后返修、复验回放通过的流程，再截取实机画面。底座样例另外检查首次匹配失败可练习、联网后入座和短断网回原房，还会断网 23.6 秒，等待保座期结束，验证恢复联网后自动进入新房间且提示消失。官方房间检查、模型绘制封面与双号发布使用测试替身，不会公开游戏。`CONTENT_RSI_V4_TEST_COVER=1 npm test` 另外用 Chrome 核对封面转换和本机截图。推荐测试使用假的 Loopit 和 `explore_pid_queue.py`，不会访问真实名单。

### Creator 0.2.19 的 Dock 本地检查

有 Deno 时可单独运行 `node --experimental-strip-types system/tests/dock-precheck.ts`。它在临时项目里验证错误代码会被拦截、正确代码能加载 SDK。Deno 可能下载 npm 依赖，部署请求由测试替身拦截。

仅当 0.2.19 报 `TS2307` 找不到 `@supabase/supabase-js` 时，在开发目录执行以下命令。补丁只把 SDK 的 `imports` 带入临时检查目录。该版本的映射来自 SDK 自带的 `tests/runtime/deno.json`。重装或升级工具包后先复测。

```sh
kit="$HOME/.loopit-ops/toolkits/loopit-creator-0.2.19"
fix="$PWD/system/release/loopit-creator-0.2.19-dock.patch"
git -C "$kit" apply --check "$fix" && git -C "$kit" apply "$fix"
node --experimental-strip-types system/tests/dock-precheck.ts "$kit"
```

撤销本机补丁可用 `git -C "$kit" apply --reverse "$fix"`。这些操作不会续发已有交付任务。
