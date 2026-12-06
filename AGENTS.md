## Agent skills

### Git on this Windows host

本机 Git 写操作使用 Codex 内置 Git，可通过 PowerShell 的 Get-Command git -All 查找路径含 dependencies\native\git\cmd\git.exe 的可执行文件。已验证版本为 2.56.0.windows.4。根目录 commit-project.cmd 按此规则选择 Git。该选择修复了系统默认 Git 创建 .git/index.lock 时失败的本项目提交流程。

### Issue tracker

规格书和任务采用本地 Markdown。创建、读取或更新任务前，阅读 docs/agents/issue-tracker.md。

### Triage labels

任务使用默认状态标签。分诊或变更任务状态前，阅读 docs/agents/triage-labels.md。

### Domain docs

采用单一领域文档结构。探索代码或开展领域设计前，阅读 docs/agents/domain.md。
