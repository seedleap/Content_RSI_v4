---
name: loopit-select-topics
description: 为 V4 产线找选题。自主搜索海外短视频，整理进本机的选题表供用户抽查。用户指定后，把选中的视频备进素材库并回填。用户说找选题、做选题、补一批候选、换方向再找、查看或调整选题表、给某几条选题备视频时使用。不做游戏，不发布。只有链接要下载、不涉及选题表时用 loopit-download-material。
---

# 选题

只维护一份选题表，分两步。**找完候选就停下，等用户抽查和指定，再备视频。备好也停下，不启动制作，不加入队列。**

用户当次说的优先于下面的默认口径。要长期改，就改这一份 Skill 并按仓库开发约定合入。

## 默认口径

- **条数**　第一批 60 条，之后按用户说的来。
- **比例**　素材类型按游戏 70%、非游戏 30%。主要内容是电子游戏的游玩画面就算游戏，录屏、解说、试玩和游戏广告都算，其余都是非游戏。`素材类型` 只标原视频来源，与目标玩法 `play_type_l0` 互相独立。
- **游戏筛选**　看实际游玩画面，不选 2D 游戏。遇到 2D 游戏或无法判断时，换一条游戏视频补足，不计入非游戏。非游戏素材不受此限。
- **时长**　优先原视频全长 20–120 秒的。特别合适的可以超出，如实填时长。
- **平台**　优先海外，不看国内平台。
- **分布**　要多样、新鲜。结合 Loopit 近期热点和美国中小学生喜欢的 IP、梗找灵感，也保留自由探索。同一批里别扎堆在同一种玩法、同一个题材或同一个账号。
- **时间**　不限发布时间，能查到就标上。
- **播放和点赞**　能取到就填，只作参考，不按它排序或淘汰。

不打分，不查重相似内容，不和已有素材比对，不看已有作品，不设审核流程。

## 分类词典

本机选题分类对齐 Loopit 线上正式对象标签，3 张英文词典 CSV 随仓库维护在 `taxonomy/`（基线 `seedleap/leap_server@aa0b4291`）：

- [play_type_v3.csv](taxonomy/play_type_v3.csv)　玩法四级白名单（3 L0 / 20 L1 / 84 L2 / 293 L3，共 397 条路径），选题表填 `l0_name`–`l3_name`；落不到具体 L3 时填 `Unknown`（留空尾部层级时脚本自动补 `Unknown` 并校验）。
- [content_theme.csv](taxonomy/content_theme.csv)　题材四级白名单（7 L0 / 26 L1 / 116 L2 / 138 L3，共 288 条路径），选题表填 `l0`–`l3`；同名 L3 可能挂在不同父类下，须按完整四级路径核对；落不到更细层级时填 `unknow`（与线上拼写一致，留空尾部层级时脚本自动补 `unknow` 并校验）。
- [vibe.csv](taxonomy/vibe.csv)　氛围固定词表（22 个英文词，不含 `satisfying`）。`vibe_primary` 填 0–1 个，`vibe_secondary` 填 0–2 个（用 `; ` 隔开）；无主氛围时副氛围须留空。
- `theme_ip` 为开放词表，无固定词典：有明确可确认 IP 时填英文标准名（多个用 `; ` 隔开），原创、泛动物或泛职业留空。

## 选题表

在主目录的 `选题/选题库.csv`，只留本机，不进 Git。用户可以用表格软件直接改，你也可以直接改。

| 列 | 填什么 |
| --- | --- |
| 编号 | `T0001` 起，脚本自动编，编好不改 |
| 采集日期、批次 | 脚本默认都填当天，批次可以另起名字 |
| 链接、标题、平台 | 单条视频的链接和原标题 |
| 素材类型 | `游戏` 或 `非游戏`（只标原视频来源） |
| play_type_l0、play_type_l1、play_type_l2、play_type_l3 | 对照 `taxonomy/play_type_v3.csv` 的英文 `l0_name`–`l3_name`，填到 L3（无具体叶子填 `Unknown`） |
| theme_l0、theme_l1、theme_l2、theme_l3 | 对照 `taxonomy/content_theme.csv` 的英文 `l0`–`l3`，填到 L3（无更细层级填 `unknow`） |
| theme_ip | 有明确可确认 IP 时填英文标准名，原创或无 IP 留空 |
| vibe_primary、vibe_secondary | 对照 `taxonomy/vibe.csv` 英文词；主氛围 0–1 个，副氛围 0–2 个用 `; ` 隔开 |
| 看点 | 一句话说清核心玩法或看点，拿不准的地方也写在这里 |
| 时长 | 秒 |
| 发布时间、播放量、点赞量 | 采集当天看到的，日期写成 `2026-12-28`，数字写全，不写 1.2M |
| 素材编号 | 备视频时回填 |
| 状态 | `候选`、`备视频中`、`已备好`、`拿不到`，用户也可以写自己的，如 `选中`、`不要` |

