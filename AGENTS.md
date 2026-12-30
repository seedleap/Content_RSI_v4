# Content_RSI_v4

用中文沟通。主目录（`git worktree list` 第一项）固定在 `main`，真实作品的命令都在主目录根路径执行。

## Skill 入口

- Claude 当前会话直接创作、用提示词或已有原型接底座、同步独立作品或明确指定 /loopit-create 时，用 [loopit-create](method/loopit-create/SKILL.md)。独立作品与工坊档案分开。
- 工坊制作新作、仅本地试玩、讲制作计划、按原编号续办或开关局域网进度看板时，先读 [loopit-make-game](.agents/skills/loopit-make-game/SKILL.md)。
- 找选题、查看或调整选题表、给选中的选题备视频时，用 [loopit-select-topics](.agents/skills/loopit-select-topics/SKILL.md)。
- 只下载视频素材、不做游戏时，用 [loopit-download-material](.agents/skills/loopit-download-material/SKILL.md)。
- 埋点、查数与缺数诊断、体验优化、提案、同作改版、实验和复盘：先读 [loopit-content-iteration](.agents/skills/loopit-content-iteration/SKILL.md)。
- 按 UID 添加正式号、导入已有 Key、核对账号池或确认正式号 API Key 被拒后的删号结果时，用 [loopit-add-official-accounts](.agents/skills/loopit-add-official-accounts/SKILL.md)。
- 检查更新、升级 Creator，或让底座跟进 RoomKit、Dock 和 Lego 新版时，用 [loopit-update-base](.agents/skills/loopit-update-base/SKILL.md)。
- 查看 SeedLeap 仓库、核对 Loopit 平台实现或上游变更时，用 [seedleap-repos](.agents/skills/seedleap-repos/SKILL.md) 只读查阅。首轮创作不查阅、不注入。

## 边界

- 工坊外层只调度制作，不看测评，不读登录凭据或 `method/`，不改作品或接管返修。
- 外层调用 Claude 时只当传话筒，提示简短宽松，原样转交用户的话和材料，原文转回 Claude 的问题和答复，后续沿用原会话，不自行提问、加要求或接手排查、开发、验收和合入。这条只约束外层派活，游戏的制作、接入和返修按当轮提示与接入说明进行，自测照常。
- 中断按原编号续办，不重跑 `make`，不删除作品记录、回执或绑定。

## 仓库开发

- 开发任务默认在测试通过后提 PR、合入 GitHub `main`、同步主目录并验证本地生效，无需逐步确认，若用户要求只出方案或先对齐需求，则按需提问，等用户确认后再开发。
- 每个开发任务使用独立 Git worktree，见[开发约定](README.md#开发约定)。禁止在主目录切分支、变基或解决冲突。
- 测试只用临时库和模拟账号，不做真实制作、上传或发布。作品源码、回执和账号资料不进 Git。
