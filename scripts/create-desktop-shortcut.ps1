$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$desktop = [Environment]::GetFolderPath('Desktop')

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

$browserShellDir = Join-Path $repoRoot 'apps\browser-shell'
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
        throw ("Missing required file for Desktop shortcut: {0} ({1})" -f $item.Name, $item.Path)
    }
}

$shortcutPath = Join-Path $desktop 'New Shopee Tools.lnk'
$description = "New Shopee Tools $([char]0x2014) Tr$([char]0x00EC)nh duy$([char]0x1EC7)t $([char]0x0111)a h$([char]0x1ED3) s$([char]0x01A1) Shopee"

$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = $electronExe
$shortcut.Arguments = "`"$browserShellDir`""
$shortcut.WorkingDirectory = $repoRoot
$shortcut.IconLocation = "$iconPath,0"
$shortcut.WindowStyle = 1
$shortcut.Description = $description
$shortcut.Save()

Write-Output ("Shortcut created: {0}" -f $shortcutPath)
Write-Output ("TargetPath: {0}" -f $shortcut.TargetPath)
Write-Output ("Arguments: {0}" -f $shortcut.Arguments)
Write-Output ("WorkingDirectory: {0}" -f $shortcut.WorkingDirectory)
Write-Output ("IconLocation: {0}" -f $shortcut.IconLocation)
Write-Output ("Description: {0}" -f $shortcut.Description)
