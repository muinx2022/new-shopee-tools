$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$desktop = [Environment]::GetFolderPath('Desktop')
$startMenuPrograms = Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'Microsoft\Windows\Start Menu\Programs'

# Resolve electron.exe dynamically
$electronExe = $null
$directElectron = Join-Path $repoRoot 'apps\browser-shell\node_modules\electron\dist\electron.exe'
if (Test-Path $directElectron) {
    $electronExe = (Resolve-Path $directElectron).Path
} else {
    $pnpmRoot = Join-Path $repoRoot 'node_modules\.pnpm'
    if (Test-Path $pnpmRoot) {
        $match = Get-ChildItem -Path $pnpmRoot -Directory -Filter 'electron@*' |
            ForEach-Object { Join-Path $_.FullName 'node_modules\electron\dist\electron.exe' } |
            Where-Object { Test-Path $_ } |
            Select-Object -First 1
        if ($match) {
            $electronExe = (Resolve-Path $match).Path
        }
    }
}

$browserShellDir = (Join-Path $repoRoot 'apps\browser-shell').TrimEnd('\', '/')
$mainEntry = Join-Path $repoRoot 'apps\browser-shell\out\main\index.js'
$sidecarExe = Join-Path $repoRoot 'sidecar\Shopee.Sidecar\bin\Release\net8.0\Shopee.Sidecar.exe'
$iconPath = Join-Path $repoRoot 'assets\new-shopee-tools.ico'

$required = @(
    @{ Name = 'electron.exe'; Path = $electronExe },
    @{ Name = 'apps\browser-shell\out\main\index.js'; Path = $mainEntry },
    @{ Name = 'sidecar\Shopee.Sidecar\bin\Release\net8.0\Shopee.Sidecar.exe'; Path = $sidecarExe },
    @{ Name = 'assets\new-shopee-tools.ico'; Path = $iconPath }
)

foreach ($item in $required) {
    if (-not $item.Path -or -not (Test-Path $item.Path)) {
        throw ("Missing required file for shortcut: {0} ({1})" -f $item.Name, $item.Path)
    }
}

$appUserModelId = 'com.newshopeetools.browser'
$description = "New Shopee Tools $([char]0x2014) Tr$([char]0x00EC)nh duy$([char]0x1EC7)t $([char]0x0111)a h$([char]0x1ED3) s$([char]0x01A1) Shopee"
$arguments = "`"$browserShellDir`""

if (-not ([System.Management.Automation.PSTypeName]'NstShortcutWriter').Type) {
    $csharp = @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class NstShortcutWriter
{
    [ComImport]
    [Guid("00021401-0000-0000-C000-000000000046")]
    private class ShellLink
    {
    }

    [ComImport]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    [Guid("000214F9-0000-0000-C000-000000000046")]
    private interface IShellLinkW
    {
        void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszFile, int cchMaxPath, IntPtr pfd, uint fFlags);
        void GetIDList(out IntPtr ppidl);
        void SetIDList(IntPtr pidl);
        void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszName, int cchMaxName);
        void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string pszName);
        void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszDir, int cchMaxPath);
        void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string pszDir);
        void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszArgs, int cchMaxPath);
        void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string pszArgs);
        void GetHotkey(out ushort pwHotkey);
        void SetHotkey(ushort wHotkey);
        void GetShowCmd(out int piShowCmd);
        void SetShowCmd(int iShowCmd);
        void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszIconPath, int cchIconPath, out int piIcon);
        void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string pszIconPath, int iIcon);
        void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string pszPathRel, uint dwReserved);
        void Resolve(IntPtr hwnd, uint fFlags);
        void SetPath([MarshalAs(UnmanagedType.LPWStr)] string pszFile);
    }

    [ComImport]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    [Guid("0000010B-0000-0000-C000-000000000046")]
    private interface IPersistFile
    {
        void GetClassID(out Guid pClassID);
        [PreserveSig]
        int IsDirty();
        void Load([MarshalAs(UnmanagedType.LPWStr)] string pszFileName, uint dwMode);
        void Save([MarshalAs(UnmanagedType.LPWStr)] string pszFileName, [MarshalAs(UnmanagedType.Bool)] bool fRemember);
        void SaveCompleted([MarshalAs(UnmanagedType.LPWStr)] string pszFileName);
        void GetCurFile([MarshalAs(UnmanagedType.LPWStr)] out string ppszFileName);
    }

    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    private struct PropertyKey
    {
        public Guid fmtid;
        public uint pid;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PropVariant
    {
        public ushort vt;
        public ushort wReserved1;
        public ushort wReserved2;
        public ushort wReserved3;
        public IntPtr pwszVal;
        public IntPtr padding;
    }

    [ComImport]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    [Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99")]
    private interface IPropertyStore
    {
        void GetCount(out uint cProps);
        void GetAt(uint iProp, out PropertyKey pkey);
        void GetValue(ref PropertyKey key, out PropVariant pv);
        void SetValue(ref PropertyKey key, ref PropVariant pv);
        void Commit();
    }

    [DllImport("ole32.dll")]
    private static extern int PropVariantClear(ref PropVariant pvar);

    private static PropertyKey PkeyAppUserModelId()
    {
        PropertyKey key = new PropertyKey();
        key.fmtid = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3");
        key.pid = 5;
        return key;
    }

    public static void CreateOrReplace(
        string shortcutPath,
        string targetPath,
        string arguments,
        string workingDirectory,
        string iconPath,
        int iconIndex,
        string description,
        string appUserModelId)
    {
        string parent = Path.GetDirectoryName(shortcutPath);
        if (!string.IsNullOrEmpty(parent) && !Directory.Exists(parent))
        {
            Directory.CreateDirectory(parent);
        }

        object comObj = new ShellLink();
        try
        {
            IShellLinkW link = (IShellLinkW)comObj;
            link.SetPath(targetPath);
            link.SetArguments(arguments ?? "");
            link.SetWorkingDirectory(workingDirectory ?? "");
            link.SetDescription(description ?? "");
            if (!string.IsNullOrEmpty(iconPath))
            {
                link.SetIconLocation(iconPath, iconIndex);
            }
            link.SetShowCmd(1);

            if (!string.IsNullOrEmpty(appUserModelId))
            {
                IPropertyStore store = (IPropertyStore)comObj;
                PropertyKey key = PkeyAppUserModelId();
                PropVariant pv = new PropVariant();
                pv.vt = 31;
                pv.pwszVal = Marshal.StringToCoTaskMemUni(appUserModelId);
                try
                {
                    store.SetValue(ref key, ref pv);
                    store.Commit();
                }
                finally
                {
                    PropVariantClear(ref pv);
                }
            }

            IPersistFile file = (IPersistFile)comObj;
            file.Save(shortcutPath, true);
        }
        finally
        {
            if (comObj != null && Marshal.IsComObject(comObj))
            {
                Marshal.ReleaseComObject(comObj);
            }
        }
    }
}
'@
    Add-Type -TypeDefinition $csharp -Language CSharp
}

$desktopShortcutPath = Join-Path $desktop 'New Shopee Tools.lnk'
[NstShortcutWriter]::CreateOrReplace(
    $desktopShortcutPath,
    $electronExe,
    $arguments,
    $repoRoot,
    $iconPath,
    0,
    $description,
    $appUserModelId
)
Write-Output ("Shortcut created: {0}" -f $desktopShortcutPath)
Write-Output ("TargetPath: {0}" -f $electronExe)
Write-Output ("Arguments: {0}" -f $arguments)
Write-Output ("WorkingDirectory: {0}" -f $repoRoot)
Write-Output ("IconLocation: {0},0" -f $iconPath)
Write-Output ("AppUserModelId: {0}" -f $appUserModelId)
Write-Output ("Description: {0}" -f $description)

$startMenuShortcutPath = Join-Path $startMenuPrograms 'New Shopee Tools.lnk'
$shouldWriteStartMenu = $true
if (Test-Path $startMenuShortcutPath) {
    try {
        $wsh = New-Object -ComObject WScript.Shell
        $existing = $wsh.CreateShortcut($startMenuShortcutPath)
        $existingTarget = [string]$existing.TargetPath
        if ($existingTarget -and -not ($existingTarget.Trim() -match '[\\/]electron\.exe$')) {
            $shouldWriteStartMenu = $false
            Write-Output ("Start Menu shortcut preserved (non-electron target): {0} -> {1}" -f $startMenuShortcutPath, $existingTarget)
        }
    } catch {
        $shouldWriteStartMenu = $true
    }
}

if ($shouldWriteStartMenu) {
    [NstShortcutWriter]::CreateOrReplace(
        $startMenuShortcutPath,
        $electronExe,
        $arguments,
        $repoRoot,
        $iconPath,
        0,
        $description,
        $appUserModelId
    )
    Write-Output ("Start Menu shortcut created/updated: {0}" -f $startMenuShortcutPath)
}
