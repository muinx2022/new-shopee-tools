import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppUpdateStatusDto } from '@new-shopee-tools/shared-contracts';
import {
  AppUpdaterService,
  buildApplyUpdatePowerShellScript,
  compareSemver,
  normalizeGithubRepo,
  parseLatestYml,
  parseSemver
} from '../src/main/app-updater';

function makeMzPayload(size = 2048, seed = 'nst-updater'): Buffer {
  const buf = Buffer.alloc(size, 0x41);
  buf[0] = 0x4d; // M
  buf[1] = 0x5a; // Z
  Buffer.from(seed, 'utf8').copy(buf, 64);
  return buf;
}

function sha512Base64(buf: Buffer): string {
  return createHash('sha512').update(buf).digest('base64');
}

async function startTestServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void
): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to resolve test server address');
  }
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

describe('app-updater pure helpers', () => {
  it('parseSemver and compareSemver handle v-prefix, prerelease, and metadata', () => {
    expect(parseSemver('v1.2.3')).toEqual({ major: 1, minor: 2, patch: 3, prerelease: [] });
    expect(parseSemver('V1.2.3-beta.1+build.42')).toEqual({
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: ['beta', '1']
    });
    expect(parseSemver('not-a-version')).toBeNull();

    expect(compareSemver('1.2.0', '1.2.0-beta.1')).toBe(1);
    expect(compareSemver('1.2.0-beta.1', '1.1.0')).toBe(1);
    expect(compareSemver('v1.2.0-beta.10', '1.2.0-beta.2')).toBe(1);
    expect(compareSemver('1.2.0-alpha', '1.2.0-beta')).toBe(-1);
    expect(compareSemver('v1.1.0', '1.1.0')).toBe(0);
    expect(compareSemver('1.0.9', '1.1.0')).toBe(-1);
  });

  it('normalizeGithubRepo accepts shorthand and full URLs and rejects invalid values', () => {
    expect(normalizeGithubRepo('muinx2022/new-shopee-tools')).toBe('muinx2022/new-shopee-tools');
    expect(normalizeGithubRepo('  https://github.com/muinx2022/new-shopee-tools.git/  ')).toBe(
      'muinx2022/new-shopee-tools'
    );
    expect(normalizeGithubRepo('http://github.com/Owner_1/Repo.2')).toBe('Owner_1/Repo.2');
    expect(normalizeGithubRepo('git@github.com:muinx2022/new-shopee-tools.git')).toBe(
      'muinx2022/new-shopee-tools'
    );

    expect(() => normalizeGithubRepo('')).toThrow();
    expect(() => normalizeGithubRepo('just-owner')).toThrow();
    expect(() => normalizeGithubRepo('a/b/c')).toThrow();
    expect(() => normalizeGithubRepo('../evil')).toThrow();
  });

  it('parseLatestYml parses single-line notes, block scalars, and selects .exe entry', () => {
    const literalYml = [
      'version: 1.2.0',
      'files:',
      '  - url: New-Shopee-Tools-Setup-1.2.0.exe.blockmap',
      '    sha512: BLOCKMAPHASH==',
      '    size: 123',
      '  - url: New-Shopee-Tools-Setup-1.2.0.exe',
      '    sha512: REALEXEHASH+1/2==',
      '    size: 4096',
      'path: New-Shopee-Tools-Setup-1.2.0.exe',
      'sha512: REALEXEHASH+1/2==',
      "releaseDate: '2026-12-29T04:00:00.000Z'",
      'releaseNotes: |',
      '  - Sua loi dong bo',
      '  - Them auto update',
      ''
    ].join('\r\n');

    const parsed = parseLatestYml(literalYml);
    expect(parsed.version).toBe('1.2.0');
    expect(parsed.path).toBe('New-Shopee-Tools-Setup-1.2.0.exe');
    expect(parsed.sha512).toBe('REALEXEHASH+1/2==');
    expect(parsed.size).toBe(4096);
    expect(parsed.releaseDate).toBe('2026-12-29T04:00:00.000Z');
    expect(parsed.releaseNotes).toBe('- Sua loi dong bo\n- Them auto update');
    expect(parsed.files).toHaveLength(2);

    const foldedYml = [
      'version: 1.3.0',
      'path: Setup-1.3.0.exe',
      'releaseNotes: >-',
      '  Dong mot',
      '  dong hai',
      '',
      '  Doan thu hai'
    ].join('\n');
    const parsedFolded = parseLatestYml(foldedYml);
    expect(parsedFolded.releaseNotes).toBe('Dong mot dong hai\nDoan thu hai');

    const singleLineYml = `version: 1.4.0\npath: Setup-1.4.0.exe\nreleaseNotes: "Cap nhat nho"`;
    expect(parseLatestYml(singleLineYml).releaseNotes).toBe('Cap nhat nho');

    expect(() => parseLatestYml('path: Setup.exe\n')).toThrow();
  });

  it('buildApplyUpdatePowerShellScript accepts parameterized paths and handles locking/relaunch', () => {
    const script = buildApplyUpdatePowerShellScript();
    expect(script).toContain('[int]$WaitPid');
    expect(script).toContain('[string]$InstallerPath');
    expect(script).toContain('[string]$AppExePath');
    expect(script).toContain('[string]$InstallDir');
    expect(script).toContain('[string]$LogPath');
    expect(script).toContain('Get-Process -Id $WaitPid');
    expect(script).toContain("'Shopee.Sidecar'");
    expect(script).toContain("'New Shopee Tools'");
    expect(script).toContain('Stop-Process -Id $p.Id -Force');
    expect(script).toContain("Start-Process -FilePath $InstallerPath -ArgumentList \"/S\" -Wait -PassThru");
    expect(script).toContain('Remove-Item -LiteralPath $InstallerPath');
    expect(script).toContain('Start-Process -FilePath $resolvedExe');
  });
});

