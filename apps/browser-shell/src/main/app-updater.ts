import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  DEFAULT_UPDATER_GITHUB_REPO,
  type AppUpdateConfigDto,
  type AppUpdateStatusDto,
  type SaveAppUpdateConfigInput
} from '@new-shopee-tools/shared-contracts';

const DEFAULT_INITIAL_CHECK_DELAY_MS = 6_000;
const DEFAULT_CHECK_INTERVAL_MS = 30 * 60_000;
const PROGRESS_EMIT_INTERVAL_MS = 150;
const UPDATER_TEMP_SUBDIR = 'new-shopee-tools-updater';
const INSTALLER_PREFIX = 'New-Shopee-Tools-Setup-';
const CONFIG_FILE_NAME = 'updater-config.json';
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

export interface LatestYmlFileEntry {
  url: string;
  sha512: string | null;
  size: number | null;
}

export interface ParsedLatestYml {
  version: string;
  path: string | null;
  sha512: string | null;
  size: number | null;
  releaseDate: string | null;
  releaseNotes: string | null;
  files: LatestYmlFileEntry[];
}

interface PendingRelease {
  version: string;
  releaseNotes: string | null;
  releaseDate: string | null;
  fileName: string;
  candidateUrls: string[];
  sha512: string | null;
  size: number | null;
}

interface GithubReleaseAsset {
  name?: string;
  browser_download_url?: string;
  size?: number;
}

interface GithubReleaseResponse {
  tag_name?: string;
  name?: string;
  body?: string | null;
  published_at?: string | null;
  assets?: GithubReleaseAsset[];
}

export interface AppUpdaterOptions {
  isPackaged: boolean;
  currentVersion: string;
  userDataDir: string;
  tempDir: string;
  appExePath?: string;
  feedBaseUrlOverride?: string | null;
  githubApiBaseUrlOverride?: string | null;
  fetchFn?: typeof fetch;
  spawnFn?: typeof spawn;
  initialCheckDelayMs?: number;
  checkIntervalMs?: number;
  onStatusChange?: (status: AppUpdateStatusDto) => void;
  onLog?: (level: 'info' | 'warn' | 'error' | 'success', message: string) => void;
  prepareForQuitAndInstall: () => Promise<void>;
  quitApp: () => void;
}

export function parseSemver(raw: string): ParsedSemver | null {
  const cleaned = String(raw ?? '').trim().replace(/^[vV]/, '');
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/.exec(cleaned);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const prerelease = match[4] ? match[4].split('.').filter(Boolean) : [];
  return { major, minor, patch, prerelease };
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;

  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= aPre.length) return -1;
    if (i >= bPre.length) return 1;
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === bi) continue;

    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const na = Number(ai);
      const nb = Number(bi);
      if (na !== nb) return na < nb ? -1 : 1;
      continue;
    }
    if (aNum !== bNum) {
      return aNum ? -1 : 1;
    }
    return ai < bi ? -1 : 1;
  }
  return 0;
}

export function normalizeGithubRepo(input: string): string {
  let cleaned = String(input ?? '').trim();
  if (!cleaned) {
    throw new Error('GitHub repository không được để trống.');
  }
  cleaned = cleaned.replace(/\/+$/, '');
  cleaned = cleaned.replace(/^https?:\/\/github\.com\//i, '');
  cleaned = cleaned.replace(/^git@github\.com:/i, '');
  cleaned = cleaned.replace(/\.git$/i, '');
  cleaned = cleaned.replace(/^\/+|\/+$/g, '');

  if (!REPO_PATTERN.test(cleaned)) {
    throw new Error(
      `GitHub repository không hợp lệ: "${input}". Định dạng đúng: owner/repo (VD: ${DEFAULT_UPDATER_GITHUB_REPO}).`
    );
  }
  const [owner, repo] = cleaned.split('/');
  if (!owner || !repo || owner === '.' || owner === '..' || repo === '.' || repo === '..') {
    throw new Error(`GitHub repository không hợp lệ: "${input}".`);
  }
  return `${owner}/${repo}`;
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t')
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\');
  }
  return trimmed;
}

function parseBlockScalar(lines: string[], startIndex: number, indicator: string): { value: string; nextIndex: number } {
  const folded = indicator.startsWith('>');
  const chomp = indicator.endsWith('-') ? 'strip' : indicator.endsWith('+') ? 'keep' : 'clip';
  const rawBlockLines: string[] = [];
  let indent: number | null = null;
  let idx = startIndex;

  while (idx < lines.length) {
    const line = lines[idx];
    if (/^[ \t]*$/.test(line)) {
      rawBlockLines.push('');
      idx += 1;
      continue;
    }
    const leadingSpaces = line.match(/^( +)/)?.[1].length ?? 0;
    if (leadingSpaces === 0) {
      break;
    }
    if (indent === null) {
      indent = leadingSpaces;
    }
    if (leadingSpaces < indent) {
      break;
    }
    rawBlockLines.push(line.slice(indent));
    idx += 1;
  }

  let trailingBlanks = 0;
  while (rawBlockLines.length > 0 && rawBlockLines[rawBlockLines.length - 1] === '') {
    rawBlockLines.pop();
    trailingBlanks += 1;
  }

  let result = '';
  if (folded) {
    const paragraphs: string[] = [];
    let current: string[] = [];
    for (const ln of rawBlockLines) {
      if (ln === '') {
        if (current.length > 0) {
          paragraphs.push(current.join(' '));
          current = [];
        } else {
          paragraphs.push('');
        }
      } else {
        current.push(ln.trim());
      }
    }
    if (current.length > 0) {
      paragraphs.push(current.join(' '));
    }
    result = paragraphs.join('\n');
  } else {
    result = rawBlockLines.join('\n');
  }

  if (chomp === 'keep' && trailingBlanks > 0) {
    result += '\n'.repeat(trailingBlanks);
  }
  return { value: result.trim(), nextIndex: idx };
}

