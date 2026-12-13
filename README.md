# 教室连接

教室连接是一套面向学校的实时观看、班级通知和双向通话工具。老师在手机或电脑网页操作，教室的 Windows 一体机运行学生端。

源码采用 [Apache-2.0 许可证](LICENSE)。安装、使用和改进建议可在本项目 GitHub 仓库的 Issues 提交。

安全漏洞请通过私密渠道报告。[安全政策与联系方式](SECURITY.md)

## 使用过程

老师默认用用户名、密码和确认密码注册，无需填写姓名或学校。平台启用按需人机验证后，短时间多次尝试注册时按页面提示完成验证。开放邮箱注册的平台也可使用邮箱和 6 位验证码。登录后可在「账号安全」绑定验证邮箱，用于邮箱登录、找回密码及接收换绑提醒。

<img src="public/guide-assets/guide-register-username.png" alt="老师注册页的用户名、密码和确认密码" width="340">

班级由一体机扫码发起，现场确认后创建或绑定。平台首页和老师工作台均提供图解「使用指南」。平台管理员登录后台后可打开「平台管理指南」。

### 1. 在教室一体机生成绑定二维码

由负责部署的人阅读并确认安装授权。打开学生端，设置平台地址，填写本机名称并生成二维码。[下载 Windows x64 学生端和查看发布说明](https://github.com/LIIJason/classroom-link-open/releases/latest)。此安装包未进行 Windows 代码签名。

### 2. 老师扫码，一体机确认

老师用手机扫一体机上 5 分钟内有效的绑定二维码并登录，可新建班级或选择自己负责的班级。一体机核对账号和班名后点「确认绑定」。班主任可在网页的「管理班级」生成 10 分钟内有效的邀请二维码，请科任老师扫码提交申请，再进行审批。班主任可作废邀请二维码，已批准的授权会保留。班级移交可按完整邮箱或用户名核对接任人，核对结果和审批列表会显示脱敏邮箱。

### 3. 观看教室画面和收听声音

进入班级后，在画面上方切换「屏幕」或「摄像头」。展开画面下方的「观看设置」，可调整画质、开启系统声音或教室麦克风。开启教室麦克风后可以选择输入来源。保存当前画面时，点视频下方的「保存观看截图」。

<img src="public/guide-assets/teacher-watch.png" alt="班级观看页的画面来源、通话入口和观看设置" width="1000">

### 4. 发送班级通知

在「班级通知」里发送弹幕、录制语音消息或选择 PNG/JPG 截图。语音可先试听。截图可取消重选，显示时长默认「手动关闭」，也可设为定时关闭。发送成功后，图片会直接显示在一体机上。用「本次发送」查看接收或播放结果。

<img src="public/guide-assets/readme-screenshot-preview.png" alt="发送截图前预览图片并设置显示时长" width="340">

### 5. 与教室通话

新建班级默认开启班级通话。班主任或获授权的老师可在班级观看页点「语音通话」或「视频通话」，教室端自动接通。用画面下方的图标控制自己的麦克风、摄像头和挂断。

语音通话期间原来的教室画面继续播放。视频通话直连且教室屏幕出画后，右下角出现可拖动、可交换的小窗。中继时只显示通话画面。

<img src="public/guide-assets/teacher-video-call.png" alt="手机端直连视频通话，右下角显示教室屏幕小窗" width="360">

### 6. 解绑、换机和恢复班级

保留班级和科任老师授权时，在设备名称旁点「解除一体机绑定」，再用原设备或新设备扫码，选择这个已有班级。正式卸载后重装也需要重新扫码，直接覆盖安装会沿用绑定。

需要撤销本班设备和老师授权时，打开「管理班级 → 班级设置」，点「删除班级」并输入完整班级名确认。可在 30 天内从「我的班级 → 已删除班级」恢复班级，之后重新扫码绑定和授权老师。

<img src="public/guide-assets/guide-unbind-classroom.png" alt="解绑确认框显示班级和一体机名称" width="330"> <img src="public/guide-assets/guide-delete-classroom.png" alt="删除确认框要求核对人数并输入班级名称" width="330">

## 本地运行

使用 Node.js 24，首次安装依赖后下载 Electron 运行时。

```powershell
pnpm install --frozen-lockfile
node node_modules/electron/install.js
$env:ADMIN_USERNAME = 'platform-admin'
$env:ADMIN_PASSWORD = '请替换为至少8个字符的独立密码'
pnpm start
```

在浏览器打开 http://127.0.0.1:3000。老师可以从首页注册。首次启动创建平台账号，后续启动沿用数据库中的账号。服务器默认仅监听本机，数据默认保存在 `.data/first/classroom.sqlite`。本版从空库初始化。已有旧版数据时，请使用新的数据库路径和配套学生端，重新注册老师账号并扫码绑定。安装包版本号为 `0.2.28`，已安装 `0.4.x` 的学生端无法通过现有自动更新机制降号安装。

平台账号用于运维。老师登录后进入「我的班级」。

平台管理指南和配图可由部署者从私有资料目录加载。使用 Docker Compose 时，请把指南文件放在 `.data/platform-guide/`。直接运行服务时，通过 `CLASSROOM_PLATFORM_GUIDE_DIR` 指定相应目录。后台会在校验平台管理员身份后提供指南。

```powershell
$env:CLASSROOM_SERVER = 'http://127.0.0.1:3000'
pnpm student
```

源码默认不预设平台地址。可在学生端展开「平台地址设置」保存地址。生成测试二维码，用测试老师账号扫码并在一体机确认。设备上线后验证观看、弹幕和语音。部署到其他机器时，使用客户端可访问的 HTTPS 地址。

设备凭据由 Windows 安全存储加密后保存在当前 Windows 用户的应用数据目录。正式安装包会设置当前用户进入 Windows 后自动运行。正常卸载并重装后需要重新扫码绑定，原平台地址会保留。直接覆盖安装和自动更新继续沿用绑定。关闭已绑定学生端的窗口会收起到托盘。需要退出时，在托盘打开「管理员管理」，验证班主任身份后点「授权退出学生端」。

```powershell
pnpm build:student
```

统一安装包输出到 student/release。当前构建为 x64，尚未配置发布者代码签名证书。

## 管理员登录安全

数据库只允许一个平台管理员。首次启动通过 `ADMIN_USERNAME` 和 `ADMIN_PASSWORD` 初始化该账号。已有账号继续沿用，绑定验证邮箱后可用邮箱登录，创建平台账号时设置的用户名也可登录。平台无公开管理员注册入口。

管理员使用已验证邮箱或用户名及密码登录，现有普通老师登录流程相同。密码至少 8 个字符。账号安全页保留邮箱验证，验证码仅用于验证邮箱，登录不要求手机动态码。

连续登录失败按账号（5次）和来源（20次）分别限制15分钟，状态存于数据库，重启不会解除。学生端管理仍签发一分钟、仅限本设备的操作授权，并检查班主任身份。

服务端用数据库同目录的 `email-verification.key` 保护邮件验证码。自动备份会保存该文件，恢复时应配套恢复数据库和密钥。

构建依赖minimatch 7–10版本已通过pnpm-workspace.yaml覆盖到11.0.10；旧3/5版本保留其原API。Docker构建复制该配置并使用冻结锁文件，避免构建与本地依赖配置不一致。

## 班级权限与平台运维

老师可以在「账号安全」验证邮箱并使用邮件找回密码。启用邮箱注册后，注册需要通过邮箱验证。一次密码重置链接有效 30 分钟，成功后会注销原有会话。

班主任可以在「管理班级」审批加入、撤销科任老师授权、设置媒体共享，并按账号邀请下一任班主任。新建班级默认允许获授权的老师发起通话，班主任可在「媒体共享」关闭。移交时可选择是否保留科任老师授权。

平台管理员负责设备诊断、版本发布、服务器保护、平台公告及审计。平台管理员账号没有课堂观看权限。公告只在网页展示。「老师账号」支持搜索、封禁和解除封禁，也可在封禁时撤销个人班级授权。班主任被封禁后，其负责的班级进入「待接管」，默认保留设备和科任老师授权。回收某班需要输入班级名确认，会解绑设备并撤销本班授权。平台管理员按用户名或邮箱发出接管邀请，老师接受后成为班主任。

首版需要老师重新注册并由一体机发起扫码绑定。上线后请定期备份首版 SQLite 数据库。

## 实时画面与通知

网页和学生端通过带权限校验的连接交换 WebRTC 信令，媒体在端点之间传输，配置 TURN 后可中继。实际效果由设备、编解码和网络决定。同班多人观看当前会分别建立媒体连接，需要计入学校上行带宽。

网页和学生端会在已经走中继时自动尝试直连。持续中继约 30 秒后开始探测，观看端检测到网络变化时也可提前触发。同一路观看的两次探测至少间隔 2 分钟。探测以低码率复用现有采集，只有新线路已直连并解码出画面才切换。超时或失败时保留正在播放的中继。

普通观看切到后台时暂停视频。走中继时，同时暂停该次观看的系统声音和教室麦克风。回到前台后恢复之前开启的音视频，班级通话继续运行。

观看页的「直连时显示双画面」默认关闭，选择保存在当前浏览器。开启后，有摄像头并已获共享授权时，直连稳定后会尝试用第二条仅允许直连的 WebRTC 连接打开另一种画面。第二路出画后，默认显示摄像头主画面和屏幕小窗。轻点小窗可以交换画面，也可以用鼠标或触控拖动小窗。松手后会吸附到最近的角落。保存观看截图会保存当前主画面。走中继时继续使用原来的单画面，可手动选择屏幕或摄像头。第二路独立关闭时，原画面和声音继续播放。双画面会增加教室上行和终端编解码负担，第二路视频不使用 TURN。

0.3.0 增加自动、流畅、标准、高清四档，屏幕与摄像头分别在当前浏览器记忆。画质通过当前连接的编码器调整，不重新打开摄像头、不重连、不打断声音，也不改变其他老师的画质。页面显示实际分辨率与每两秒测得的解码帧率。

| 档位 | 摄像头目标 | 摄像头码率上限 | 屏幕目标 | 屏幕码率上限 |
|---|---|---|---|---|
| 流畅 | 640×360、30帧 | 0.65 Mbps | 1280×720、12帧 | 0.9 Mbps |
| 标准 | 1280×720、30帧 | 1.8 Mbps | 1920×1080、15帧 | 2 Mbps |
| 高清 | 1920×1080、30帧 | 3.5 Mbps | 1920×1080、20帧 | 3 Mbps |

自动档从标准档开始，摄像头优先保帧率、屏幕优先保分辨率。每两秒采样带宽与编码受限原因，拥塞或CPU受限时降档；带宽持续超过下一档预算1.4倍约20秒才升档。缺少带宽估计时由浏览器拥塞控制处理，不盲目升档。手动档仍受浏览器拥塞控制约束，所有数值均为目标或上限，不保证达到；保留画面宽高比且不放大小尺寸来源。摄像头共享采集请求最高1080p、30帧，独立发送连接按档位缩小输出；旧设备的采集/编码能力仍需现场验证。

在「观看设置」勾选「系统声音」可收听一体机播放的内容。浏览器提示「点此播放声音」时，点一下即可收听。语音消息和通话需要浏览器麦克风许可，正式使用通过 HTTPS 访问。

「班级通知 → 截图」支持单张 PNG 或 JPG。浏览器在需要时会压缩图片，将发送文件控制在 5 MB 以内。显示时长可选手动关闭、固定时长或自定义 1–3600 秒。教室端可以滚轮缩放，放大后按住图片拖动，点「适应窗口」恢复完整画面。平台仅保存投递结果等消息元数据。画面下方的「保存观看截图」会把当前观看的主画面保存为 PNG 并下载到本机。

班主任可在网页「管理班级 → 媒体共享」分别开启或撤销摄像头和麦克风共享。新建班级默认开启这两项共享，已有班级保留原设置。撤销会停止对应采集，包含该来源的主观看连接需要重新选择来源。老师可选择屏幕或指定摄像头，并独立选择接收系统声音、教室麦克风。「教室麦克风来源」可在收听期间切换一体机的输入设备。共享期间学生端的系统托盘图标显示绿色状态点，悬停或右键可查看共享来源和观看人数。

安装向导中的同意选项默认未勾选。学校部署管理员明确同意后，新安装的学生端具备摄像头和麦克风共享资格。手动覆盖安装和静默升级均保留原有设置。班主任或获授权老师请求观看相应来源或发起通话时，才会按权限使用设备。Windows 也需允许访问设备。授权、设备绑定与自动启动属于当前 Windows 用户。

班主任可在班级的「媒体共享」中开启或关闭双向通话。班主任和获班级授权的老师可发起语音或视频通话，教室学生端自动接通。视频需要教室麦克风和摄像头均可用，语音只使用麦克风。发起人可暂停发送自己的声音或画面，也可挂断。教室端从原有托盘图标查看状态，视频通话时自动显示发起人的画面。撤销通话或相关设备共享权限即结束本次通话。

语音通话期间继续播放原来的教室画面。视频通话使用通话画面作为主画面，通话和教室屏幕都确认直连且屏幕出画后，右下角显示可拖动、可交换主画面的屏幕小窗。走中继时只显示通话画面，挂断后恢复原来的观看来源。视频通话确认使用 TURN 中继时，双方降低发送画面的分辨率、帧率和码率。线路恢复稳定直连后，视频恢复原有画质设置。

已批准学生端关闭窗口会收起到托盘。在托盘打开「管理员管理」，由班主任联网验证身份后授权退出。密码不保存在学生端。Windows 管理员仍可正常停止或卸载程序。


已绑定学生端默认后台运行。双击托盘图标或再次启动可打开管理界面。验证通过后，班主任可选择退出程序或解除本机绑定。密码不会保存。Windows 管理员仍可正常停止或卸载。

实现中的初始资源限制为弹幕最多 200 字、网页单次录音最多 60 秒、上传语音最多 5 MiB。这些属于开发默认值，可在实际试用后调整。兼容的上传格式包括 WebM、MP4、Ogg 和 WAV。

慢连接投递设有每设备积压和全局缓冲限制，语音上传并发限制为 8。达到限制时提示繁忙，由使用者稍后重试。

学生端将完整语音先写入本地文件，再确认接收并按到达顺序播放，断网后继续处理已收到的队列。服务器收到接收确认后清除语音内容，未确认的内容在约 20 至 30 秒内过期清除。消息结果元数据保留 24 小时，用于查询和去重。学生端播放完成后删除本地语音文件，接收结果记录保留用于去重。

语音发送中断可显示结果未确认，老师自行决定是否重发。若学生端程序在语音播放途中异常退出，该条语音会记录为播放失败，重新启动后继续后续队列。

实时屏幕和系统声音不写入录像文件。平台管理员访问限制通过服务端角色和班级授权落实，服务端运营者拥有的系统管理权限需要结合实际部署管理。

## Ubuntu 部署

部署文件以 Ubuntu 服务器为目标，使用 Docker Compose、Caddy 和 coturn。以下运维示例使用 `/opt/classroom-platform` 作为部署目录。

使用公网 IP 访问时，在 .env 中将 DOMAIN 填为公网 IP，并设置 CADDY_CONFIG=./deploy/Caddyfile.ip。此配置指定 Let’s Encrypt 的 shortlived 证书类型，由 Caddy 管理签发和续期，需要公网 TCP 80、443 可达。[IP 证书官方说明](https://letsencrypt.org/2026/01/15/6day-and-ip-general-availability)

1. 将项目上传到服务器，按 .env.example 创建 .env，填写域名、初始平台账号密码、TURN 随机密钥及服务器地址，并限制 .env 文件访问权限。
2. 使用域名时解析到服务器公网地址。安全组和主机防火墙放通 TCP 80、443、3478，UDP 3478、49160 至 49560；UDP 443 用于可选的 HTTP/3，HTTPS 也可通过 TCP 443 工作。
3. 先按[服务器自动保护](#服务器自动保护)安装并启动宿主机指标采集服务。如果服务器网卡不叫 `eth0`，在 `.env` 中设置 `LOAD_GUARD_INTERFACE`。确认采集器已写出 `.data/host-metrics/snapshot.json`。
4. 在服务器执行 docker compose up -d --build，随后检查 docker compose ps 和 docker compose logs --tail=100。在平台管理员的“服务器保护”页确认指标正常。
5. 使用学校测试班级，在校外手机与电脑实际检查实时画面、声音、弹幕和语音。额外验证需要中继的网络能成功连接。

SQLite、证书数据分别使用持久化卷。备份前停止 app 容器，再备份 classroom-data 卷，避免直接复制写入中的 SQLite 文件。恢复后复核账号权限和设备绑定。

如果 Docker Hub 不可达，可使用 .env.example 中列出的 ECR 与 Quay 镜像。TURN 使用网卡地址监听并映射公网地址。

## 验证

```powershell
pnpm check
pnpm test
```

Windows 浏览器测试使用隔离的无头 Edge，其他系统需通过 pnpm exec playwright install chromium 准备 Chromium。测试覆盖真实 HTTP、WebSocket 和浏览器入口，设备与媒体网络验证结果须另行记录。

在 Windows 上可用 Electron 学生端与 Edge 完成本机端到端测试。服务只监听本机，测试覆盖绑定、观看、弹幕、语音发送及断开服务后的顺序播放。

```powershell
$env:RUN_STUDENT_TEST = '1'
$env:SYNTHETIC_DISPLAY_TEST = '1'
node --test --test-concurrency=1 tests/device-enrollment.test.js tests/realtime.test.js tests/student.test.js
```

该命令使用合成画面和声音、模拟麦克风，学生端播放静音。Windows 桌面采集、扬声器和校外网络需要实地测试。运行 `node scripts/connection-load.js` 可执行独立进程的连接与信令模拟，报告写入 `.data/qa/connection-load.json`。

学校 Windows 一体机、扬声器和校外网络需要实地测试。目标规模为约 450 台在线设备、100 人同时观看，实际媒体承载能力需结合自建环境实测。

## 双机浏览器压测

可临时设置部署环境`CAPACITY_LAB_ENABLED=1`，构建并重启app启用隔离的合成媒体配对入口。默认关闭；只允许平台管理员创建一个有效期一小时的房间，两端使用独立限时票据，不接入真实班级。停止会话会关闭测试连接，后续可将开关恢复0并重启app关闭接口。

在当前Windows工作目录运行`node scripts/paired-capacity-run.js`，运行器读取忽略目录中的部署配置，在当前电脑后台发送合成图案和音调，输出供另一台主机打开的接收链接。另一台在Edge/Chrome中打开链接并点击准备，保持前台。发送端等待最长15分钟，两端准备后从10路开始，每档一分钟；只有实测发送/接收帧率、720p分辨率、中继路径和音频数据均符合检查条件才增加至25、50路，否则停止加压。两端全部连接后再开始计时，浏览器时钟按服务端时间校正。可随时在页面结束会话。

原始双端快照保存在`.data/qa/paired-run-*.json`，正在运行的统计为`.data/qa/paired-live.json`；`.data/qa/paired-session.json`含私人配对票据，不要分享或提交。页面可下载本机统计。这个工具不访问物理屏幕、摄像头或麦克风，接收视频默认静音；音频链路记录包计数，不等于扬声器听感验收。两台共用路由器时，共用同一条宽带，自动直连可能只是局域网；不能将此结果当作多个独立学校网络的验收。

`node scripts/paired-capacity-run.js --smoke`会在同机自动打开两个浏览器进行单路公网部署烟测。双机容量需在独立接收端验证。

`node scripts/paired-capacity-run.js --diagnose`固定25路，依次比较自动直连、UDP中继、TCP中继、UDP重复，每档一分钟；即使一档未达帧率标准也继续比较下一条路径，不增加路数。直连只有实测route为direct才算直连对照；同路由器的direct不能代表校外直连。`--smoke --paths`在同机分别做单路UDP/TCP部署烟测，核验协议过滤。

`node scripts/paired-capacity-run.js --stability`固定10路、强制UDP中继连续5分钟，仍需要另一台打开新接收链接。每档passed只表示预设帧率、分辨率、路径、音频包等条件，不单独证明全程无冻结或长期稳定；还需检查冻结增量、缓冲和样本覆盖，脚本退出码0也不等于所有容量档位达标。

`node scripts/paired-upload-check.js`在所有媒体会话结束后测当前电脑到当前平台的HTTPS上传路径：最多10次8MiB随机载荷，剔除前2次热身，记录所有结果并按后8次总字节/总耗时计算有效吞吐。仅平台管理员创建的限时房间、发送端票据、已停止媒体的状态可用；每房间总量80MiB，服务端不保存二进制载荷。它不是ISP套餐测速或媒体并发验收；不要与视频压测同时运行。

新增统计包含每帧编码/解码`processingMs`、抖动缓冲`jitterBufferMs`、RTP包计数及本采样丢包比例、冻结和RTT。处理时间与缓冲时间使用累计计数的区间差计算，未提供的指标记null；计数回退不强行记为0丢包。缓冲时间不是端到端延迟，处理耗时不是CPU占用，RTP统计比例也不直接等于底层网络丢包率。`processingIntervalMs`表示采样间隔。字段定义参照[W3C WebRTC统计规范](https://www.w3.org/TR/webrtc-stats/)。诊断应结合两端数据、实际路径与有线/Wi-Fi条件，不根据单个峰值认定硬件或网络故障。

## 服务器自动保护

保护策略每 5 秒检测一次。CPU 持续偏高、内存偏低、出站带宽接近配置限制或调度延迟升高时，将观看临时切到流畅档。严重时暂停新增观看并保留现有连接，通知沿用积压限流。连续稳定后逐级解除，每 2 秒恢复一路画质。默认上限为 100 个观看会话。保护期间手动选择的画质会保存，解除后恢复。平台管理员后台“服务器保护”每 5 秒更新状态。

Linux部署在 `/opt/classroom-platform` 时，首次启动或迁移需先安装宿主采集服务（需要Python3和systemd）：

```sh
mkdir -p /opt/classroom-platform/.data/host-metrics
chmod 755 /opt/classroom-platform/.data/host-metrics
cp deploy/classroom-host-metrics.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now classroom-host-metrics.service
```

采集器只向本地目录写入CPU、内存和网卡累计计数，应用以只读目录挂载获取，不持有Docker套接字。安装路径变化需修改unit路径，网卡变化配置 `LOAD_GUARD_INTERFACE`。不要直接将 `/proc/net/dev` 挂进容器作为宿主流量：读取时会落入容器网络命名空间，遗漏host网络TURN。指标失效超过15秒会触发保护而非错误显示正常。自动保护不负责自动购买带宽、不能保证突发断网时稳定，也不替代真实媒体容量验收。

## 自动备份与邮件告警

账号邮件可复用告警发件箱的 SMTP 配置。启用时，将现有 `/etc/classroom-platform/alerts.json` 的配置复制到 `/etc/classroom-platform/account-mail.json`，将副本设为容器应用用户可读，默认 UID 1000，文件权限 0400。保留原告警配置及权限。账号邮件使用管理员已验证的地址投递，告警配置的默认收件人不影响账号邮件。

使用 `docker compose -f compose.yaml -f deploy/compose.account-mail.yaml up -d --build app` 启用账号邮件。应用依赖可信的 `PUBLIC_ORIGIN` 生成密码重置链接。在测试学校确认验证码和重置邮件实际送达，并验证重新登录后，将 `EMAIL_REGISTRATION=1` 写入服务器 Compose 的 `.env` 并重建应用，以便额外提供邮箱注册。用户名注册保持可用，老师也可登录后再绑定邮箱。既有账号绑定邮箱后即可登录，这一步不依赖注册开关。邮箱服务用于验证码与密码找回；班级移交直接在班主任的班级管理页操作。

注册人机验证默认关闭。校园网和手机移动网络完成真实验证后，可为测试通过的域名配置 Turnstile。服务端设置 `REGISTRATION_VERIFICATION=turnstile`、`TURNSTILE_SITE_KEY` 与 `TURNSTILE_SECRET_KEY`，`PUBLIC_ORIGIN` 使用验证组件授权的 HTTPS 域名。密钥留在部署环境。默认使用全球端点，经 Cloudflare 开通中国区 Enterprise 且验证服务器位于中国大陆时才设置 `TURNSTILE_REGION=china`。开启后，同一出口在两分钟内用完五次免验证尝试，后续注册逐次验证。原有 15 分钟硬限流继续生效。

独立宿主服务每30秒检查网站HTTPS、app/web/turn容器、磁盘、宿主负载和备份。连续3次异常触发邮件，持续异常每30分钟最多提醒一次；发送失败5分钟后重试，连续3次正常通知恢复（同一事件邮件最短间隔5分钟）。告警状态会持久化，SMTP授权码不进入平台数据库或后台接口。服务器整机失联不能靠同机监控及时通知，仍需后续配置外部探测。

在标准部署路径下，创建目录并安装服务：

```sh
mkdir -p .data/backups .data/operations
chown 1000:1000 .data/backups
chmod 700 .data/backups .data/operations
printf '{"origin":"https://你的域名或公网IP","interface":"eth0"}' > .data/operations/settings.json
docker compose up -d --build app
cp deploy/classroom-operations.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now classroom-operations.service
```

邮件使用TLS465的SMTP，root私有文件 `/etc/classroom-platform/alerts.json`（目录700、文件600）含 `host`、`port`、`username`、`password`（SMTP授权码）、`recipient`。通过本地掩码窗口和SSH管道写入；不要把实际配置提交仓库或发到聊天。配置后运行 `python3 deploy/operations.py --test-email` 发一次测试邮件。

每天北京时间03:00后首次检查生成SQLite在线备份，首次启动缺少副本立即备份；保留最近14份，逐份完整性、外键校验并生成SHA256，最近备份超过30小时或失败会告警。副本在 `.data/backups/first`，属于同机备份，不能替代异地副本。私有备份包含账号及班级数据，禁止静态公开。平台管理员的“服务器保护”页显示最新备份和邮件状态。

如需在 NAS 拉取异地备份，先在 NAS 生成专用 Ed25519 SSH 密钥，私钥保存在 NAS 的 `config/backup.key`，仅将公钥 `backup.key.pub` 传给平台运维人员。平台端需先有已验证的每日备份。下例在平台服务器的项目根目录运行，将 `/path/to/public-key-directory` 替换成存放该公钥的绝对目录。

```sh
(
  set -e
  bundle=$(mktemp)
  trap 'rm -f "$bundle"' EXIT
  tar -cf "$bundle" -C deploy/nas-backup \
    export.py publish.py classroom-backup-export.service classroom-backup-export.timer \
    -C /path/to/public-key-directory backup.key.pub
  checksum=$(sha256sum "$bundle")
  sudo sh deploy/nas-backup/install-cloud.sh "${checksum%% *}" < "$bundle"
)
```

服务端配置采用 `/opt/classroom-platform/.data/backups/first` 作为备份来源。安装脚本验证归档并为公钥设置受限的 SSH 导出命令。NAS 端在 `config/known_hosts` 写入已核验的服务器公钥，设置 `BACKUP_SSH_TARGET`（例如 `classroom-backup@classroom.example.com`），再运行 `deploy/nas-backup/compose.yaml`。

先在独立目录演练恢复。通过受保护的渠道复制 `latest.json`、对应的数据库副本及随备份保存的 `email-verification.key`，运行 `node scripts/restore-database.js <备份目录> <新的恢复目录>`。命令校验 SHA-256、数据库完整性和外键。只监听本机启动演练服务，检查健康接口、账号、班级权限和设备绑定。正式接管前停掉 app 并保留原库及 WAL/SHM，恢复适当的文件所有权及 HTTPS、TURN、邮件和发布配置后再启动。

## 技术依据

- [Electron 屏幕与 Windows 系统声音采集](https://www.electronjs.org/docs/latest/api/session)
- [Electron 安全配置](https://www.electronjs.org/docs/latest/tutorial/security)
- [Node.js SQLite](https://nodejs.org/api/sqlite.html)
- [coturn 配置说明](https://github.com/coturn/coturn/wiki/turnserver)

产品需求见 [requirements.md](requirements.md)。

## 产品完善与发布

设备诊断、受控更新、代码签名接入及验收边界见 [产品完善说明](docs/production-readiness.md)。自建平台的下载入口为 `/downloads.html`。学生端使用内置公钥验证平台的更新清单，平台管理员可在后台指定推送范围和安装时段。GitHub 发布的独立安装包可手动下载。

个人发布者证书办理、凭据接入和实际签名验收步骤见 [Windows代码签名](docs/windows-code-signing.md)。正式构建和发布会再次校验安装器及主程序的预期证书指纹、用途与时间戳，不能覆盖已发布版本。

仅自建使用时可保持自动更新关闭，通过 `pnpm build:student` 构建安装包并手动分发。若要运营自己的更新渠道，生成独立的 Ed25519 密钥对，将 SPKI DER 格式公钥的 Base64 值写入 `public/release-key.json` 的 `publicKey` 字段，再构建服务端与学生端。将 PEM 私钥保存在构建机受保护的 `.data/release-signing/private.pem`，用于生成发布清单。已有学生端固定信任其构建时的公钥，更换公钥后需手动安装新构建。
