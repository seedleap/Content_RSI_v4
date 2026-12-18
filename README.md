# Content_RSI_v4

一次输入一条公开测评链接，由同一个 Codex 会话制作游戏原型、接入 Loopit 和返修。会话自主创作和试玩，不设沙箱，每款作品各用独立目录和会话，可以多款并行。接入后另开一个全新会话只看画面、用竖屏触控盲玩，报告交回原会话自行决定是否优化。**默认验收通过后公开发布到测试号和一个正式号。只想在本机试玩时加 `--local-only`。** 已签收的作品也可以[单独盲玩](#单独盲玩)。

用 `git worktree list` 查看目录。第一项是主目录，固定在 `main`。下文的作品命令都在主目录根部执行，使用同一份本机游戏库。修改仓库代码或文档时使用[独立开发目录](#开发约定)。

## 从本机试玩开始

准备 Node.js 22.16 或更高版本、pnpm 10、已登录的 Codex CLI、桌面版 Google Chrome 和 Loopit Creator 工具包。验收时会运行工具包中的官方房间检查。需要登录观看时，请按下方「观看测评」登录一次测评网站。首次制作前请了解「制作环境」中会话的权限。在仓库根目录安装依赖。

```sh
npm ci
npm run -s v4 -- --help
npm run -s v4 -- login
```

将下面的地址换成真实的公开测评。命令会调用 Codex 并消耗模型额度。后续命令使用制作结果返回的游戏编号。

```sh
npm run -s v4 -- make 'https://example.org/review' --local-only
npm run -s v4 -- status game_1217_0001
npm run -s v4 -- play game_1217_0001
```

`play` 输出本机地址。按 Ctrl+C 停止试玩。它在临时副本里运行，保留验收过的成品。

## 观看测评

制作会话在工坊自己的浏览器里看测评原视频。它是本机 Google Chrome 在后台无界面运行的独立实例，用专属资料目录 `.Content_RSI_v4/review-browser/`（本机文件，不进 Git），通过本地管道连接，无需开启日常 Chrome 的远程调试，重连时也不会触发日常浏览器的调试授权弹窗。以前为观看开启的 Chrome 远程调试已不再需要，可在 `chrome://inspect/#remote-debugging` 关闭。

- **登录**　需要登录时运行一次 `npm run -s v4 -- login`，在打开的窗口里登录 B 站，登录成功后窗口自动关闭。其他网站用 `login <网址>`，登录后关闭窗口即可。登录和网站自己的续期都保存在专属资料目录，之后所有制作在后台沿用，直到网站让登录失效，届时再运行 `login`。`login` 要独占资料目录：工坊浏览器空闲时先将其关闭，有制作正在观看时拒绝，请稍后再试。不登录也能以游客身份观看，但 B 站画质受限且可能没有字幕。正式浏览器沿用系统默认的凭据存储，首次访问钥匙串时系统可能提示确认。资料目录受本机文件权限保护，制作会话不设沙箱，见「制作环境」。
- **先试看**　`make` 和首轮续作在调用模型之前先试看：打开测评，从五分之一处连续播放 3 秒，再在中段和后段各取一张画面。找不到 Chrome、页面没有可播放的视频、播放不前进或抽查画面全黑时直接停止，不新建作品、不续作，并给出原因，常附页面标题，比如稿件已失效。跨域视频改用截图时也检查黑屏。在 `make` 试看期间按 Ctrl+C 会取消本次试看，不创建编号。通过后输出标题、全长和字幕。B 站未登录时提醒运行 `login`，不拦截。试看后关闭窗口，制作会话会重新打开测评页。试看画面不计入会话的观看记录。
- **怎么看**　首轮、接入和返修会话都有两个观看工具。`review_watch` 连续播放一段，返回途中截取的画面和这段的网页字幕，默认播放 60 秒、截 12 张，最多 180 秒、16 张，可用 0.25 到 2 倍速。`review_frame` 暂停取当前一张，或从指定时刻起按间隔连续取至多 16 张高清画面。每张画面标注播放器时间，精确到毫秒。看哪些片段、截多少张由会话自己决定。每回合首次调用附带标题、简介、时长和分P。封面会话没有观看工具。
- **看不到就停**　首轮看不到视频画面时，会话停止并说明原因。观看工具把每次交给会话的画面数和报错写入本作目录的 `runs/<运行号>/review.jsonl`。工坊在封存原型前核对这份记录，首轮没有拿到任何测评原视频画面就停止，不封存原型，也不再续作，并给出最后一次观看报错。判定只看记录，不看报告措辞。
- **并行**　所有制作共用一个工坊浏览器，各自开独立窗口，不设并发上限。每个窗口只能打开本次测评，播放和进度互不影响，网页的跨窗口消息被隔离。无界面浏览器把所有窗口叠放在同一块虚拟屏幕上，被遮住的窗口仍按可见处理，否则 Chrome 会暂缓加载其中的视频。万一窗口仍被判为不可见，观看工具会直接报出这一原因。浏览器在首次观看时启动，不占屏幕和焦点。窗口空闲 10 分钟或回合结束自动关闭，之后需要时重新打开并回到上次位置。没有制作使用 5 分钟后浏览器退出，下次自动启动。站点存储照常写入专属资料目录，网站的登录续期因此得以保留。
- **网站的刷新与上报**　网站在打开测评后自行刷新同一测评页（如 B 站跳到 `/zh-Hans/` 路径）时，被打断的那次观看或试看在刷新后的页面上重做一次。B 站的播放上报和观看心跳由窗口在本机应答、不发往网站，机器观看不计入播放量，也不写入账号的观看历史。网站拒收这类上报时，播放器每秒会重发上千次，堵塞所有窗口共用的连接。
- **声音与字幕**　工坊浏览器整体静音，不外放，也不改播放器自己的音量设置。观看工具不把音频传给会话。没有字幕时，会话只能根据画面和简介理解测评。

可用 `CONTENT_RSI_V4_REVIEW_PROFILE` 指定资料目录，`CONTENT_RSI_V4_REVIEW_CHROME` 指定 Chrome 可执行文件的绝对路径，`CONTENT_RSI_V4_REVIEW_LINGER_MS` 调整浏览器无人使用后退出前的等待时间，`CONTENT_RSI_V4_REVIEW_IDLE_MS` 调整窗口的空闲关闭时间。

## 制作环境

首轮、接入和返修三个制作阶段都用 `codex exec --sandbox danger-full-access` 运行，不设工作区沙箱，也不指定试玩用的浏览器、启动参数或包缓存，怎么试玩由会话自己决定。

- **权限**　会话的命令以当前用户的权限直接运行，可以联网，也能访问本机文件。环境变量只传白名单，不含登录凭据和发布配置。外层说明只写工作目录和边界，末尾是原句「请不要查看当前工作目录以外的文件」。这条边界只靠说明约束，没有系统隔离。
- **首轮上下文**　首轮在仓库和游戏库之外新建的空目录里，只拿到创作提示、测评链接、外层说明和观看工具。所有制作阶段都不加载项目说明和记忆，也不挂 Loopit 工具。原型封存后，原会话才在 `work/` 看到原型副本和 `loopit/` 底座。每款作品各用独立的目录和会话，可以多款并行。
- **原型封存**　首轮结束后不做浏览器验收，也不要求入口文件。工坊先按观看记录确认首轮拿到了测评画面，再把首轮工作区原样复制、计算摘要，存为 `prototype/`。只拒绝没有源文件、含预留的 `loopit/`、含软链接或特殊文件的结果。依赖和缓存目录（如 `node_modules`、`.npm`、`.pnpm-store`）不进封存。
- **盲玩**　盲玩会话不属于制作阶段。它是全新会话，在仓库和游戏库之外的空目录里以 `read-only` 沙箱运行，不带观看工具，只有三个试玩工具：`game_look` 看 390 × 844 竖屏手机上的游戏画面（无声音，可等待或连拍），`game_touch` 用一到两根手指点按、按住或拖动，第二根手指可延后按下，`game_reopen` 重新打开游戏或以清空本机数据的新玩家打开。画面坐标就是触控坐标，触控是真实的触摸事件。游戏由工坊在临时副本上启动，会话拿不到地址和源码。提示词原样使用 `method/prompts/blind.md` 中的「请你从竖屏手机玩家视角试玩这个游戏，给出你的修改建议。」，外层说明只写工具和边界，同样以原句「请不要查看当前工作目录以外的文件」结尾。
- **封面**　封面会话不属于制作阶段，仍在断网的 `workspace-write` 沙箱里绘制。
- **证据**　会话自己的试玩和实测属于自报，签收证据仍来自工坊的验收。

## 制作与公开发布

外层调度由项目 Skill [loopit-make-game](.agents/skills/loopit-make-game/SKILL.md) 封装，可由 Codex 按自然语言自动发现，也可通过 `$loopit-make-game` 调用。它只运行本节和[中断后续作](#中断后续作)的命令并报告结果，不参与制作。

新作和新启动的封面会话默认使用 `gpt-6.3-astra`，推理强度为 `max`。子代理默认沿用所属会话的模型和推理强度。制作会话的配置在建档时固定，后续接入、返修和中断续作都沿用原配置。

- 每次执行 `make` 都会新建一款游戏。再次提交相同链接会生成新编号并重新制作。也可用 `--id game_MMDD_NNNN` 指定未使用的编号。验收失败时由原会话返修一次，仍失败就记录原因并退出。
- 接入回合完成后、首次验收前自动盲玩一次，盲玩会话沿用本作建档时的模型和推理强度。试玩工具把每次交给会话的画面数和触控次数写入 `runs/<运行号>/blind.jsonl`，会话没看到画面或没有触控就停止，提示用 `resume` 重新盲玩。判定只看记录，不看报告措辞。报告存为 `runs/<运行号>/blind.md`，连同试玩会话 ID 发给原制作会话。原会话自主决定是否优化，只改 `loopit/`，可回看测评，答复存为 `reply.md`。之后照常验收、返修和发布，返修后不再盲玩。临时副本上的游戏启动失败时不盲玩，记录原因后照常验收，由验收和返修处理。缺少 pnpm、依赖下载失败等本机问题不占返修，修复后用 `resume` 续作。`status` 的 `blind` 字段列出 `status`（`played` 已盲玩，`skipped` 未能启动）、试玩会话 `thread`、画面与触控次数、原会话是否改动了作品（`changed`）以及报告和答复的路径。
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
- 盲玩中断时由新会话重新试玩，不接回上次的试玩会话，判定只看新会话的记录。原会话处理报告的回合中断时在原会话里续作，已保存的报告不再重玩。盲玩和原会话的处理未完成时 `check` 拒绝复验，请用 `resume`。本版之前建档的作品没有盲玩这一步，续作时也不补做，签收后可以单独盲玩。
- 原型封存、接入复制和验收在本机执行，中断后重跑。返修次数沿用原记录，全程最多一次。首次验收已失败的接着返修，不再加一次。返修后验收仍失败、测评无法观看或首轮结果未能封存的作品不再续作。
- 沿用 `make` 时的发布模式。`--local-only` 的作品续作到本地验收为止。默认模式在验收通过且首个核心操作已证实后按回执核对或续发，已公开的版本不会重复提交。旧版本建档、没有记录模式的作品不自动发布，需要时运行 `publish`。
- 原进程仍在运行、1214 底座已与建档时不同，或验收方法既不是当前方法也不是下文的兼容方法时，都会拒绝续作。`interrupted` 表示手动停止，可直接续作。

### 精简前的制作记录

本版取消了制作沙箱和首轮浏览器验收，首轮改按观看记录判定，验收只保留影响上线的几项。之前建档的作品按下面的规则处理，不需要删除记录或重新 `make`。

- **已签收**　成品、回执、封面和推荐记录不变，照常 `play`、`publish`、`cover` 和 `recommend`。`status` 按签收时的范围列出 `acceptance`，带 `touch` 字段的旧证据仍显示五语首屏、断线回座和双指结果。
- **未签收**　`main` 在 e1c63e5 至 f9ec566 之间建档的作品与当前同用一份 1214 底座。续作和 `check` 改按当前验收核对，事件记录会写明。建档提示词、会话、工作区和返修次数都沿用原记录。更早建档的作品底座不同，仍拒绝续作。
- **首轮中断**　观看记录出现之前就已派发的首轮，续作时照样提供观看工具。续作回合用过观看工具就按记录判定，没用过就沿用旧规则，报告写明无法观看时停止。
- **返修后仍未通过**　按旧验收返修过仍失败的作品不再续作。可运行 `check` 按当前验收复验，不派发返修，通过后不自动发布。

## 单独盲玩

已签收的作品可以单独盲玩，包括本版之前做的作品。会话与工具同制作中的盲玩，改动沿用[同作改版](#沿用原项目改版)，**命令本身不发布**。在主目录运行。

```sh
npm run -s v4 -- blind game_1217_0001
npm run -s v4 -- blind game_1217_0001 --status
```

- **副本**　有在途改版（`editing` 或 `checked`）时盲玩和修改这份副本，否则先按 `revise --plain` 准备普通改版副本。改版正在发布、只有历史档案或缺少原制作会话时拒绝。有在服实验时 `--plain` 会要求声明停止，可先用 `revise --card` 或 `revise --plain --retire` 准备副本，再运行 `blind`。这些检查和官方房间检查工具的查找都在调用模型之前。
- **盲玩与答复**　新会话使用当前默认模型，在副本的临时拷贝上盲玩。报告和试玩会话 ID 发给原制作会话，它按建档时的配置在改版副本里自主决定是否优化，可回看测评。
- **验收**　副本有改动时按 `revise --check` 验收，未通过由原会话返修一次。没有改动时撤销本次准备的副本，沿用的在途副本保持原样。
- **发布**　验收通过后停在 `checked`，结果中的 `next` 给出 `npm run -s revise -- <编号> --publish`，**获得改版发布授权后**才运行。返修后仍未通过时保留副本，可人工修改后 `revise --check`，或用 `revise --cancel` 撤销。
- **记录与续办**　每次盲玩存在 `games/<编号>/blind/<盲玩编号>/`：`blind.md` 报告、`blind.jsonl` 试玩记录、`reply.md` 原会话答复，返修时另有 `repair.md`，结束时写 `done.json`。中断后再次运行同一命令按原记录续办，已保存的报告不再重玩。`--status` 只读最近一次，不加锁也不调用模型。

| `outcome` | 含义 |
| --- | --- |
| `checked` | 原会话做了改动，改版验收通过，等待授权发布 |
| `unchanged` | 原会话看过报告，没有改动 |
| `failed` | 返修后改版验收仍未通过，副本保留 |
| `skipped` | 游戏未能启动，没有盲玩 |
| `abandoned` | 续办前对应的改版已结束或取消，已另起一次 |
| `pending` | 尚未完成，再次运行同一命令续办 |

`checked` 和 `unchanged` 以退出码 0 结束，其余为 1。

## 上线反馈与实验

从[Loopit 作品优化与实验](.agents/skills/loopit-content-iteration/SKILL.md)按当前任务和已有材料进入相应阶段。只做设计或预检时，按[实验卡指引](.agents/skills/loopit-content-iteration/references/04-登记实验.md)处理。项目 Skill 放在 `.agents/skills/loopit-content-iteration`，可由 Codex 自动发现，也可通过 `$loopit-content-iteration` 调用。隔离制作会话第一轮不读此目录，第二轮在 `integrate.md` 末尾收到[首发埋点](.agents/skills/loopit-content-iteration/references/01-首发埋点.md)。修改首发页时同步更新该段，测试会核对内容。

### 查数

`system/feedback.py` 只需要 Python 标准库。采集机器设置 `LOOPIT_READER` 为已授权只读适配器的绝对路径，可用 `LOOPIT_READER_PYTHON` 指定其解释器。读取器从标准输入接收一条 JSON 请求，标准输出只返回一条项目汇总。未配置或无覆盖时报告缺口。`scope` 给采集任务列出正式端已公开且匹配本地签收件的项目及已登记字段，不访问数仓。采集代码、数据和账户配置留在私有环境。

```sh
python3 system/feedback.py doctor
python3 system/feedback.py scope
python3 system/feedback.py data "$GAME" --hours 24
python3 system/feedback.py data "$GAME" --hours 24 --event cycle_complete --field loop_no
```

### 多组、并行实验和复核

[多组示例](.agents/skills/loopit-content-iteration/assets/多组与并行.json)的 `arms` 第一组为对照，`weights` 为相对权重。`parallel` 为同一包内独立分配的实验，每项可设独立窗口，各自调用 `experiment(game, visitStartedAt, id)`，回读时使用 `review ... --id <实验标识>`。有相互影响时先计划组合与交互分析，不能把重叠样本当成独立结果。旧作须按原实现适配。

单项实验通常少于 2,000 人和 14 天，各组合并计算。重要实验确需超出其中一项时，在对应卡的 `budgetException` 写明关键理由、前期数据和出处。按房分组另核人数。参阅[样本估算](.agents/skills/loopit-content-iteration/references/03-设计实验.md)和[卡片示例](.agents/skills/loopit-content-iteration/references/04-登记实验.md)。

数据缺失或异常按[查询与排障](.agents/skills/loopit-content-iteration/references/02-查询数据.md)查因、修复并重读原窗。编号查数和自动纳入核正式端与本地签收件，发布仍检查双端。`data --page 2` 可继续查看低频事件。新增定量字段由运营方在读端与采集端配置同一份私有 `LOOPIT_FIELD_POLICY` JSON，格式为 `{"正式项目 UUID":{"字段名":"int"}}`，可选 `int`、`number`、`bool`。作品清单还须声明事件与元素。私有采集、凭据和作品数据均不进仓。

如果后台任务没有桌面目录读取权限，先将前台 `python3 system/feedback.py scope` 的结果保存到运营方私有目录的 `catalog.json`。在主目录的 `.scratch/collector.json` 写入 `{"catalog":"该文件的绝对路径"}`。标准首发、更新公开后，CLI 会刷新这份项目清单。未配置时不写，更新失败会保留原文件并提示。后台只读取导出的清单，无需读取游戏源码。

持续经营时按[持续优化与排期](.agents/skills/loopit-content-iteration/references/10-持续优化与排期.md)处理。`system/iteration_policy.py` 提供收益换算、分组比例、证据分级与复盘时间判断，使用 `python3 -B system/tests/iteration_policy_test.py` 可离线验算。策略函数不持有账号，不会自行发布。上线和采集由运营方在已获授权的环境执行。

按[唤醒与交接](.agents/skills/loopit-content-iteration/references/09-唤醒与交接.md)设置复核节点。`python3 system/wake.py --card "$CARD" --report "$REPORT"` 默认只预览。只有指定已授权的原会话并启动检查任务才会续接。严禁把提交到作品里的标识自动当作收件人。

### 首发随包实验

未提供实验计划时，普通制作流程不分组。已有首发草稿时，先用 `python3 system/feedback.py plan --first --card "$DRAFT"` 只读检查。要制作本地候选时运行 `npm run -s v4 -- make '<公开测评链接>' --local-only --card "$DRAFT"`。不加 `--local-only` 时沿用原有双端公开流程。需要配置下文的 `LOOPIT_TRIAL_SOURCE`。

首轮原型仍只收到创作要求和链接。第二轮附带实施所需的实验条件。未指定开始时间时，从创建所在整点开始计时，制作与审核用时也计入。首发后使用正式回执绑定 PID 与发布标记。没有实际公开回执时，卡片只用于本地接入，不能据此做线上归因。试玩时一并核对业务事件，详见[上线前统一验收](.agents/skills/loopit-content-iteration/references/05-改版与发布.md)。

### 沿用原项目改版

直接改版使用 `--plain`，无需创建实验卡或新增分组。以问题复现、改动前后对照和必要的回归检查验证修复。仅在确需实验时准备草稿。日常调试先验证影响最大的具体行为。正式验收另行执行。要让原制作会话按盲玩报告改版时用[单独盲玩](#单独盲玩)，它沿用在途副本或准备普通副本，同样只在获授权后发布。

在仓库主目录运行。将草稿写入 `games/<编号>/experiments/<实验标识>/draft.json`，需要保留基线说明时在同目录写 `baseline.md`。验收和复盘写入命令返回的 `feedback`，与生成卡和 `work` 同级，均不纳入公开仓库。

对于仅有 `origin/record.json` 与旧工坊登记或回拉核验记录的旧作，`python3 system/feedback.py identify "$GAME"`、查询与 `plan` 可直接使用原编号。旧作 `--plain` 仅生成普通本地副本，`--card` 额外生成 `src/experiment-plan.ts` 供已有分流接口使用。`--check` 执行原工程测试、构建和标记检查。特殊验收可定义 `check:iteration` 脚本生成同样可验证的产物，真实分支另行试玩。旧档不能调用本入口发布。参阅[旧作适配](.agents/skills/loopit-content-iteration/references/06-旧作与实验埋点.md)。

`$GAME` 为已有作品编号，`$DRAFT` 为作品库外或私有作品档案中的[实验卡示例](.agents/skills/loopit-content-iteration/assets/实验卡.json)。标准底座的实验改版需要 `LOOPIT_TRIAL_SOURCE` 指向运营方提供的分流客户端目录，包含已核接口的 `trial-client.ts` 和 `trial-state.ts`，只复制到私有作品副本。普通更新无需此依赖。草稿预检允许只登记样本计划。生成实验代码前用带时区的截止整点 `endsAt` 或时长 `maxDays` 确定干预期限。`maxUnits` 是分析样本上限，不能跨设备关闭分流。选一条准备命令即可。

```sh
npm run -s revise -- "$GAME" --card "$DRAFT"
npm run -s revise -- "$GAME" --plain
npm run -s revise -- "$GAME" --restore
```

`--card` 生成实验副本，已有标准实验时，新卡须列出继续实施的项目或在 `retire` 声明停止项。重发前核对剩余样本，按新批次分析。普通改版和恢复候选须清理旧开关与调用。`--plain` 从当前成品准备普通改版，`--restore` 取上一次切换前的副本。只在返回的 `work` 中修改，核实当前账号、双端和原版。`--check` 用现有工坊复验，实验需在构建产物里找到对应批次。`--status` 仅读改版状态。`--cancel` 在提交前撤销本次准备，保留材料。不要改 `current`、回执或封面。

```sh
npm run -s revise -- "$GAME" --check
npm run -s revise -- "$GAME" --status
```

标准实验改版若在提交前错过起点，用 `npm run -s revise -- "$GAME" --reschedule "$START"` 将最早窗口平移到新的带时区整点，保留工作副本，重新执行 `--check`。同一标识跨已发布批次累计人数和天数。普通改版或回退遇到进行中的实验时用 `--retire <逗号分隔的标识>` 明确停止。仅自动首操无法核实时，实际试玩后随 `--check` 指定 `--core-evidence <操作与证据位置>`。首发窗口全部过期，确认已回到对照后可明确 `publish <编号> --expired-control` 发布原体验。

`--restore-from <改版编号>` 可准备指定改版之前的已核源码，仅支持留有完成记录的改版。

**下列发布命令实际写入原测试和正式项目。** 使用独立候选，提交前核对原任务，测试端确认公开后才进入正式端。中断时先核原任务，按[换版指引](.agents/skills/loopit-content-iteration/references/05-改版与发布.md)续办，不能重跑 `make`。两端确认后切换 `current`，保留原件。发布回执、制品标记和真实玩家收到干预须分别核对。

```sh
npm run -s revise -- "$GAME" --publish
```

同一作品的历史实验使用 `python3 system/feedback.py history "$GAME" --id "$ID"` 按需查找。程序返回每次生成卡的批次、版本和可访问的材料路径。基线与提案依据写在卡内，代码差量和画面留在该轮 `evidence/`。按 `project + id + epoch` 区分不同批次，另核发布标记。

发布后使用返回的 `card` 路径作为 `$CARD`，`$UNTIL` 是 UTC+8 右开整点。运行 `python3 system/feedback.py review "$GAME" --card "$CARD" --until "$UNTIL"`。默认从登记起点累计，局部窗口不能自动判效。只对符合[复盘条件](.agents/skills/loopit-content-iteration/references/07-复盘与决策.md)的按人独立随机二项指标追加 `--assess`。复盘不会自动发布、回滚或调流。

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

只有项目号时，直接用 `--pid`，无需本地作品档案。将下方示例换成实际 PID。

```sh
npm run -s v4 -- recommend --pid 00000000-0000-0000-0000-000000000001
npm run -s v4 -- recommend --pid 00000000-0000-0000-0000-000000000001 --status
npm run -s v4 -- recommend --pid 00000000-0000-0000-0000-000000000001 --vv 500 --apply
```

**`--apply` 会改真实推荐名单**，获准后再执行。新项目放到名单首位，其他项目的顺序和额度不变。已有项目不会被置顶、补量或改额。结果未确认时用原来的编号或 PID 加 `--status` 核对。

- 按编号时，项目号取自本作 `releases/prod.json`，联网时核对正式账号和构建。回执按发布保存在作品的 `recommendations/<releaseId>.json`。
- 按 PID 时，离线预检只检查 UUID 和额度。查询或申请时从已启用的正式号中查找项目，核对线上版本。回执按构建保存在 `games/.recommendations/<PID>/<构建号>.json`。

两种方式都会核对公开和审核状态，拦截测试项目。每份回执记录一次申请的处理结果。

| 状态 | 含义 |
| --- | --- |
| `synced` | 已写入并回读核对整张名单。再次申请直接返回原结果 |
| `already_present` | 名单中已有相同额度，本次没有新增投放 |
| `not_submitted` | 写入前失败，或名单版本已被其他会话更新。未写入，可重新申请 |
| `pending` / `unknown` | 结果未确认，禁止重发。先 `--status`：名单版本已变且整张名单与计划一致时补记 `synced`，否则保留记录，人工核实 |

查询结果中的 `currentVv` 是名单当前的配置量，`null` 表示不在名单中。名单同步不代表实际曝光，曝光需从数据端另查。

推荐沿用本机 `explore_pid_queue.py` 和它自己的登录配置，保留原工具的测试项目检查、写锁、写入前备份和版本核对。需要 Python 3。工具默认位于 `.Content_RSI_v4/tools/explore_pid_queue.py`（本机链接，不进 Git），也可用 `CONTENT_RSI_V4_EXPLORE_TOOL` 指定绝对路径。配置默认由工具决定，可用 `CONTENT_RSI_V4_EXPLORE_CONFIG` 指定绝对路径。正式账号与发布相同。HTTP 401、403（含 Cloudflare 1010）和 429 只报归类后的原因，不输出原始响应或凭据。

## 文件与账号

`method/prompts/` 存两轮制作提示词、盲玩提示词和封面提示词，`method/foundation/1214/` 是完整底座。每款作品都在 `games/<编号>/`，原型在 `prototype/`，工作副本在 `work/`，签收源码在 `current/`，回执和封面在 `releases/`。制作中的盲玩报告在 `runs/<运行号>/`，单独盲玩在 `blind/`。游戏库不进 Git，请单独备份。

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
3. 接入完成后、首次验收前盲玩一次。全新会话只拿盲玩提示词和试玩工具，看不到测评、源码和本作记录。报告和试玩会话 ID 交原会话，它自行决定是否优化。

两轮提示词和盲玩提示词按原文发送，续作只在原文前加续作说明。盲玩提示词在建档时随方法记录固定，方法记录里没有它的作品不盲玩。外层会话说明只写工作目录和边界，以原句「请不要查看当前工作目录以外的文件」结尾。改动流程时补上对应测试，把操作细节写在 README 的相应章节。命令、选项或报告字段有变时同步更新 [loopit-make-game](.agents/skills/loopit-make-game/SKILL.md)，测试会核对其中的命令。`AGENTS.md` 只保留目录分工和调度边界。

`check.ts`、`foundation.ts`、`runtime.ts`、`touch.ts` 和 `roomCheck.ts` 的内容决定验收方法摘要，改动后在制作品会拒绝续作。新验收能覆盖旧验收时，把 `main` 上旧方法的摘要加入 `ledger.ts` 的兼容名单，并补续作测试。

## 开发验证

产线和提示词基于 [71ede4e](https://github.com/seedleap/Content_RSI_v3/commit/71ede4e4c923e4f1922b84c209b5a205077476c0) 整理，1214 底座同步自 [923f88a](https://github.com/seedleap/Content_RSI_v3/tree/923f88a266ef4c0419889c773cf45281f9ccbd15/method/foundation)。检出本仓库即可安装。制作新作无需原仓库或旧游戏库。实验改版额外依赖上文的分流客户端，查数需要私有适配器。

在开发目录运行以下命令。测试只用临时游戏库和模拟账号，不做真实制作、上传或公开发布。

```sh
npm run build
npm test
npm run test:workflow
```

`npm test` 的观看测试用临时资料目录启动工坊浏览器，打开本机 HTTPS 测评页，覆盖并行观看、四个窗口叠放仍可见、页面自行刷新后重做、播放上报本机应答、试看、登录交接和找不到 Chrome，不使用你的日常浏览器或真实登录。CLI 测试由替身应答试看。盲玩试玩工具测试启动真实的工具进程和无界面 Chrome，打开本机记录触摸事件的页面，核对截图尺寸、单指点按与拖动、双指先后按下和松开、重新打开与新玩家。盲玩流程和单独盲玩用替身会话、替身游戏启动和替身验收。

`npm run test:workflow` 使用临时游戏库、真实底座、Chrome 和本机联机房间，核对每个制作回合都在无沙箱下带观看工具、首轮观看记录有画面。接入后替身盲玩会话按参数启动真实的试玩工具，看画面并触控临时副本上的真实游戏，报告交原会话处理。再走完首次验收恢复底座文件、双端同房、首个核心操作未证实后返修、复验回放通过的流程，再截取实机画面。底座样例另外检查首次匹配失败可练习、联网后入座和短断网回原房，还会断网 23.6 秒，等待保座期结束，验证恢复联网后自动进入新房间且提示消失。官方房间检查、模型绘制封面与双号发布使用测试替身，不会公开游戏。`CONTENT_RSI_V4_TEST_COVER=1 npm test` 另外用 Chrome 核对封面转换和本机截图。推荐测试使用假的 Loopit 和 `explore_pid_queue.py`，不会访问真实名单。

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
