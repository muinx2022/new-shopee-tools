param(
  [switch]$Publish,
  [switch]$DirOnly
)

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $repoRoot
try {
  $pkg = Get-Content -LiteralPath (Join-Path $repoRoot 'apps\browser-shell\package.json') -Raw | ConvertFrom-Json
  $version = $pkg.version

  Write-Host "==> [1/5] Publish Shopee.Sidecar v$version (self-contained win-x64)..." -ForegroundColor Cyan
  $dotnetExe = $null
  $dotnetCandidates = @()
  if ($env:DOTNET_ROOT) {
    $dotnetCandidates += (Join-Path $env:DOTNET_ROOT 'dotnet.exe')
  }
  if ($env:LOCALAPPDATA) {
    $dotnetCandidates += (Join-Path $env:LOCALAPPDATA 'Microsoft\dotnet\dotnet.exe')
  }
  foreach ($cand in $dotnetCandidates) {
    if ((Test-Path -LiteralPath $cand) -and (Test-Path -LiteralPath (Join-Path (Split-Path -Parent $cand) 'sdk'))) {
      $dotnetExe = $cand
      break
    }
  }
  if (-not $dotnetExe) {
    $dotnetExe = 'dotnet'
  }
  Write-Host "    Dung dotnet: $dotnetExe"
  $publishOut = Join-Path $repoRoot 'sidecar\Shopee.Sidecar\bin\Publish\win-x64'
  & $dotnetExe publish 'sidecar/Shopee.Sidecar/Shopee.Sidecar.csproj' -c Release -r win-x64 --self-contained true -p:PublishSingleFile=false "-p:Version=$version" -o $publishOut
  if ($LASTEXITCODE -ne 0) {
    throw "dotnet publish that bai (exit $LASTEXITCODE)"
  }
  $sidecarExe = Join-Path $publishOut 'Shopee.Sidecar.exe'
  if (-not (Test-Path -LiteralPath $sidecarExe)) {
    throw "Khong tim thay Shopee.Sidecar.exe tai $sidecarExe"
  }

  Write-Host '==> [2/5] Build workspace (pnpm build)...' -ForegroundColor Cyan
  & pnpm build
  if ($LASTEXITCODE -ne 0) {
    throw "pnpm build that bai (exit $LASTEXITCODE)"
  }

  Write-Host '==> [3/5] Chuan bi winCodeSign cache (khong can symlink)...' -ForegroundColor Cyan
  $env:CSC_IDENTITY_AUTO_DISCOVERY = 'false'
  $winCodeSignDir = Join-Path $env:LOCALAPPDATA 'electron-builder\Cache\winCodeSign\winCodeSign-2.6.0'
  $rceditExe = Join-Path $winCodeSignDir 'rcedit-x64.exe'
  if (-not (Test-Path -LiteralPath $rceditExe)) {
    $sevenZaCandidates = @(
      (Join-Path $repoRoot 'apps\browser-shell\node_modules\7zip-bin\win\x64\7za.exe')
    )
    $pnpmDir = Join-Path $repoRoot 'node_modules\.pnpm'
    if (Test-Path -LiteralPath $pnpmDir) {
      $found = Get-ChildItem -Path $pnpmDir -Filter '7zip-bin@*' -Directory -ErrorAction SilentlyContinue |
        ForEach-Object { Join-Path $_.FullName 'node_modules\7zip-bin\win\x64\7za.exe' }
      if ($found) {
        $sevenZaCandidates += $found
      }
    }
    $sevenZa = $sevenZaCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    if (-not $sevenZa) {
      throw 'Khong tim thay 7za.exe trong node_modules (7zip-bin).'
    }

    if (-not (Test-Path -LiteralPath $winCodeSignDir)) {
      New-Item -ItemType Directory -Path $winCodeSignDir -Force | Out-Null
    }
    $archivePath = Join-Path ([System.IO.Path]::GetTempPath()) 'winCodeSign-2.6.0.7z'
    $downloadUrl = 'https://github.com/electron-userland/electron-builder-binaries/releases/download/winCodeSign-2.6.0/winCodeSign-2.6.0.7z'
    Write-Host "    Tai $downloadUrl ..."
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -Uri $downloadUrl -OutFile $archivePath -UseBasicParsing
    try {
      Write-Host "    Giai nen (bo qua thu muc darwin) vao $winCodeSignDir ..."
      & $sevenZa x $archivePath "-o$winCodeSignDir" '-xr!darwin' -y | Out-Null
      if ($LASTEXITCODE -ne 0) {
        throw "7za giai nen winCodeSign that bai (exit $LASTEXITCODE)"
      }
    } finally {
      if (Test-Path -LiteralPath $archivePath) {
        Remove-Item -LiteralPath $archivePath -Force -ErrorAction SilentlyContinue
      }
    }
    if (-not (Test-Path -LiteralPath $rceditExe)) {
      throw "Da giai nen nhung khong tim thay $rceditExe"
    }
  } else {
    Write-Host "    Da co san $rceditExe"
  }

  Write-Host '==> [4/5] Dong goi Electron...' -ForegroundColor Cyan
  if ($DirOnly) {
    & pnpm --filter @new-shopee-tools/browser-shell exec electron-builder --config electron-builder.yml --win --x64 --dir --publish never
  } else {
    $publishMode = if ($Publish) { 'always' } else { 'never' }
    & pnpm --filter @new-shopee-tools/browser-shell exec electron-builder --config electron-builder.yml --win nsis --x64 --publish $publishMode
  }
  if ($LASTEXITCODE -ne 0) {
    throw "electron-builder that bai (exit $LASTEXITCODE)"
  }

  Write-Host '==> [5/5] Kiem tra ket qua dong goi...' -ForegroundColor Cyan
  $releaseDir = Join-Path $repoRoot 'apps\browser-shell\release'

  if ($DirOnly) {
    $unpackedExe = Join-Path $releaseDir 'win-unpacked\New Shopee Tools.exe'
    if (Test-Path -LiteralPath $unpackedExe) {
      $sizeMb = [Math]::Round((Get-Item -LiteralPath $unpackedExe).Length / 1MB, 2)
      Write-Host "    OK: $unpackedExe ($sizeMb MB)" -ForegroundColor Green
    } else {
      throw "Khong tim thay $unpackedExe"
    }
  } else {
    $setupExe = Join-Path $releaseDir "New-Shopee-Tools-Setup-$version.exe"
    $latestYml = Join-Path $releaseDir 'latest.yml'
    if (Test-Path -LiteralPath $setupExe) {
      $sizeMb = [Math]::Round((Get-Item -LiteralPath $setupExe).Length / 1MB, 2)
      Write-Host "    OK: $setupExe ($sizeMb MB)" -ForegroundColor Green
    } else {
      throw "Khong tim thay file bo cai: $setupExe"
    }
    if (Test-Path -LiteralPath $latestYml) {
      $ymlSize = (Get-Item -LiteralPath $latestYml).Length
      Write-Host "    OK: $latestYml ($ymlSize bytes)" -ForegroundColor Green
    } else {
      throw "Khong tim thay file metadata: $latestYml"
    }
  }
} finally {
  Pop-Location
}
