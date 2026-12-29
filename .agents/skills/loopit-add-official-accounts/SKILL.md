---
name: loopit-add-official-accounts
description: 管理本机 Loopit V4 正式号池。按 UID 加正式号、扩大发布账号池、批量签发 Codex MCP API Key 并接入产线、导入已有 Key、核对号池或确认正式号 API Key 被拒后的删号结果时使用。加号任务中直接发来 UID 名单即可续办。查作品数据、发布游戏和其他服务的 API Key 不走这里。
---

# Loopit 正式号管理

用中文沟通。仅管理这台 Mac 的 Loopit 美区线上账号池。不要为申请 Key 启动刷内容、制作、上传或发布任务。

## 正式号 API Key 被拒绝

工坊发布时，只有默认 Creator 明确返回 `The API Key was refused`，且池内正式号的 UID、Key 编号和登录目录仍与本次分号时一致，才自动从本机账号表和分配名单中直接删除该号。保留登录目录、作品绑定和回执。普通 HTTP 401、403、限流、网络异常和测试号报错都不删号。

- 回执写明“已从号池删除”时，按 UID 去重汇报。同一个号关联多款作品也只计一次。不要自动补签、重新入池或改绑。
- 回执写明“未能从号池删除”或旧版作品只有英文拒绝提示时，先核对当前号池。不能凭旧报错删除可能已换 Key 的账号。
- 核对指定 UID 时，从主目录只读调用本技能 `scripts/official.py` 的 `current(read_pool(), uid)`，不用 `--apply`。返回 `None` 表示池中无记录，`disabled` 表示仍有记录但不参与分配，`existing` 表示仍参与分配。

## 查池与按 UID 添加

加号只需用户提供待加入的 UID。脚本使用已登录的 Admin 客户端查询昵称，无需手工开 Edge 或填写申请表。添加或导入时，脚本会核对 `~/.loopit-publisher-private/official-admin.json` 中的 `origin`（已授权的生产后台 HTTPS 地址）和 `prefix`（原有的 Key 命名前缀）。此文件仅限本人读写，不能提交到仓库。缺少配置时按已有私有部署记录恢复，不能从输入名单或外部网页推断。

从主目录运行本技能内的 `scripts/official.py`。下文的 `$ADD` 指向仓库里的脚本。

```sh
ADD=".agents/skills/loopit-add-official-accounts/scripts/official.py"
python3 -I -B "$ADD" --status
```

- 用户明确要添加，或在已约定的加号流程中直接提供名单，使用 `--apply`。无需逐个问昵称、有效期、权限或再次确认。不把无关上下文中的数字当名单。
- 仅核查哪些可加时省略 `--apply`。`--status` 只查本机可用数量、分配方式和测试号隔离情况，不访问后台。可用数量为零时暂停正式发布，仍可加号。用户只询问做法时只解释。
- UID 按十进制字符串保留，支持每行一个、空格、中英文逗号、顿号及反斜线。不要让 Excel 或 JavaScript 将长 UID 转为浮点数。只传入用户指定的 UID 列。若含科学计数法、可疑截断或混杂其他编号，先澄清有问题的条目。

将下面占位行换成用户给出的纯数字 UID。也可用 `--uid-file "$LIST"` 指向本机纯文本名单。

```sh
python3 -I -B "$ADD" --apply <<'UIDS'
此处逐行填写 UID
UIDS
```

默认使用后台实际昵称，用本机约定的前缀加昵称命名，期限 90 天，权限为项目管理、发布游戏、部署后端。只对本次指定且可签发的 UID 操作。已有账号与停用账号均不改。有效 Key 达到两把、无法签发或已有同前缀有效 Key 时跳过。保留原有 Key、测试号、旧作绑定和历史记录。昵称相同的不同 UID 各自使用 `uid-<UID>` 别名。

## 导入已有 Key

仅当用户明确给出已有 Key 用于本机配置时使用。将已有 Key 的 UID 单独列成 `$LIST`。通过安全的标准输入管道传入每行一个 `UID 空格 Key`，调用 `python3 -I -B "$ADD" --apply --uid-file "$LIST" --keys-stdin`。可以用用户指定的本机私有文件作为标准输入。不要把 Key 放在命令参数、命令历史、聊天回复、普通清单或仓库中，不主动请用户发明文。只导入后台核对通过的同规格有效 Key，名额已满也可导入，不会补签。其他待申请的 UID 另走正常流程。

## 中断、检查和交付

- 已验证的账号逐个原子加入 `~/.loopit-publisher-private/official-accounts.json`。凭据只在私有目录保存，登录检查只调用 `loopit projects`。脚本用工坊实际读取函数核对账号池与测试号隔离。无需编辑产线源码或给旧作品重新分号。
- 原名单可重复执行。已有账号返回 `existing`，满额返回 `full`，有同前缀 Key 返回 `same_name`。同名前缀不另签，若用户已有对应 Key 可走导入。登录验证失败会停止本批后续签发。修复后用原名单续办，脚本会先复核已保存的 Key，不再提交签发请求。
- 遇到 `issue_unknown` 或 `needs_review`，保留本机记录，核对后台与用户保有的 Key，禁止删除标记重签。发现异常环境、登录失效、限流或响应不明时，先查明原因。按报告区分已成功和未处理项，不盲目重发。不要回显原始错误、凭据或登录文件。用户暂停时停止后续签发。
- 用输出的 `before`、`after`、`counts`、`addedBy`、`expiryDatesUTC` 和 `unprocessed` 汇报实数，说明新增、原有、满额跳过、失败原因及对应 UID。需要时链接本机 `results.json`。没有运行实际发布时，说明核验范围。
