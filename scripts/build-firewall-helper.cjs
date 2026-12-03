const { execFileSync } = require('node:child_process');
const { existsSync, mkdirSync } = require('node:fs');
const { join, resolve } = require('node:path');

module.exports = async function buildFirewallHelper(context) {
  if (context.electronPlatformName !== 'win32') return;
  if (process.platform !== 'win32') throw new Error('学生端防火墙助手需要 Windows 构建主机');
  const root = resolve(__dirname, '..');
  const framework = join(process.env.SystemRoot, 'Microsoft.NET', 'Framework', 'v4.0.30319');
  const compiler = join(framework, 'csc.exe');
  if (!existsSync(compiler)) throw new Error('找不到 Windows .NET Framework C# 编译器');
  const folder = join(root, '.data', 'build');
  mkdirSync(folder, { recursive: true });
  execFileSync(compiler, [
    '/nologo', '/optimize+', '/target:winexe', '/platform:anycpu',
    '/reference:Microsoft.CSharp.dll', '/out:' + join(folder, 'classroom-firewall.exe'),
    join(root, 'build', 'firewall-helper.cs'),
  ], { windowsHide: true, stdio: 'inherit' });
};