export function parseLatestYml(ymlText: string): ParsedLatestYml {
  const normalized = String(ymlText ?? '').replace(/^\uFEFF/, '');
  const lines = normalized.split(/\r?\n/);

  let version = '';
  let topPath: string | null = null;
  let topSha512: string | null = null;
  let releaseDate: string | null = null;
  let releaseNotes: string | null = null;
  const files: LatestYmlFileEntry[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim() || line.trimStart().startsWith('#')) {
      i += 1;
      continue;
    }

    if (/^files:\s*$/.test(line)) {
      i += 1;
      let currentFile: LatestYmlFileEntry | null = null;
      while (i < lines.length) {
        const sub = lines[i];
        if (!sub.trim() || sub.trimStart().startsWith('#')) {
          i += 1;
          continue;
        }
        if (!/^[ \t]/.test(sub)) {
          break;
        }
        const itemMatch = /^\s*-\s+([A-Za-z0-9_]+):\s*(.*)$/.exec(sub);
        if (itemMatch) {
          if (currentFile && currentFile.url) {
            files.push(currentFile);
          }
          currentFile = { url: '', sha512: null, size: null };
          const key = itemMatch[1];
          const val = unquoteYamlScalar(itemMatch[2]);
          if (key === 'url') currentFile.url = val;
          else if (key === 'sha512') currentFile.sha512 = val || null;
          else if (key === 'size') {
            const parsed = Number(val);
            currentFile.size = Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
          }
          i += 1;
          continue;
        }
        const propMatch = /^\s+([A-Za-z0-9_]+):\s*(.*)$/.exec(sub);
        if (propMatch && currentFile) {
          const key = propMatch[1];
          const val = unquoteYamlScalar(propMatch[2]);
          if (key === 'url') currentFile.url = val;
          else if (key === 'sha512') currentFile.sha512 = val || null;
          else if (key === 'size') {
            const parsed = Number(val);
            currentFile.size = Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
          }
        }
        i += 1;
      }
      if (currentFile && currentFile.url) {
        files.push(currentFile);
      }
      continue;
    }

    const kvMatch = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(line);
    if (kvMatch) {
      const key = kvMatch[1];
      const rawValue = kvMatch[2].trim();
      if (key === 'releaseNotes' && /^[|>][+-]?$/.test(rawValue)) {
        const block = parseBlockScalar(lines, i + 1, rawValue);
        releaseNotes = block.value || null;
        i = block.nextIndex;
        continue;
      }
      const value = unquoteYamlScalar(rawValue);
      if (key === 'version') {
        version = value;
      } else if (key === 'path') {
        topPath = value || null;
      } else if (key === 'sha512') {
        topSha512 = value || null;
      } else if (key === 'releaseDate') {
        releaseDate = value || null;
      } else if (key === 'releaseNotes') {
        releaseNotes = value || null;
      }
    }
    i += 1;
  }

  const exeEntry = files.find((f) => /\.exe$/i.test(f.url)) ?? null;
  const resolvedPath = exeEntry?.url || (topPath && /\.exe$/i.test(topPath) ? topPath : topPath);
  const resolvedSha512 = exeEntry?.sha512 ?? topSha512;
  const resolvedSize = exeEntry?.size ?? null;

  if (!version) {
    throw new Error('File latest.yml thiếu trường version.');
  }

  return {
    version,
    path: resolvedPath || null,
    sha512: resolvedSha512 || null,
    size: resolvedSize,
    releaseDate,
    releaseNotes,
    files
  };
}

