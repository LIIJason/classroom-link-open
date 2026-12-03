# 个人发布者正式代码签名

发布者可按需为 Windows 安装包配置 Authenticode 代码签名。自建自动更新使用内置 Ed25519 公钥验证离线发布清单，详见 [产品完善说明](production-readiness.md)。

## 个人办理路径

可向支持个人申请的证书机构办理Standard Code Signing。Certum官方资料列出个人申请和身份核验要求，可作为咨询入口；购买前必须由机构确认是否受理你的居住地、证件、地址证明，以及Windows 10/11的公开信任兼容性。当前未确认中国大陆个人一定可获签发，不建议先付款后询问。

- 官方材料要求：https://support.certum.eu/en/code-signing-required-documents/
- 云端标准代码签名产品：https://shop.certum.eu/standard-code-signing-in-the-cloud.html
- Microsoft个人Public Trust签名当前仅面向美国和加拿大个人：https://learn.microsoft.com/en-us/azure/artifact-signing/quickstart

申请材料通过发证机构的官方系统提交。个人证书会体现核验后的发布者身份。申请前向机构确认身份材料要求与证书可用范围，包括要签名的安装包是否属于其开源项目方案。

咨询机构时可直接询问：“我是中国大陆个人开发者，发布Windows 10/11上的Electron EXE安装包。是否接受我的证件和居住地，签发个人Standard Code Signing？需要什么地址证明？私钥使用USB令牌还是云端，是否提供Windows证书存储和SignTool兼容支持？总费用、有效期及验证失败退款条件是什么？”确认上述条件后再决定是否购买。

## 凭据接入和构建

优先按机构官方指引安装USB令牌或云签名客户端，使证书和私钥提供器可供Windows SignTool访问。部分云服务需要在手机或令牌确认签名，不能保证完全无人值守。未集成进Windows证书存储的服务需要按该机构文档另行接入，不能仅填指纹就宣称支持。

拿到真实证书后，先把package.json提升至一个尚未发布的新版本，并准备对应`docs/releases/<版本>.md`。禁止替换现有0.4.1文件及清单。确认指纹来自机构签发的实际证书。

证书存储方式（PowerShell环境变量仅当前终端生效）：

```powershell
$env:CLASSROOM_CERT_THUMBPRINT = '实际证书的40位SHA1指纹'
$env:CLASSROOM_PUBLISHER_THUMBPRINT = $env:CLASSROOM_CERT_THUMBPRINT
pnpm build:signed
```

指纹中的SHA1用于选择证书，文件签名摘要固定SHA256。默认RFC3161时间戳服务沿用构建器的DigiCert地址；机构要求其他服务时，通过CLASSROOM_TIMESTAMP_URL设置。时间戳响应及签名由Windows检查，不能省略时间戳来绕过网络失败。

如机构合法提供PFX，可用CSC_LINK或WIN_CSC_LINK及相应密码环境变量接入，并明确CLASSROOM_PUBLISHER_THUMBPRINT；与证书存储方式二选一。PFX及密码不能写到命令历史或Git，密码应通过本地受保护输入窗口注入。现代机构也可能要求硬件保护私钥，不能假定能导出PFX。

构建成功仍不会自动上传或启用自动更新。构建脚本会检查主程序与安装器均有Windows有效签名、相同预期指纹、明确的代码签名用途和时间戳。报告在忽略目录`.data/qa/code-signing-<版本>.json`。正式清单发布再检查一次：

```powershell
$env:REQUIRE_CODE_SIGNING = '1'
pnpm release:create
```

不得把自签名证书导入受信任根后冒充公开信任证书；构建机应使用正常Windows信任配置。公信力最终取决于实际CA和证书链，自动测试不能替代真实证书验收。

## 取得证书后的实机验收

1. 在未人为导入信任证书的干净Windows 10和11上检查安装包“属性→数字签名→详细信息”，确认发布者姓名、签名有效及时间戳。
2. 在隔离测试安装目录安装，核对主程序与卸载程序签名。确认实际签名文件和发布清单SHA256匹配。
3. 验证新旧版本安装、启动健康标记、失败回退及原有学校绑定和媒体授权，之后再决定是否开启小比例自动更新。
4. 在干净机器观察SmartScreen行为。有效签名不保证立即消除SmartScreen提醒，不能承诺“签名后永不拦截”。

真实证书、身份审核和上述真实签名全链路均尚未完成；当前测试只证明脚本会拒绝不合格输入，不证明当前安装包已经签名。
