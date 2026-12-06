## Agent skills

### Git on this Windows host

本机 Git 写操作使用 Codex 内置 Git，可通过 PowerShell 的 Get-Command git -All 查找路径含 dependencies\native\git\cmd\git.exe 的可执行文件。已验证版本为 2.56.0.windows.4。根目录 commit-project.cmd 按此规则选择 Git。该选择修复了系统默认 Git 创建 .git/index.lock 时失败的本项目提交流程。

### 推送前的隐私检查

- 每次推送前，核对实际目标仓库、分支或标签，并逐个检查即将公开或发送的新增提交。首次发布新分支或标签时，检查远端还未包含的可达历史。
- 检查源码、配置、测试数据、截图和其他附件，也检查提交的作者与提交者信息。留意真实姓名、邮箱、电话、学校或学生资料、本机路径、私有服务器地址、测试链接、令牌和密钥。
- 遇到疑似隐私或凭据时暂停推送，向用户说明位置和类别，避免回显原值。清理后重新检查即将推送的提交，确认通过再推送。测试日志、配置和设备数据留在被 Git 忽略的目录。

### Issue tracker

规格书和任务采用本地 Markdown。创建、读取或更新任务前，阅读 docs/agents/issue-tracker.md。

### Triage labels

任务使用默认状态标签。分诊或变更任务状态前，阅读 docs/agents/triage-labels.md。

### Domain docs

采用单一领域文档结构。探索代码或开展领域设计前，阅读 docs/agents/domain.md。
