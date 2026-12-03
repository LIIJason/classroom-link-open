# 本地任务跟踪

规格书和任务保存在 .scratch/ 下。

- 每个功能使用 .scratch/<feature-slug>/ 目录。
- 规格书保存为 spec.md。
- 开发任务分别保存为 issues/<NN>-<slug>.md，从 01 编号。
- 每个任务文件顶部使用 Status: 记录状态，取值见 triage-labels.md。
- State: open 或 closed 记录任务是否完成，与分诊状态分别维护。未写 State 的任务按 open 处理，阻塞任务 State 为 closed 后解除依赖。
- 任务之间的阻塞关系使用 Blocked by: 记录。
- 评论和讨论追加到任务文件的 Comments 标题下。

技能要求“发布到任务跟踪系统”时，在上述目录创建文件。
技能要求“获取任务”时，读取指定任务文件。
