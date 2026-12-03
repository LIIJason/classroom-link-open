import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const compiler = join(process.env.SystemRoot ?? 'C:/Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe');

test('学生端安装按 Windows 权限分流，普通账号不触发授权或规则写入', {
  skip: process.platform !== 'win32' || !existsSync(compiler),
}, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'classroom-firewall-test-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const fixture = join(folder, 'FlowTest.cs');
  await writeFile(fixture, String.raw`
using System;
public sealed class EmptyRules {
    public object Item(string name) {
        throw new System.IO.FileNotFoundException();
    }
}
internal static class FlowTest {
    private static void Check(bool result) {
        if (!result) throw new Exception("Unexpected installer elevation path");
    }
    public static int Main() {
        int apply = 0, elevate = 0;
        Func<int> add = () => { apply++; return FirewallHelper.Configured; };
        Func<int> deny = () => { elevate++; return FirewallHelper.AuthorizationDeclined; };
        Check(FirewallHelper.ConfigureForAccount(false, false, add, deny) == FirewallHelper.StandardAccount);
        Check(apply == 0 && elevate == 0);
        Check(FirewallHelper.ConfigureForAccount(true, false, add, deny) == FirewallHelper.Configured);
        Check(apply == 1 && elevate == 0);
        Check(FirewallHelper.ConfigureForAccount(false, true, add, deny) == FirewallHelper.AuthorizationDeclined);
        Check(apply == 1 && elevate == 1);
        Check(FirewallHelper.ConfigureForAccount(false, true, add, () => FirewallHelper.Configured) == FirewallHelper.Configured);
        Check(FirewallHelper.ConfigureForAccount(false, true, add, () => FirewallHelper.ConfigurationFailed) == FirewallHelper.ConfigurationFailed);
        Check(apply == 1);
        Check(FirewallHelper.FindRule(new EmptyRules(), "missing") == null);
        if (Environment.GetEnvironmentVariable("CLASSROOM_TEST_FIREWALL_COM") != "1") return 0;
        dynamic rules = FirewallHelper.Rules();
        Check(FirewallHelper.FindRule(rules, "ClassroomLink.Tests." + Guid.NewGuid()) == null);
        const string target = @"D:\Classroom Link\ClassroomStudent.exe";
        foreach (int protocol in new [] {6, 17}) {
            dynamic rule = FirewallHelper.CreateRule(target, protocol);
            Check(rule.ApplicationName == target && rule.Profiles == 6);
            Check(rule.Protocol == protocol && rule.Direction == 1 && rule.Action == 1 && rule.Enabled);
        }
        return 0;
    }
}
`);
  const output = join(folder, 'flow-test.exe');
  execFileSync(compiler, [
    '/nologo', '/main:FlowTest', '/reference:Microsoft.CSharp.dll', '/out:' + output,
    resolve('build/firewall-helper.cs'), fixture,
  ], { windowsHide: true });
  assert.doesNotThrow(() => execFileSync(output, { windowsHide: true }));
});