export function buildApplyUpdatePowerShellScript(): string {
  return [
    'param(',
    '  [int]$WaitPid,',
    '  [string]$InstallerPath,',
    '  [string]$AppExePath,',
    '  [string]$InstallDir,',
    '  [string]$LogPath',
    ')',
    '',
    "$ErrorActionPreference = 'Continue'",
    '',
    'function Write-UpdateLog {',
    '  param([string]$Message)',
    '  try {',
    '    if (-not [string]::IsNullOrWhiteSpace($LogPath)) {',
    '      $logDir = Split-Path -Parent $LogPath',
    '      if ($logDir -and -not (Test-Path -LiteralPath $logDir)) {',
    '        New-Item -ItemType Directory -Path $logDir -Force | Out-Null',
    '      }',
    '      $ts = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss.fff")',
    '      Add-Content -LiteralPath $LogPath -Value "[$ts] $Message" -Encoding UTF8',
    '    }',
    '  } catch {}',
    '}',
    '',
    'function Get-LockingProcesses {',
    '  param([string]$Dir)',
    '  $result = @()',
    '  if ([string]::IsNullOrWhiteSpace($Dir)) { return $result }',
    "  $normDir = $Dir.TrimEnd('\\') + '\\'",
    "  foreach ($name in @('Shopee.Sidecar', 'New Shopee Tools')) {",
    '    $procs = Get-Process -Name $name -ErrorAction SilentlyContinue',
    '    foreach ($p in $procs) {',
    '      try {',
    '        $pPath = $p.Path',
    '        if ($pPath -and $pPath.StartsWith($normDir, [System.StringComparison]::OrdinalIgnoreCase)) {',
    '          $result += $p',
    '        }',
    '      } catch {}',
    '    }',
    '  }',
    '  return $result',
    '}',
    '',
    'Write-UpdateLog "Start apply-update: WaitPid=$WaitPid InstallerPath=$InstallerPath InstallDir=$InstallDir"',
    '',
    'if ($WaitPid -gt 0) {',
    '  $waitDeadline = (Get-Date).AddSeconds(25)',
    '  while ((Get-Date) -lt $waitDeadline) {',
    '    $alive = Get-Process -Id $WaitPid -ErrorAction SilentlyContinue',
    '    if (-not $alive) {',
    '      Write-UpdateLog "Main process PID=$WaitPid exited."',
    '      break',
    '    }',
    '    Start-Sleep -Milliseconds 300',
    '  }',
    '  if (Get-Process -Id $WaitPid -ErrorAction SilentlyContinue) {',
    '    Write-UpdateLog "Warning: PID=$WaitPid still alive after 25s."',
    '  }',
    '}',
    '',
    '$lockDeadline = (Get-Date).AddSeconds(5)',
    'while ((Get-Date) -lt $lockDeadline) {',
    '  $locks = @(Get-LockingProcesses -Dir $InstallDir)',
    '  if ($locks.Count -eq 0) { break }',
    '  Start-Sleep -Milliseconds 300',
    '}',
    '',
    '$remainingLocks = @(Get-LockingProcesses -Dir $InstallDir)',
    'foreach ($p in $remainingLocks) {',
    '  try {',
    '    Write-UpdateLog "Force stopping locking process: $($p.ProcessName) (PID=$($p.Id))"',
    '    Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue',
    '  } catch {',
    '    Write-UpdateLog "Failed to stop PID=$($p.Id): $($_.Exception.Message)"',
    '  }',
    '}',
    '',
    'if (-not (Test-Path -LiteralPath $InstallerPath)) {',
    '  Write-UpdateLog "Installer not found: $InstallerPath"',
    '  exit 2',
    '}',
    '',
    'Write-UpdateLog "Running NSIS silent installer: $InstallerPath /S"',
    '$proc = Start-Process -FilePath $InstallerPath -ArgumentList "/S" -Wait -PassThru',
    'if ($null -eq $proc -or $proc.ExitCode -ne 0) {',
    '  $code = if ($null -eq $proc) { 1 } else { $proc.ExitCode }',
    '  Write-UpdateLog "Installer failed with ExitCode=$code"',
    '  exit $code',
    '}',
    'Write-UpdateLog "Installer completed successfully (ExitCode=0)."',
    '',
    '$candidates = @()',
    'if (-not [string]::IsNullOrWhiteSpace($AppExePath)) { $candidates += $AppExePath }',
    "if (-not [string]::IsNullOrWhiteSpace($InstallDir)) { $candidates += (Join-Path $InstallDir 'New Shopee Tools.exe') }",
    "if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {",
    "  $candidates += (Join-Path $env:LOCALAPPDATA 'Programs\\new-shopee-tools\\New Shopee Tools.exe')",
    "  $candidates += (Join-Path $env:LOCALAPPDATA 'Programs\\New Shopee Tools\\New Shopee Tools.exe')",
    '}',
    '',
    '$resolvedExe = $null',
    'foreach ($cand in $candidates) {',
    '  if (-not [string]::IsNullOrWhiteSpace($cand) -and (Test-Path -LiteralPath $cand)) {',
    '    $resolvedExe = $cand',
    '    break',
    '  }',
    '}',
    '',
    'if ($resolvedExe) {',
    '  Write-UpdateLog "Relaunching app: $resolvedExe"',
    '  Start-Process -FilePath $resolvedExe -WorkingDirectory (Split-Path -Parent $resolvedExe)',
    '} else {',
    '  Write-UpdateLog "Warning: Could not find updated New Shopee Tools.exe to relaunch."',
    '}',
    '',
    'try {',
    '  if (Test-Path -LiteralPath $InstallerPath) {',
    '    Remove-Item -LiteralPath $InstallerPath -Force -ErrorAction SilentlyContinue',
    '    Write-UpdateLog "Cleaned up installer: $InstallerPath"',
    '  }',
    '} catch {',
    '  Write-UpdateLog "Cleanup warning: $($_.Exception.Message)"',
    '}',
    '',
    'Write-UpdateLog "apply-update finished."',
    'exit 0',
    ''
  ].join('\r\n');
}