describe('AppUpdaterService integration', () => {
  const tempDirs: string[] = [];
  const servers: Server[] = [];

  function makeDirs(): { userDataDir: string; tempDir: string } {
    const root = mkdtempSync(join(tmpdir(), 'nst-updater-test-'));
    tempDirs.push(root);
    return { userDataDir: join(root, 'userData'), tempDir: join(root, 'temp') };
  }

  afterEach(async () => {
    for (const srv of servers.splice(0)) {
      await new Promise<void>((r) => srv.close(() => r()));
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('auto-downloads valid latest.yml installer, verifies SHA-512 & MZ, and reuses cache on re-check', async () => {
    const payload = makeMzPayload(64 * 1024, 'release-1.2.0');
    const hash = sha512Base64(payload);
    let exeHits = 0;

    const { server, baseUrl } = await startTestServer((req, res) => {
      if (req.url === '/latest.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml; charset=utf-8' });
        res.end(
          [
            'version: 1.2.0',
            'files:',
            '  - url: New-Shopee-Tools-Setup-1.2.0.exe',
            `    sha512: ${hash}`,
            `    size: ${payload.length}`,
            'path: New-Shopee-Tools-Setup-1.2.0.exe',
            `sha512: ${hash}`,
            "releaseDate: '2026-12-29T05:00:00.000Z'",
            'releaseNotes: |',
            '  Cap nhat 1.2.0'
          ].join('\n')
        );
        return;
      }
      if (req.url === '/New-Shopee-Tools-Setup-1.2.0.exe') {
        exeHits += 1;
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(payload.length)
        });
        res.end(payload);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    servers.push(server);

    const dirs = makeDirs();
    const statuses: AppUpdateStatusDto[] = [];
    const updater = new AppUpdaterService({
      isPackaged: true,
      currentVersion: '1.1.0',
      userDataDir: dirs.userDataDir,
      tempDir: dirs.tempDir,
      feedBaseUrlOverride: baseUrl,
      githubApiBaseUrlOverride: baseUrl,
      onStatusChange: (s) => statuses.push(s),
      prepareForQuitAndInstall: async () => undefined,
      quitApp: () => undefined
    });

    const first = await updater.checkForUpdates({ manual: true });
    expect(first.stage).toBe('downloaded');
    expect(first.latestVersion).toBe('1.2.0');
    expect(first.releaseNotes).toBe('Cap nhat 1.2.0');
    expect(first.downloadPercent).toBe(100);
    expect(first.transferredBytes).toBe(payload.length);
    expect(first.downloadedFilePath).toBeTruthy();
    expect(existsSync(first.downloadedFilePath!)).toBe(true);
    expect(exeHits).toBe(1);
    expect(statuses.some((s) => s.stage === 'downloading')).toBe(true);

    // Second check should reuse cached installer without re-downloading
    const second = await updater.checkForUpdates({ manual: true });
    expect(second.stage).toBe('downloaded');
    expect(second.downloadedFilePath).toBe(first.downloadedFilePath);
    expect(exeHits).toBe(1);
  });

  it('rejects wrong SHA-512 and deletes temporary .part file', async () => {
    const payload = makeMzPayload(4096, 'bad-sha');
    const wrongHash = sha512Base64(Buffer.from('different-content'));

    const { server, baseUrl } = await startTestServer((req, res) => {
      if (req.url === '/latest.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml' });
        res.end(
          [
            'version: 1.2.0',
            'files:',
            '  - url: New-Shopee-Tools-Setup-1.2.0.exe',
            `    sha512: ${wrongHash}`,
            `    size: ${payload.length}`,
            'path: New-Shopee-Tools-Setup-1.2.0.exe',
            `sha512: ${wrongHash}`
          ].join('\n')
        );
        return;
      }
      if (req.url === '/New-Shopee-Tools-Setup-1.2.0.exe') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(payload);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(server);

    const dirs = makeDirs();
    const updater = new AppUpdaterService({
      isPackaged: true,
      currentVersion: '1.1.0',
      userDataDir: dirs.userDataDir,
      tempDir: dirs.tempDir,
      feedBaseUrlOverride: baseUrl,
      githubApiBaseUrlOverride: baseUrl,
      prepareForQuitAndInstall: async () => undefined,
      quitApp: () => undefined
    });

    const st = await updater.checkForUpdates({ manual: true });
    expect(st.stage).toBe('error');
    expect(st.error).toContain('SHA-512');
    const tmpSub = join(dirs.tempDir, 'new-shopee-tools-updater');
    expect(existsSync(tmpSub) ? readdirSync(tmpSub) : []).toEqual([]);
  });

  it('rejects HTML payload missing MZ signature and deletes temporary .part file', async () => {
    const html = Buffer.from('<!doctype html><html><body>Error page</body></html>', 'utf8');
    const hash = sha512Base64(html);

    const { server, baseUrl } = await startTestServer((req, res) => {
      if (req.url === '/latest.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml' });
        res.end(
          [
            'version: 1.2.0',
            'files:',
            '  - url: New-Shopee-Tools-Setup-1.2.0.exe',
            `    sha512: ${hash}`,
            `    size: ${html.length}`,
            'path: New-Shopee-Tools-Setup-1.2.0.exe',
            `sha512: ${hash}`
          ].join('\n')
        );
        return;
      }
      if (req.url === '/New-Shopee-Tools-Setup-1.2.0.exe') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(html);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(server);

    const dirs = makeDirs();
    const updater = new AppUpdaterService({
      isPackaged: true,
      currentVersion: '1.1.0',
      userDataDir: dirs.userDataDir,
      tempDir: dirs.tempDir,
      feedBaseUrlOverride: baseUrl,
      githubApiBaseUrlOverride: baseUrl,
      prepareForQuitAndInstall: async () => undefined,
      quitApp: () => undefined
    });

    const st = await updater.checkForUpdates({ manual: true });
    expect(st.stage).toBe('error');
    expect(st.error).toContain('MZ');
    const tmpSub = join(dirs.tempDir, 'new-shopee-tools-updater');
    expect(existsSync(tmpSub) ? readdirSync(tmpSub) : []).toEqual([]);
  });

  it('falls back to GitHub REST API when latest.yml returns 404, and handles 404 release as up-to-date', async () => {
    const payload = makeMzPayload(4096, 'api-fallback');
    let hasRelease = true;

    const { server, baseUrl } = await startTestServer((req, res) => {
      if (req.url === '/latest.yml') {
        res.writeHead(404);
        res.end('no latest.yml');
        return;
      }
      if (req.url === '/repos/muinx2022/new-shopee-tools/releases/latest') {
        if (!hasRelease) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ message: 'Not Found' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            tag_name: 'v1.5.0',
            body: 'Release from REST fallback',
            published_at: '2026-12-29T06:00:00Z',
            assets: [
              {
                name: 'New-Shopee-Tools-Setup-1.5.0.exe.blockmap',
                browser_download_url: `${baseUrl}/bad-blockmap`,
                size: 100
              },
              {
                name: 'uninstall.exe',
                browser_download_url: `${baseUrl}/bad-unins`,
                size: 200
              },
              {
                name: 'New-Shopee-Tools-Setup-1.5.0.exe',
                browser_download_url: `${baseUrl}/download/fallback.exe`,
                size: payload.length
              }
            ]
          })
        );
        return;
      }
      if (req.url === '/download/fallback.exe') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(payload);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(server);

    const dirs = makeDirs();
    const updater = new AppUpdaterService({
      isPackaged: true,
      currentVersion: '1.1.0',
      userDataDir: dirs.userDataDir,
      tempDir: dirs.tempDir,
      feedBaseUrlOverride: baseUrl,
      githubApiBaseUrlOverride: baseUrl,
      prepareForQuitAndInstall: async () => undefined,
      quitApp: () => undefined
    });

    const st1 = await updater.checkForUpdates({ manual: true });
    expect(st1.stage).toBe('downloaded');
    expect(st1.latestVersion).toBe('1.5.0');
    expect(st1.releaseNotes).toBe('Release from REST fallback');

    hasRelease = false;
    const dirs2 = makeDirs();
    const updater2 = new AppUpdaterService({
      isPackaged: true,
      currentVersion: '1.1.0',
      userDataDir: dirs2.userDataDir,
      tempDir: dirs2.tempDir,
      feedBaseUrlOverride: baseUrl,
      githubApiBaseUrlOverride: baseUrl,
      prepareForQuitAndInstall: async () => undefined,
      quitApp: () => undefined
    });

    const st2 = await updater2.checkForUpdates({ manual: true });
    expect(st2.stage).toBe('up-to-date');
    expect(st2.error).toBeNull();
  });

  it('installAndRestart calls prepareForQuitAndInstall BEFORE spawning detached PowerShell and quitting', async () => {
    const payload = makeMzPayload(2048, 'install-test');
    const hash = sha512Base64(payload);

    const { server, baseUrl } = await startTestServer((req, res) => {
      if (req.url === '/latest.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml' });
        res.end(
          [
            'version: 1.2.0',
            'files:',
            '  - url: New-Shopee-Tools-Setup-1.2.0.exe',
            `    sha512: ${hash}`,
            `    size: ${payload.length}`,
            'path: New-Shopee-Tools-Setup-1.2.0.exe',
            `sha512: ${hash}`
          ].join('\n')
        );
        return;
      }
      if (req.url === '/New-Shopee-Tools-Setup-1.2.0.exe') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(payload);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(server);

    const events: string[] = [];
    let spawnCommand = '';
    let spawnArgs: string[] = [];
    let spawnOpts: Record<string, unknown> = {};
    const unrefSpy = vi.fn();

    const dirs = makeDirs();
    const updater = new AppUpdaterService({
      isPackaged: true,
      currentVersion: '1.1.0',
      userDataDir: dirs.userDataDir,
      tempDir: dirs.tempDir,
      appExePath: 'C:\\Users\\Ng Xuan Mui\\AppData\\Local\\Programs\\new-shopee-tools\\New Shopee Tools.exe',
      feedBaseUrlOverride: baseUrl,
      githubApiBaseUrlOverride: baseUrl,
      spawnFn: ((cmd: string, args: string[], opts: Record<string, unknown>) => {
        events.push('spawn');
        spawnCommand = cmd;
        spawnArgs = args;
        spawnOpts = opts;
        const fake = new EventEmitter() as unknown as ReturnType<typeof import('node:child_process').spawn>;
        fake.unref = unrefSpy;
        return fake;
      }) as unknown as typeof import('node:child_process').spawn,
      prepareForQuitAndInstall: async () => {
        await new Promise((r) => setTimeout(r, 15));
        events.push('prepare');
      },
      quitApp: () => {
        events.push('quit');
      }
    });

    const dl = await updater.checkForUpdates({ manual: true });
    expect(dl.stage).toBe('downloaded');

    const res = await updater.installAndRestart();
    expect(res).toEqual({ ok: true, error: null });
    expect(events).toEqual(['prepare', 'spawn', 'quit']);
    expect(spawnCommand).toBe('powershell.exe');
    expect(spawnOpts).toMatchObject({ detached: true, stdio: 'ignore', windowsHide: true });
    expect(unrefSpy).toHaveBeenCalledTimes(1);

    const scriptFlagIdx = spawnArgs.indexOf('-File');
    expect(scriptFlagIdx).toBeGreaterThan(-1);
    const scriptPath = spawnArgs[scriptFlagIdx + 1];
    expect(existsSync(scriptPath)).toBe(true);
    const scriptText = readFileSync(scriptPath, 'utf8');
    expect(scriptText).toContain('Get-Process -Id $WaitPid');
    expect(scriptText).toContain('Shopee.Sidecar');
    expect(scriptText).toContain('New Shopee Tools');
    expect(scriptText).toContain('/S');
    expect(scriptText).toContain('Start-Process -FilePath $resolvedExe');
    // Ensure paths with spaces are passed via CLI args, not interpolated into script body
    expect(scriptText).not.toContain('Ng Xuan Mui');
    expect(spawnArgs).toContain(
      'C:\\Users\\Ng Xuan Mui\\AppData\\Local\\Programs\\new-shopee-tools\\New Shopee Tools.exe'
    );
  });

  it('persists config and blocks auto-download/install in dev mode', async () => {
    const dirs = makeDirs();
    const { server, baseUrl } = await startTestServer((req, res) => {
      if (req.url === '/latest.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml' });
        res.end('version: 2.0.0\npath: New-Shopee-Tools-Setup-2.0.0.exe\nreleaseNotes: Dev test');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(server);

    const devUpdater = new AppUpdaterService({
      isPackaged: false,
      currentVersion: '1.1.0',
      userDataDir: dirs.userDataDir,
      tempDir: dirs.tempDir,
      feedBaseUrlOverride: baseUrl,
      githubApiBaseUrlOverride: baseUrl,
      prepareForQuitAndInstall: async () => undefined,
      quitApp: () => undefined
    });

    const saved = devUpdater.saveConfig({
      githubRepo: 'https://github.com/muinx2022/new-shopee-tools.git',
      autoCheck: false,
      autoDownload: true
    });
    expect(saved).toEqual({
      githubRepo: 'muinx2022/new-shopee-tools',
      autoCheck: false,
      autoDownload: true
    });

    const check = await devUpdater.checkForUpdates({ manual: true });
    expect(check.stage).toBe('available');
    expect(check.latestVersion).toBe('2.0.0');
    expect(check.downloadedFilePath).toBeNull();

    const dl = await devUpdater.downloadUpdate();
    expect(dl.stage).toBe('unsupported');

    const inst = await devUpdater.installAndRestart();
    expect(inst.ok).toBe(false);

    // Verify reload from updater-config.json
    const reloaded = new AppUpdaterService({
      isPackaged: false,
      currentVersion: '1.1.0',
      userDataDir: dirs.userDataDir,
      tempDir: dirs.tempDir,
      prepareForQuitAndInstall: async () => undefined,
      quitApp: () => undefined
    });
    expect(reloaded.getConfig()).toEqual(saved);
    expect(existsSync(join(dirs.userDataDir, 'updater-config.json'))).toBe(true);
  });
});
