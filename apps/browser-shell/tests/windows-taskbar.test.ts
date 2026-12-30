import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  WINDOWS_APP_DESCRIPTION,
  WINDOWS_APP_DISPLAY_NAME,
  WINDOWS_APP_USER_MODEL_ID,
  applyWindowsTaskbarAppDetails,
  buildWindowsAppDetails,
  buildWindowsRelaunchCommand,
  stripTrailingPathSeparators,
  syncUnpackedWindowsShortcuts
} from '../src/main/windows-taskbar';

describe('windows-taskbar helpers', () => {
  it('stripTrailingPathSeparators trims whitespace and trailing slashes while preserving drive root', () => {
    expect(stripTrailingPathSeparators('D:\\')).toBe('D:\\');
    expect(stripTrailingPathSeparators('D:/')).toBe('D:/');
    expect(stripTrailingPathSeparators('  D:\\Projects\\new-shopee-tools\\  ')).toBe(
      'D:\\Projects\\new-shopee-tools'
    );
    expect(stripTrailingPathSeparators('D:/a/b///')).toBe('D:/a/b');
    expect(stripTrailingPathSeparators('')).toBe('');
  });

  it('buildWindowsRelaunchCommand & buildWindowsAppDetails handle unpacked and packaged modes', () => {
    const unpackedCmd = buildWindowsRelaunchCommand({
      isPackaged: false,
      execPath: 'D:\\repo\\node_modules\\electron\\dist\\electron.exe',
      browserShellDir: 'D:\\repo\\apps\\browser-shell\\'
    });
    expect(unpackedCmd).toBe(
      '"D:\\repo\\node_modules\\electron\\dist\\electron.exe" "D:\\repo\\apps\\browser-shell"'
    );

    const packagedCmd = buildWindowsRelaunchCommand({
      isPackaged: true,
      execPath: 'C:\\Program Files\\New Shopee Tools\\New Shopee Tools.exe',
      browserShellDir: 'ignored'
    });
    expect(packagedCmd).toBe('"C:\\Program Files\\New Shopee Tools\\New Shopee Tools.exe"');

    const details = buildWindowsAppDetails({
      isPackaged: false,
      execPath: 'D:\\repo\\electron.exe',
      browserShellDir: 'D:\\repo\\apps\\browser-shell',
      iconPath: 'D:\\repo\\assets\\new-shopee-tools.ico'
    });
    expect(details).toEqual({
      appId: WINDOWS_APP_USER_MODEL_ID,
      relaunchCommand: '"D:\\repo\\electron.exe" "D:\\repo\\apps\\browser-shell"',
      relaunchDisplayName: WINDOWS_APP_DISPLAY_NAME,
      appIconPath: 'D:\\repo\\assets\\new-shopee-tools.ico',
      appIconIndex: 0
    });

    const detailsNoIcon = buildWindowsAppDetails({
      isPackaged: true,
      execPath: 'C:\\App\\New Shopee Tools.exe',
      browserShellDir: ''
    });
    expect(detailsNoIcon).toEqual({
      appId: WINDOWS_APP_USER_MODEL_ID,
      relaunchCommand: '"C:\\App\\New Shopee Tools.exe"',
      relaunchDisplayName: WINDOWS_APP_DISPLAY_NAME
    });
  });

  it('applyWindowsTaskbarAppDetails only runs on win32 for non-destroyed windows and catches errors', () => {
    const setAppDetails = vi.fn();
    const details = buildWindowsAppDetails({
      isPackaged: false,
      execPath: 'D:\\electron.exe',
      browserShellDir: 'D:\\apps\\browser-shell'
    });

    expect(
      applyWindowsTaskbarAppDetails(
        { setAppDetails, isDestroyed: () => false },
        details,
        'win32'
      )
    ).toBe(true);
    expect(setAppDetails).toHaveBeenCalledWith(details);

    setAppDetails.mockClear();
    expect(
      applyWindowsTaskbarAppDetails(
        { setAppDetails, isDestroyed: () => false },
        details,
        'darwin'
      )
    ).toBe(false);
    expect(setAppDetails).not.toHaveBeenCalled();

    expect(
      applyWindowsTaskbarAppDetails(
        { setAppDetails, isDestroyed: () => true },
        details,
        'win32'
      )
    ).toBe(false);
    expect(setAppDetails).not.toHaveBeenCalled();

    const throwing = vi.fn(() => {
      throw new Error('boom');
    });
    expect(
      applyWindowsTaskbarAppDetails(
        { setAppDetails: throwing, isDestroyed: () => false },
        details,
        'win32'
      )
    ).toBe(false);
  });

  it('syncUnpackedWindowsShortcuts creates Start Menu, updates existing Desktop, repairs pinned taskbar with empty args, and skips packaged/smoke/NSIS', () => {
    const appDataDir = 'C:\\Users\\Test\\AppData\\Roaming';
    const desktopDir = 'C:\\Users\\Test\\Desktop';
    const startMenuPath = join(
      appDataDir,
      'Microsoft',
      'Windows',
      'Start Menu',
      'Programs',
      `${WINDOWS_APP_DISPLAY_NAME}.lnk`
    );
    const taskbarPath = join(
      appDataDir,
      'Microsoft',
      'Internet Explorer',
      'Quick Launch',
      'User Pinned',
      'TaskBar',
      `${WINDOWS_APP_DISPLAY_NAME}.lnk`
    );
    const desktopPath = join(desktopDir, `${WINDOWS_APP_DISPLAY_NAME}.lnk`);

    const expectedDetails = {
      target: 'D:\\repo\\electron.exe',
      args: '"D:\\repo\\apps\\browser-shell"',
      cwd: 'D:\\repo',
      description: WINDOWS_APP_DESCRIPTION,
      appUserModelId: WINDOWS_APP_USER_MODEL_ID,
      icon: 'D:\\repo\\assets\\new-shopee-tools.ico',
      iconIndex: 0
    };

    // Case 1: Start Menu missing, Desktop missing (must NOT create), Taskbar missing
    const write1 = vi.fn(() => true);
    const res1 = syncUnpackedWindowsShortcuts({
      platform: 'win32',
      isPackaged: false,
      execPath: 'D:\\repo\\electron.exe',
      browserShellDir: 'D:\\repo\\apps\\browser-shell\\',
      repoRootDir: 'D:\\repo\\',
      iconPath: 'D:\\repo\\assets\\new-shopee-tools.ico',
      appDataDir,
      desktopDir,
      exists: () => false,
      readShortcut: () => ({}),
      writeShortcut: write1
    });
    expect(res1).toEqual({
      startMenuUpdated: true,
      desktopUpdated: false,
      taskbarRepaired: false
    });
    expect(write1).toHaveBeenCalledTimes(1);
    expect(write1).toHaveBeenCalledWith(startMenuPath, 'create', expectedDetails);

    // Case 2: All 3 exist pointing to electron.exe, taskbar has empty args
    const write2 = vi.fn(() => true);
    const res2 = syncUnpackedWindowsShortcuts({
      platform: 'win32',
      isPackaged: false,
      execPath: 'D:\\repo\\electron.exe',
      browserShellDir: 'D:\\repo\\apps\\browser-shell',
      repoRootDir: 'D:\\repo',
      iconPath: 'D:\\repo\\assets\\new-shopee-tools.ico',
      appDataDir,
      desktopDir,
      exists: () => true,
      readShortcut: (p) =>
        p === taskbarPath
          ? { target: 'D:\\repo\\electron.exe', args: '   ' }
          : { target: 'D:\\repo\\electron.exe', args: '"old"' },
      writeShortcut: write2
    });
    expect(res2).toEqual({
      startMenuUpdated: true,
      desktopUpdated: true,
      taskbarRepaired: true
    });
    expect(write2).toHaveBeenCalledWith(startMenuPath, 'replace', expectedDetails);
    expect(write2).toHaveBeenCalledWith(taskbarPath, 'replace', expectedDetails);
    expect(write2).toHaveBeenCalledWith(desktopPath, 'replace', expectedDetails);

    // Case 3: NSIS installed shortcuts (New Shopee Tools.exe) MUST NOT be overwritten
    const write3 = vi.fn(() => true);
    const res3 = syncUnpackedWindowsShortcuts({
      platform: 'win32',
      isPackaged: false,
      execPath: 'D:\\repo\\electron.exe',
      browserShellDir: 'D:\\repo\\apps\\browser-shell',
      repoRootDir: 'D:\\repo',
      appDataDir,
      desktopDir,
      exists: () => true,
      readShortcut: () => ({
        target: 'C:\\Program Files\\New Shopee Tools\\New Shopee Tools.exe',
        args: ''
      }),
      writeShortcut: write3
    });
    expect(res3).toEqual({
      startMenuUpdated: false,
      desktopUpdated: false,
      taskbarRepaired: false
    });
    expect(write3).not.toHaveBeenCalled();

    // Case 4: Packaged / smoke test / non-win32 skipped completely
    for (const skipOpts of [
      { platform: 'win32' as const, isPackaged: true, isSmokeTest: false },
      { platform: 'win32' as const, isPackaged: false, isSmokeTest: true },
      { platform: 'linux' as const, isPackaged: false, isSmokeTest: false }
    ]) {
      const writeSkip = vi.fn(() => true);
      expect(
        syncUnpackedWindowsShortcuts({
          ...skipOpts,
          execPath: 'D:\\repo\\electron.exe',
          browserShellDir: 'D:\\repo\\apps\\browser-shell',
          repoRootDir: 'D:\\repo',
          appDataDir,
          desktopDir,
          exists: () => true,
          readShortcut: () => ({ target: 'D:\\repo\\electron.exe', args: '' }),
          writeShortcut: writeSkip
        })
      ).toEqual({
        startMenuUpdated: false,
        desktopUpdated: false,
        taskbarRepaired: false
      });
      expect(writeSkip).not.toHaveBeenCalled();
    }
  });
});