function hasMzHeader(filePath: string): boolean {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.alloc(2);
    const bytesRead = readSync(fd, buf, 0, 2, 0);
    return bytesRead === 2 && buf[0] === 0x4d && buf[1] === 0x5a;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

async function computeFileSha512Base64(filePath: string): Promise<string> {
  return new Promise<string>((resolveHash, rejectHash) => {
    const hash = createHash('sha512');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', rejectHash);
    stream.on('end', () => resolveHash(hash.digest('base64')));
  });
}

function safeUnlink(filePath: string): void {
  try {
    if (existsSync(filePath)) {
      unlinkSync(filePath);
    }
  } catch {
    // ignore
  }
}

function sanitizeVersionForFile(version: string): string {
  return version.replace(/^[vV]/, '').replace(/[^0-9A-Za-z._-]/g, '_') || 'unknown';
}

function formatMb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export class AppUpdaterService {
  private readonly fetchImpl: typeof fetch;
  private readonly spawnImpl: typeof spawn;
  private readonly feedBaseUrlOverride: string | null;
  private readonly githubApiBaseUrl: string;
  private readonly initialCheckDelayMs: number;
  private readonly checkIntervalMs: number;
  private readonly configPath: string;
  private readonly updateTempDir: string;

  private config: AppUpdateConfigDto;
  private status: AppUpdateStatusDto;
  private pendingRelease: PendingRelease | null = null;
  private checkingPromise: Promise<AppUpdateStatusDto> | null = null;
  private downloadingPromise: Promise<AppUpdateStatusDto> | null = null;
  private initialTimer: NodeJS.Timeout | null = null;
  private intervalTimer: NodeJS.Timeout | null = null;
  private autoCheckActive = false;
  private disposed = false;

  constructor(private readonly options: AppUpdaterOptions) {
    this.fetchImpl = options.fetchFn ?? fetch;
    this.spawnImpl = options.spawnFn ?? spawn;
    const rawFeed = options.feedBaseUrlOverride ?? process.env.NEW_SHOPEE_TOOLS_UPDATE_FEED_URL ?? '';
    this.feedBaseUrlOverride = rawFeed.trim().replace(/\/+$/, '') || null;
    const rawApi =
      options.githubApiBaseUrlOverride ??
      process.env.NEW_SHOPEE_TOOLS_GITHUB_API_URL ??
      'https://api.github.com';
    this.githubApiBaseUrl = rawApi.trim().replace(/\/+$/, '') || 'https://api.github.com';
    this.initialCheckDelayMs = options.initialCheckDelayMs ?? DEFAULT_INITIAL_CHECK_DELAY_MS;
    this.checkIntervalMs = options.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS;
    this.configPath = join(options.userDataDir, CONFIG_FILE_NAME);
    this.updateTempDir = join(options.tempDir, UPDATER_TEMP_SUBDIR);

    this.config = this.loadConfig();
    this.status = {
      stage: 'idle',
      isPackaged: options.isPackaged,
      currentVersion: options.currentVersion,
      latestVersion: null,
      releaseNotes: null,
      releaseDate: null,
      downloadPercent: null,
      transferredBytes: 0,
      totalBytes: 0,
      downloadedFilePath: null,
      githubRepo: this.config.githubRepo,
      autoCheck: this.config.autoCheck,
      autoDownload: this.config.autoDownload,
      lastCheckedAt: null,
      error: null
    };
  }

  getStatus(): AppUpdateStatusDto {
    return { ...this.status };
  }

  getConfig(): AppUpdateConfigDto {
    return { ...this.config };
  }

  saveConfig(input: SaveAppUpdateConfigInput): AppUpdateConfigDto {
    const nextRepo =
      input.githubRepo !== undefined ? normalizeGithubRepo(input.githubRepo) : this.config.githubRepo;
    const nextAutoCheck =
      input.autoCheck !== undefined ? Boolean(input.autoCheck) : this.config.autoCheck;
    const nextAutoDownload =
      input.autoDownload !== undefined ? Boolean(input.autoDownload) : this.config.autoDownload;

    const repoChanged = nextRepo !== this.config.githubRepo;
    this.config = {
      githubRepo: nextRepo,
      autoCheck: nextAutoCheck,
      autoDownload: nextAutoDownload
    };

    try {
      mkdirSync(this.options.userDataDir, { recursive: true });
      writeFileSync(this.configPath, JSON.stringify(this.config, null, 2), 'utf8');
    } catch (err) {
      this.log('warn', `Không ghi được file cấu hình updater: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (repoChanged) {
      this.pendingRelease = null;
    }

    this.updateStatus({
      githubRepo: this.config.githubRepo,
      autoCheck: this.config.autoCheck,
      autoDownload: this.config.autoDownload,
      ...(repoChanged && this.status.stage !== 'downloading' && this.status.stage !== 'installing'
        ? {
            stage: 'idle',
            latestVersion: null,
            releaseNotes: null,
            releaseDate: null,
            downloadPercent: null,
            transferredBytes: 0,
            totalBytes: 0,
            downloadedFilePath: null,
            error: null
          }
        : {})
    });

    if (this.autoCheckActive) {
      this.stopTimers();
      if (this.options.isPackaged && this.config.autoCheck) {
        this.scheduleTimers();
      }
    }

    return this.getConfig();
  }

  startAutoCheck(): void {
    if (this.disposed || !this.options.isPackaged) return;
    this.autoCheckActive = true;
    this.stopTimers();
    if (!this.config.autoCheck) return;
    this.scheduleTimers();
  }

  dispose(): void {
    this.disposed = true;
    this.autoCheckActive = false;
    this.stopTimers();
  }

  async checkForUpdates(opts?: { manual?: boolean }): Promise<AppUpdateStatusDto> {
    if (this.disposed) return this.getStatus();
    if (this.status.stage === 'downloading' || this.status.stage === 'installing') {
      return this.getStatus();
    }
    if (this.checkingPromise) {
      return this.checkingPromise;
    }

    const manual = Boolean(opts?.manual);
    const promise = this.checkForUpdatesInternal(manual).finally(() => {
      if (this.checkingPromise === promise) {
        this.checkingPromise = null;
      }
    });
    this.checkingPromise = promise;
    return promise;
  }

  private async checkForUpdatesInternal(manual: boolean): Promise<AppUpdateStatusDto> {
    const repo = this.config.githubRepo;
    this.updateStatus({
      stage: 'checking',
      error: null
    });
    if (manual) {
      this.log('info', `Đang kiểm tra bản cập nhật từ ${repo}...`);
    }

    let candidate: PendingRelease | null = null;
    try {
      const result = await this.fetchLatestReleaseInfo(repo);
      if (result.kind === 'no-release') {
        this.pendingRelease = null;
        this.updateStatus({
          stage: 'up-to-date',
          latestVersion: null,
          releaseNotes: null,
          releaseDate: null,
          downloadPercent: null,
          transferredBytes: 0,
          totalBytes: 0,
          downloadedFilePath: null,
          lastCheckedAt: new Date().toISOString(),
          error: null
        });
        this.log('info', `Chưa có bản phát hành nào trên GitHub (${repo}).`);
        return this.getStatus();
      }
      candidate = result.release;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.updateStatus({
        stage: 'error',
        lastCheckedAt: new Date().toISOString(),
        error: `Kiểm tra cập nhật thất bại: ${message}`
      });
      this.log('warn', `Kiểm tra cập nhật thất bại: ${message}`);
      return this.getStatus();
    }

    const cmp = compareSemver(candidate.version, this.options.currentVersion);
    const checkedAt = new Date().toISOString();
    if (cmp <= 0) {
      this.pendingRelease = null;
      this.updateStatus({
        stage: 'up-to-date',
        latestVersion: candidate.version,
        releaseNotes: candidate.releaseNotes,
        releaseDate: candidate.releaseDate,
        downloadPercent: null,
        transferredBytes: 0,
        totalBytes: 0,
        downloadedFilePath: null,
        lastCheckedAt: checkedAt,
        error: null
      });
      if (manual) {
        this.log('success', `Đang dùng phiên bản mới nhất (v${this.options.currentVersion}).`);
      }
      return this.getStatus();
    }

    this.pendingRelease = candidate;

    if (!this.options.isPackaged) {
      this.updateStatus({
        stage: 'available',
        latestVersion: candidate.version,
        releaseNotes: candidate.releaseNotes,
        releaseDate: candidate.releaseDate,
        downloadPercent: null,
        transferredBytes: 0,
        totalBytes: candidate.size ?? 0,
        downloadedFilePath: null,
        lastCheckedAt: checkedAt,
        error: null
      });
      this.log(
        'info',
        `Phát hiện bản mới v${candidate.version}, nhưng đang chạy chế độ Dev nên không tự tải đè.`
      );
      return this.getStatus();
    }

    // Kiểm tra cache file bộ cài đã tải sẵn
    const finalPath = this.getInstallerPath(candidate.version);
    const cached = await this.verifyExistingInstaller(finalPath, candidate.size, candidate.sha512);
    if (cached.ok) {
      this.updateStatus({
        stage: 'downloaded',
        latestVersion: candidate.version,
        releaseNotes: candidate.releaseNotes,
        releaseDate: candidate.releaseDate,
        downloadPercent: 100,
        transferredBytes: cached.size,
        totalBytes: cached.size,
        downloadedFilePath: finalPath,
        lastCheckedAt: checkedAt,
        error: null
      });
      this.log(
        'success',
        `Bản cập nhật v${candidate.version} đã có sẵn trong bộ nhớ đệm (${formatMb(cached.size)}).`
      );
      return this.getStatus();
    }

    this.updateStatus({
      stage: 'available',
      latestVersion: candidate.version,
      releaseNotes: candidate.releaseNotes,
      releaseDate: candidate.releaseDate,
      downloadPercent: null,
      transferredBytes: 0,
      totalBytes: candidate.size ?? 0,
      downloadedFilePath: null,
      lastCheckedAt: checkedAt,
      error: null
    });
    this.log('info', `Phát hiện bản cập nhật mới v${candidate.version}.`);

    if (this.config.autoDownload) {
      return this.downloadUpdate();
    }
    return this.getStatus();
  }

  async downloadUpdate(): Promise<AppUpdateStatusDto> {
    if (!this.options.isPackaged) {
      this.updateStatus({
        stage: 'unsupported',
        error: 'Chế độ Dev không hỗ trợ tải/cài đè tự động. Hãy dùng bản cài đặt .exe.'
      });
      this.log('info', 'Bỏ qua tải cập nhật vì ứng dụng đang chạy ở chế độ Dev.');
      return this.getStatus();
    }

    if (this.status.stage === 'installing') {
      return this.getStatus();
    }
    if (this.downloadingPromise) {
      return this.downloadingPromise;
    }

    const candidate = this.pendingRelease;
    if (!candidate) {
      this.updateStatus({
        stage: 'error',
        error: 'Chưa có thông tin bản cập nhật mới để tải.'
      });
      return this.getStatus();
    }

    const promise = this.downloadUpdateInternal(candidate).finally(() => {
      if (this.downloadingPromise === promise) {
        this.downloadingPromise = null;
      }
    });
    this.downloadingPromise = promise;
    return promise;
  }

  private async downloadUpdateInternal(candidate: PendingRelease): Promise<AppUpdateStatusDto> {
    mkdirSync(this.updateTempDir, { recursive: true });
    const finalPath = this.getInstallerPath(candidate.version);
    const partPath = `${finalPath}.part`;

    // Cache reuse
    const cached = await this.verifyExistingInstaller(finalPath, candidate.size, candidate.sha512);
    if (cached.ok) {
      this.cleanupOldInstallers(finalPath);
      this.updateStatus({
        stage: 'downloaded',
        latestVersion: candidate.version,
        releaseNotes: candidate.releaseNotes,
        releaseDate: candidate.releaseDate,
        downloadPercent: 100,
        transferredBytes: cached.size,
        totalBytes: cached.size,
        downloadedFilePath: finalPath,
        error: null
      });
      this.log('success', `Dùng lại bộ cài v${candidate.version} đã tải sẵn (${formatMb(cached.size)}).`);
      return this.getStatus();
    }

    this.updateStatus({
      stage: 'downloading',
      latestVersion: candidate.version,
      releaseNotes: candidate.releaseNotes,
      releaseDate: candidate.releaseDate,
      downloadPercent: 0,
      transferredBytes: 0,
      totalBytes: candidate.size ?? 0,
      downloadedFilePath: null,
      error: null
    });

    let lastHttpError: string | null = null;
    for (const url of candidate.candidateUrls) {
      safeUnlink(partPath);
      this.log('info', `Đang tải bộ cài v${candidate.version}: ${url}`);

      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          headers: { 'User-Agent': `NewShopeeTools-Updater/${this.options.currentVersion}` },
          redirect: 'follow'
        });
      } catch (err) {
        lastHttpError = err instanceof Error ? err.message : String(err);
        continue;
      }

      if (!res.ok) {
        lastHttpError = `HTTP ${res.status} từ ${url}`;
        if (res.status === 404 || res.status >= 500) {
          continue;
        }
        break;
      }

      if (!res.body) {
        lastHttpError = 'Phản hồi tải bộ cài không có dữ liệu.';
        continue;
      }

      try {
        const result = await this.streamAndVerifyInstaller(res, partPath, candidate);
        if (existsSync(finalPath)) {
          safeUnlink(finalPath);
        }
        renameSync(partPath, finalPath);
        this.cleanupOldInstallers(finalPath);

        this.updateStatus({
          stage: 'downloaded',
          downloadPercent: 100,
          transferredBytes: result.bytesWritten,
          totalBytes: result.bytesWritten,
          downloadedFilePath: finalPath,
          error: null
        });
        this.log(
          'success',
          `Đã tải và xác thực bộ cài v${candidate.version} (${formatMb(result.bytesWritten)}). Sẵn sàng cài đè.`
        );
        return this.getStatus();
      } catch (err) {
        safeUnlink(partPath);
        const msg = err instanceof Error ? err.message : String(err);
        this.updateStatus({
          stage: 'error',
          downloadPercent: null,
          transferredBytes: 0,
          downloadedFilePath: null,
          error: msg
        });
        this.log('error', `Tải bản cập nhật v${candidate.version} thất bại: ${msg}`);
        return this.getStatus();
      }
    }

    safeUnlink(partPath);
    const failMsg = `Không tải được bộ cài v${candidate.version}: ${lastHttpError ?? 'Không có URL hợp lệ.'}`;
    this.updateStatus({
      stage: 'error',
      downloadPercent: null,
      transferredBytes: 0,
      downloadedFilePath: null,
      error: failMsg
    });
    this.log('error', failMsg);
    return this.getStatus();
  }

  private async streamAndVerifyInstaller(
    res: Response,
    partPath: string,
    candidate: PendingRelease
  ): Promise<{ bytesWritten: number }> {
    const contentLengthHeader = Number(res.headers.get('content-length') ?? '');
    const declaredHeaderSize =
      Number.isFinite(contentLengthHeader) && contentLengthHeader > 0 ? contentLengthHeader : 0;
    const expectedSize = candidate.size && candidate.size > 0 ? candidate.size : 0;
    const progressTotal = expectedSize > 0 ? expectedSize : declaredHeaderSize;

    const hash = createHash('sha512');
    const writeStream = createWriteStream(partPath);
    const streamErrorPromise = new Promise<never>((_resolve, reject) => {
      writeStream.once('error', reject);
    });

    const reader = res.body!.getReader();
    let bytesWritten = 0;
    let firstBytes = Buffer.alloc(0);
    let lastEmitMs = 0;

    try {
      for (;;) {
        const { done, value } = await Promise.race([reader.read(), streamErrorPromise]);
        if (done) break;
        if (!value || value.byteLength === 0) continue;

        const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        if (firstBytes.length < 2) {
          const need = 2 - firstBytes.length;
          firstBytes = Buffer.concat([firstBytes, chunk.subarray(0, need)]);
        }

        hash.update(chunk);
        bytesWritten += chunk.byteLength;

        if (!writeStream.write(chunk)) {
          await new Promise<void>((resolveDrain, rejectDrain) => {
            const onError = (err: Error) => {
              writeStream.removeListener('drain', onDrain);
              rejectDrain(err);
            };
            const onDrain = () => {
              writeStream.removeListener('error', onError);
              resolveDrain();
            };
            writeStream.once('drain', onDrain);
            writeStream.once('error', onError);
          });
        }

        const now = Date.now();
        if (now - lastEmitMs >= PROGRESS_EMIT_INTERVAL_MS) {
          lastEmitMs = now;
          const pct =
            progressTotal > 0 ? Math.min(99, Math.round((bytesWritten / progressTotal) * 100)) : null;
          this.updateStatus({
            downloadPercent: pct,
            transferredBytes: bytesWritten,
            totalBytes: progressTotal
          });
        }
      }

      await new Promise<void>((resolveFinish, rejectFinish) => {
        writeStream.once('error', rejectFinish);
        writeStream.once('finish', () => resolveFinish());
        writeStream.end();
      });
    } catch (err) {
      try {
        await reader.cancel();
      } catch {
        // ignore
      }
      writeStream.destroy();
      throw err;
    }

    if (firstBytes.length < 2 || firstBytes[0] !== 0x4d || firstBytes[1] !== 0x5a) {
      throw new Error('File tải về không phải bộ cài Windows hợp lệ (thiếu chữ ký MZ).');
    }

    if (expectedSize > 0 && bytesWritten !== expectedSize) {
      throw new Error(
        `Kích thước bộ cài không khớp (nhận ${bytesWritten} byte, kỳ vọng ${expectedSize} byte).`
      );
    }

    if (candidate.sha512) {
      const actualSha512 = hash.digest('base64');
      if (actualSha512 !== candidate.sha512) {
        throw new Error('Mã băm SHA-512 của bộ cài không khớp — đã huỷ và xoá file tạm.');
      }
    }

    return { bytesWritten };
  }

  async installAndRestart(): Promise<{ ok: boolean; error: string | null }> {
    if (!this.options.isPackaged) {
      this.updateStatus({
        stage: 'unsupported',
        error: 'Chế độ Dev không hỗ trợ cài đè tự động.'
      });
      return { ok: false, error: 'Chế độ Dev không hỗ trợ cài đè tự động.' };
    }

    const installerPath = this.status.downloadedFilePath;
    if (this.status.stage !== 'downloaded' || !installerPath) {
      return { ok: false, error: 'Chưa có bộ cài nào sẵn sàng để cài đặt.' };
    }

    if (!existsSync(installerPath) || !hasMzHeader(installerPath)) {
      const msg = 'File bộ cài không còn tồn tại hoặc bị hỏng (thiếu chữ ký MZ). Vui lòng tải lại.';
      this.updateStatus({
        stage: 'error',
        downloadedFilePath: null,
        error: msg
      });
      return { ok: false, error: msg };
    }

    const appExePath = this.options.appExePath ?? process.execPath;
    const installDir = dirname(appExePath);
    const scriptPath = join(this.updateTempDir, 'apply-update.ps1');
    const logPath = join(this.updateTempDir, 'apply-update.log');

    this.updateStatus({ stage: 'installing', error: null });
    this.log('info', `Đang chuẩn bị đóng ứng dụng và cài đè bản v${this.status.latestVersion}...`);

    try {
      mkdirSync(this.updateTempDir, { recursive: true });
      writeFileSync(scriptPath, '\uFEFF' + buildApplyUpdatePowerShellScript(), 'utf8');

      // Dừng sidecar/tabs/schedulers TRƯỚC khi spawn PowerShell
      await this.options.prepareForQuitAndInstall();

      const args = [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-WindowStyle',
        'Hidden',
        '-File',
        scriptPath,
        '-WaitPid',
        String(process.pid),
        '-InstallerPath',
        installerPath,
        '-AppExePath',
        appExePath,
        '-InstallDir',
        installDir,
        '-LogPath',
        logPath
      ];

      const child = this.spawnImpl('powershell.exe', args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      });
      child.unref?.();

      this.options.quitApp();
      return { ok: true, error: null };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.updateStatus({
        stage: 'error',
        error: `Không thể khởi chạy trình cài đè: ${msg}`
      });
      this.log('error', `Không thể khởi chạy trình cài đè: ${msg}`);
      return { ok: false, error: msg };
    }
  }

  private async fetchLatestReleaseInfo(
    repo: string
  ): Promise<{ kind: 'ok'; release: PendingRelease } | { kind: 'no-release' }> {
    const feedBase =
      this.feedBaseUrlOverride ?? `https://github.com/${repo}/releases/latest/download`;
    const latestYmlUrl = `${feedBase}/latest.yml`;

    // Tầng 1: latest.yml (zero rate-limit CDN GitHub hoặc feed override)
    try {
      const res = await this.fetchImpl(latestYmlUrl, {
        headers: {
          'User-Agent': `NewShopeeTools-Updater/${this.options.currentVersion}`,
          Accept: 'text/yaml, text/plain, */*'
        },
        redirect: 'follow'
      });
      if (res.ok) {
        const ymlText = await res.text();
        const parsed = parseLatestYml(ymlText);
        if (!parsed.path || !/\.exe$/i.test(parsed.path)) {
          throw new Error('latest.yml không chỉ định file bộ cài .exe.');
        }
        const fileName = basename(parsed.path);
        const encodedFile = encodeURIComponent(fileName);
        const cleanVersion = parsed.version.replace(/^[vV]/, '');
        const candidateUrls = this.feedBaseUrlOverride
          ? [`${this.feedBaseUrlOverride}/${encodedFile}`]
          : [
              `https://github.com/${repo}/releases/download/v${encodeURIComponent(cleanVersion)}/${encodedFile}`,
              `https://github.com/${repo}/releases/download/${encodeURIComponent(cleanVersion)}/${encodedFile}`,
              `https://github.com/${repo}/releases/latest/download/${encodedFile}`
            ];

        return {
          kind: 'ok',
          release: {
            version: cleanVersion,
            releaseNotes: parsed.releaseNotes,
            releaseDate: parsed.releaseDate,
            fileName,
            candidateUrls,
            sha512: parsed.sha512,
            size: parsed.size
          }
        };
      }
      if (res.status !== 404) {
        this.log('warn', `latest.yml trả HTTP ${res.status}, chuyển sang fallback GitHub API.`);
      }
    } catch (err) {
      this.log(
        'warn',
        `Không đọc được latest.yml (${err instanceof Error ? err.message : String(err)}), chuyển sang fallback GitHub API.`
      );
    }

    // Tầng 2: Fallback GitHub REST API
    const apiUrl = `${this.githubApiBaseUrl}/repos/${repo}/releases/latest`;
    const apiRes = await this.fetchImpl(apiUrl, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `NewShopeeTools-Updater/${this.options.currentVersion}`
      },
      redirect: 'follow'
    });

    if (apiRes.status === 404) {
      return { kind: 'no-release' };
    }
    if (!apiRes.ok) {
      throw new Error(`GitHub API trả HTTP ${apiRes.status}.`);
    }

    const data = (await apiRes.json()) as GithubReleaseResponse;
    const rawTag = String(data.tag_name ?? data.name ?? '').trim();
    const version = rawTag.replace(/^[vV]/, '');
    if (!version || !parseSemver(version)) {
      throw new Error(`Phiên bản release từ GitHub API không hợp lệ: "${rawTag}".`);
    }

    const assets = Array.isArray(data.assets) ? data.assets : [];
    const exeAssets = assets.filter((a) => {
      const name = String(a?.name ?? '').trim();
      if (!name || !a?.browser_download_url) return false;
      const lower = name.toLowerCase();
      if (lower.endsWith('.blockmap')) return false;
      if (lower.startsWith('unins')) return false;
      return lower.endsWith('.exe');
    });

    const chosen =
      exeAssets.find((a) => String(a.name ?? '').toLowerCase().includes('setup')) ?? exeAssets[0];
    if (!chosen || !chosen.browser_download_url || !chosen.name) {
      throw new Error(`Release v${version} không có file bộ cài .exe đính kèm.`);
    }

    return {
      kind: 'ok',
      release: {
        version,
        releaseNotes: data.body?.trim() ? data.body.trim() : null,
        releaseDate: data.published_at ?? null,
        fileName: chosen.name,
        candidateUrls: [chosen.browser_download_url],
        sha512: null,
        size: typeof chosen.size === 'number' && chosen.size > 0 ? chosen.size : null
      }
    };
  }

  private async verifyExistingInstaller(
    filePath: string,
    expectedSize: number | null,
    expectedSha512: string | null
  ): Promise<{ ok: boolean; size: number }> {
    if (!existsSync(filePath)) return { ok: false, size: 0 };
    let size = 0;
    try {
      size = statSync(filePath).size;
    } catch {
      return { ok: false, size: 0 };
    }
    if (size <= 2 || !hasMzHeader(filePath)) {
      return { ok: false, size: 0 };
    }
    if (expectedSize && expectedSize > 0 && size !== expectedSize) {
      return { ok: false, size: 0 };
    }
    if (expectedSha512) {
      try {
        const actual = await computeFileSha512Base64(filePath);
        if (actual !== expectedSha512) {
          return { ok: false, size: 0 };
        }
      } catch {
        return { ok: false, size: 0 };
      }
    }
    return { ok: true, size };
  }

  private cleanupOldInstallers(keepPath: string): void {
    try {
      if (!existsSync(this.updateTempDir)) return;
      const keepName = basename(keepPath).toLowerCase();
      for (const name of readdirSync(this.updateTempDir)) {
        const lower = name.toLowerCase();
        if (lower === keepName) continue;
        if (
          name.startsWith(INSTALLER_PREFIX) &&
          (lower.endsWith('.exe') || lower.endsWith('.exe.part'))
        ) {
          safeUnlink(join(this.updateTempDir, name));
        }
      }
    } catch {
      // ignore cleanup failures
    }
  }

  private getInstallerPath(version: string): string {
    return join(this.updateTempDir, `${INSTALLER_PREFIX}${sanitizeVersionForFile(version)}.exe`);
  }

  private loadConfig(): AppUpdateConfigDto {
    const defaults: AppUpdateConfigDto = {
      githubRepo: DEFAULT_UPDATER_GITHUB_REPO,
      autoCheck: true,
      autoDownload: true
    };
    if (!existsSync(this.configPath)) return defaults;
    try {
      const raw = JSON.parse(readFileSync(this.configPath, 'utf8')) as Partial<AppUpdateConfigDto>;
      let githubRepo = defaults.githubRepo;
      if (typeof raw.githubRepo === 'string' && raw.githubRepo.trim()) {
        try {
          githubRepo = normalizeGithubRepo(raw.githubRepo);
        } catch {
          githubRepo = defaults.githubRepo;
        }
      }
      return {
        githubRepo,
        autoCheck: typeof raw.autoCheck === 'boolean' ? raw.autoCheck : defaults.autoCheck,
        autoDownload: typeof raw.autoDownload === 'boolean' ? raw.autoDownload : defaults.autoDownload
      };
    } catch {
      return defaults;
    }
  }

  private scheduleTimers(): void {
    this.initialTimer = setTimeout(() => {
      this.initialTimer = null;
      void this.checkForUpdates({ manual: false });
    }, this.initialCheckDelayMs);
    this.initialTimer.unref?.();

    this.intervalTimer = setInterval(() => {
      void this.checkForUpdates({ manual: false });
    }, this.checkIntervalMs);
    this.intervalTimer.unref?.();
  }

  private stopTimers(): void {
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
  }

  private updateStatus(patch: Partial<AppUpdateStatusDto>): void {
    this.status = { ...this.status, ...patch };
    this.options.onStatusChange?.(this.getStatus());
  }

  private log(level: 'info' | 'warn' | 'error' | 'success', message: string): void {
    this.options.onLog?.(level, message);
  }
}