- **以表里现有的表头为准。** 用户加了列、删了列或换了顺序，照着填，不改回去。
- 用户要调整时直接改表，不改用户没提到的行和格子。
- 写表前，如果用户正用表格软件开着它，请用户先保存并关闭，以免互相覆盖。

## 找候选

1. **搜索**　用你自己的网页搜索和浏览工具，不另写采集程序。多换平台、语言和说法。搜到的汇总页、标签页不能当候选，要找到里面的单条视频。用户给的调研和表格只当线索，先看日期，旧结论用现在的搜索结果重新确认。
2. **核对与分类**　每条都要确认链接能打开、就是这条视频，时长、发布时间和播放点赞以页面显示的为准。**查不到就留空，不估，不拿汇总页的日期顶替。** 分类严格对照 `taxonomy/` 下 3 张 CSV 填写英文原值（玩法和题材拆到 L3，`看点` 一句话写清核心机制或吸引点）。下面两条公开可读，不用登录，偶尔读不到就再试一次：
   - TikTok 的单条链接或账号页，依次是链接、标题、秒数、发布日期、播放和点赞：`yt-dlp --ignore-config --flat-playlist --playlist-end 20 --print '%(webpage_url)s | %(title)s | %(duration)s | %(upload_date)s | %(view_count)s | %(like_count)s' '<链接>'`
   - YouTube Shorts，地址要写成 `shorts/<视频编号>`，写成 `watch?v=` 读不到。`PT0M23S` 是 23 秒，`WatchAction` 是播放，`LikeAction` 是点赞：`curl -sL --max-time 30 'https://www.youtube.com/shorts/<视频编号>' | grep -oE '"(name|duration|datePublished)" content="[^"]*"|(Like|Watch)Action"><meta itemprop="userInteractionCount" content="[0-9]+'`
   - 其他平台看页面。遇到登录或验证就换别的公开来源，不导入 cookies，不绕过限制。
3. **入表**　把候选写成 JSON 数组，存在临时目录，每条的键就是列名，在主目录运行下面的命令。脚本会按 `taxonomy/` 校验 `素材类型`、`play_type_l0`–`play_type_l3`、`theme_l0`–`theme_l3` 和 `vibe_primary` / `vibe_secondary`。`skipped` 是表里已有的同一条链接，`rejected` 是链接不可用或分类不在词典里的条目，修正或补找顶上。`newColumns` 是这次新增的列，不是有意加的就改回来。

   ```sh
   node --experimental-strip-types --no-warnings .agents/skills/loopit-select-topics/scripts/topics.ts add '<候选.json>'
   ```

4. **报告**　给出表的完整路径，说明本批编号范围、条数、游戏和非游戏素材各几条、时长超出 20–120 秒的有几条、哪些数据没取到。凑不够就交实际找到的，不拿不合适的充数。请用户抽查，说出要备视频的编号，或在状态列写 `选中`。

## 备视频

只做用户指定的。用户说备“选中”的，就读表取出对应编号。在主目录放到后台运行，不设短超时：

```sh
node --experimental-strip-types --no-warnings .agents/skills/loopit-select-topics/scripts/topics.ts prepare T0003 T0010
```

它把链接加入现有素材库，取到视频后回填 `素材编号` 和 `状态`，时长空着的一并补上。中途停下就再运行同一条命令，会接着做。

完成后读 `items`，报告几条已备好、几条拿不到和各自的 `problem`，并给出素材库 `page` 的完整路径。拿不到的按 [loopit-download-material](../loopit-download-material/SKILL.md) 的“拿不到时”处理，重新排队后再运行一次 `prepare`。

用户之后另外要求制作时，把 `素材编号` 交给 [loopit-make-game](../loopit-make-game/SKILL.md)。
