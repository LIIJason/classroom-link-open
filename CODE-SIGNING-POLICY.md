# Code signing policy

当前开源版 Windows 学生端和安装包未进行 Authenticode 签名。请从 [GitHub Releases](https://github.com/LIIJason/classroom-link-open/releases) 下载安装包并核对 SHA-256。校验值用于检查文件完整性，无法确认发布者身份。

## 维护职责

拟由仓库所有者 [LIIJason](https://github.com/LIIJason) 担任提交者、外部贡献审查者和签名请求批准者。启用签名时，以正式公布的角色名单为准。参与上述工作的维护者在 GitHub 和 SignPath 使用多因素认证，外部贡献经审查方可合并，每次正式签名经人工批准。

## 产物来源

正式签名拟使用由公开源码确定的 GitHub Actions Windows 构建。签名范围包括本项目自有的学生端主程序、防火墙助手和 Windows 安装器，实际范围以获批的 SignPath 配置为准。上游依赖的现有签名由各自发布者负责。

## 隐私说明

了解软件接入、账号数据及媒体传输，请阅读[隐私说明](PRIVACY.md)。
