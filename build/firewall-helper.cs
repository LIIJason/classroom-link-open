using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;

internal static class FirewallHelper
{
    internal const int Configured = 0;
    internal const int StandardAccount = 10;
    internal const int AuthorizationDeclined = 20;
    internal const int ConfigurationFailed = 21;
    private const int PrivateAndPublic = 2 | 4;
    private const int Inbound = 1;
    private const int Allow = 1;
    private const string RuleGroup = "Classroom Link Student (installer)";
    private static readonly int[] Protocols = { 6, 17 }; // TCP, UDP

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(IntPtr token, int informationClass,
        out int information, int size, out int returnedSize);

    private static bool HasLimitedAdministratorToken(WindowsIdentity identity)
    {
        const int TokenElevationType = 18;
        const int TokenElevationTypeLimited = 3;
        int type, length;
        if (!GetTokenInformation(identity.Token, TokenElevationType, out type, sizeof(int), out length))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        return type == TokenElevationTypeLimited;
    }

    internal static int ConfigureForAccount(bool elevated, bool limited, Func<int> apply, Func<int> requestElevation)
    {
        if (elevated) return apply();
        if (limited) return requestElevation();
        return StandardAccount;
    }

    private static string StudentPath(string path)
    {
        if (path.Length < 4 || !Char.IsLetter(path[0]) || path[1] != ':' || path[2] != '\\'
            || path.IndexOf('"') >= 0 || path.IndexOf(':', 2) >= 0)
            throw new ArgumentException("Expected a local absolute application path");
        string fullPath = Path.GetFullPath(path);
        if (!String.Equals(Path.GetFileName(fullPath), "ClassroomStudent.exe", StringComparison.OrdinalIgnoreCase))
            throw new ArgumentException("Expected ClassroomStudent.exe");
        return fullPath;
    }

    private static string RuleName(string application, int protocol)
    {
        using (SHA256 sha = SHA256.Create())
        {
            byte[] hash = sha.ComputeHash(Encoding.UTF8.GetBytes(application.ToUpperInvariant()));
            return "ClassroomLink.Student." + BitConverter.ToString(hash).Replace("-", "") + "." + protocol;
        }
    }

    internal static dynamic Rules()
    {
        dynamic policy = Activator.CreateInstance(Type.GetTypeFromProgID("HNetCfg.FwPolicy2", true));
        return policy.Rules;
    }

    internal static dynamic FindRule(dynamic rules, string name)
    {
        try { return rules.Item(name); }
        catch (Exception error)
        {
            // .NET can translate the COM HRESULT into FileNotFoundException.
            if (error.HResult != unchecked((int)0x80070002)) throw;
            return null;
        }
    }

    private static bool IsOwned(dynamic rule, string application, int protocol)
    {
        return rule != null && (string)rule.Grouping == RuleGroup
            && String.Equals((string)rule.ApplicationName, application, StringComparison.OrdinalIgnoreCase)
            && (int)rule.Protocol == protocol && (int)rule.Direction == Inbound;
    }

    internal static dynamic CreateRule(string application, int protocol)
    {
        dynamic rule = Activator.CreateInstance(Type.GetTypeFromProgID("HNetCfg.FWRule", true));
        rule.Name = RuleName(application, protocol);
        rule.Grouping = RuleGroup;
        rule.Description = "Classroom Link Student WebRTC";
        rule.ApplicationName = application;
        rule.Protocol = protocol;
        rule.Profiles = PrivateAndPublic;
        rule.Direction = Inbound;
        rule.Action = Allow;
        rule.Enabled = true;
        return rule;
    }

    private static int AddRules(string application)
    {
        dynamic rules = Rules();
        var created = new List<string>();
        try
        {
            foreach (int protocol in Protocols)
            {
                string name = RuleName(application, protocol);
                dynamic previous = FindRule(rules, name);
                if (previous != null)
                {
                    if (!IsOwned(previous, application, protocol) || (int)previous.Profiles != PrivateAndPublic
                        || (int)previous.Action != Allow || !(bool)previous.Enabled)
                        throw new InvalidOperationException("Existing rule configuration differs");
                    continue;
                }

                rules.Add(CreateRule(application, protocol));
                created.Add(name);
                if (!IsOwned(FindRule(rules, name), application, protocol))
                    throw new InvalidOperationException("New rule could not be read back");
            }
            return Configured;
        }
        catch
        {
            foreach (string name in created)
            {
                try { rules.Remove(name); }
                catch (COMException) { }
            }
            throw;
        }
    }

    private static int RemoveRules(string application, bool elevated, bool mayElevate)
    {
        if (!elevated && !mayElevate) return StandardAccount;
        dynamic rules = Rules();
        foreach (int protocol in Protocols)
        {
            string name = RuleName(application, protocol);
            if (!IsOwned(FindRule(rules, name), application, protocol)) continue;
            if (!elevated) return RunElevated("remove", application);
            rules.Remove(name);
        }
        return Configured;
    }

    private static int RunElevated(string operation, string application)
    {
        var start = new ProcessStartInfo
        {
            FileName = typeof(FirewallHelper).Assembly.Location,
            Arguments = operation + " \"" + application + "\"",
            WorkingDirectory = Environment.SystemDirectory,
            UseShellExecute = true,
            Verb = "runas",
            WindowStyle = ProcessWindowStyle.Hidden,
        };
        try
        {
            using (Process child = Process.Start(start))
            {
                if (child == null) return ConfigurationFailed;
                child.WaitForExit();
                return child.ExitCode;
            }
        }
        catch (Win32Exception error)
        {
            return error.NativeErrorCode == 1223 ? AuthorizationDeclined : ConfigurationFailed;
        }
    }

    [STAThread]
    private static int Main(string[] args)
    {
        try
        {
            if (args.Length != 2) return ConfigurationFailed;
            using (WindowsIdentity identity = WindowsIdentity.GetCurrent())
            {
                bool elevated = new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator);
                bool limited = !elevated && HasLimitedAdministratorToken(identity);
                switch (args[0])
                {
                    case "configure":
                        return ConfigureForAccount(elevated, limited,
                            () => AddRules(StudentPath(args[1])), () => RunElevated("apply", StudentPath(args[1])));
                    case "apply":
                        return elevated ? AddRules(StudentPath(args[1])) : ConfigurationFailed;
                    case "uninstall":
                        return RemoveRules(StudentPath(args[1]), elevated, limited);
                    case "remove":
                        return elevated ? RemoveRules(StudentPath(args[1]), true, false) : ConfigurationFailed;
                    default:
                        return ConfigurationFailed;
                }
            }
        }
        catch (Exception)
        {
            return ConfigurationFailed;
        }
    }
}
