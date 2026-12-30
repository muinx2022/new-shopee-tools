import { join } from 'node:path';

export const WINDOWS_APP_USER_MODEL_ID = 'com.newshopeetools.browser';
export const WINDOWS_APP_DISPLAY_NAME = 'New Shopee Tools';
export const WINDOWS_APP_DESCRIPTION = 'New Shopee Tools — Trình duyệt đa hồ sơ Shopee';

export function stripTrailingPathSeparators(rawPath: string): string {
  const trimmed = String(rawPath ?? '').trim();
  if (!trimmed) return '';
  if (/^[a-zA-Z]:[\\/]$/.test(trimmed)) return trimmed;
  return trimmed.replace(/[\\/]+$/, '');
}

export function buildWindowsRelaunchCommand(opts: {
  isPackaged: boolean;
  execPath: string;
  browserShellDir: string;
}): string {
  const exec = stripTrailingPathSeparators(opts.execPath);
  if (opts.isPackaged) {
    return `"${exec}"`;
  }
  const dir = stripTrailingPathSeparators(opts.browserShellDir);
  return `"${exec}" "${dir}"`;
}

export function buildWindowsAppDetails(opts: {
  isPackaged: boolean;
  execPath: string;
  browserShellDir: string;
  iconPath?: string;
}): Electron.AppDetailsOptions {
  return {
    appId: WINDOWS_APP_USER_MODEL_ID,
    relaunchCommand: buildWindowsRelaunchCommand(opts),
    relaunchDisplayName: WINDOWS_APP_DISPLAY_NAME,
    ...(opts.iconPath ? { appIconPath: opts.iconPath, appIconIndex: 0 } : {})
  };
}

export function applyWindowsTaskbarAppDetails(
  win: Pick<Electron.BrowserWindow, 'setAppDetails' | 'isDestroyed'>,
  details: Electron.AppDetailsOptions,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (platform !== 'win32') return false;
  if (!win || win.isDestroyed() || typeof win.setAppDetails !== 'function') return false;
  try {
    win.setAppDetails(details);
    return true;
  } catch {
    return false;
  }
}

export function syncUnpackedWindowsShortcuts(opts: {
  platform?: NodeJS.Platform;
  isPackaged: boolean;
  isSmokeTest?: boolean;
  execPath: string;
  browserShellDir: string;
  repoRootDir: string;
  iconPath?: string;
  appDataDir?: string;
  desktopDir?: string;
  exists: (p: string) => boolean;
  readShortcut: (p: string) => { target?: string; args?: string };
  writeShortcut: (
    p: string,
    operation: 'create' | 'update' | 'replace',
    details: Electron.ShortcutDetails
  ) => boolean;
}): { startMenuUpdated: boolean; desktopUpdated: boolean; taskbarRepaired: boolean } {
  const result = {
    startMenuUpdated: false,
    desktopUpdated: false,
    taskbarRepaired: false
  };
  if ((opts.platform ?? process.platform) !== 'win32' || opts.isPackaged || opts.isSmokeTest) {
    return result;
  }

  const isElectronExeTarget = (t?: string) => !t || /[\\/]electron\.exe$/i.test(t.trim());
  const safeRead = (p: string): { target?: string; args?: string } | null => {
    try {
      return opts.readShortcut(p) ?? {};
    } catch {
      return null;
    }
  };
  const safeWrite = (
    p: string,
    op: 'create' | 'update' | 'replace',
    details: Electron.ShortcutDetails
  ): boolean => {
    try {
      return Boolean(opts.writeShortcut(p, op, details));
    } catch {
      return false;
    }
  };

  const details: Electron.ShortcutDetails = {
    target: opts.execPath,
    args: `"${stripTrailingPathSeparators(opts.browserShellDir)}"`,
    cwd: stripTrailingPathSeparators(opts.repoRootDir),
    description: WINDOWS_APP_DESCRIPTION,
    appUserModelId: WINDOWS_APP_USER_MODEL_ID,
    ...(opts.iconPath ? { icon: opts.iconPath, iconIndex: 0 } : {})
  };

  if (opts.appDataDir) {
    const startMenuPath = join(
      opts.appDataDir,
      'Microsoft',
      'Windows',
      'Start Menu',
      'Programs',
      `${WINDOWS_APP_DISPLAY_NAME}.lnk`
    );
    if (!opts.exists(startMenuPath)) {
      result.startMenuUpdated = safeWrite(startMenuPath, 'create', details);
    } else {
      const existing = safeRead(startMenuPath);
      if (existing && isElectronExeTarget(existing.target)) {
        result.startMenuUpdated = safeWrite(startMenuPath, 'replace', details);
      }
    }

    const taskbarPath = join(
      opts.appDataDir,
      'Microsoft',
      'Internet Explorer',
      'Quick Launch',
      'User Pinned',
      'TaskBar',
      `${WINDOWS_APP_DISPLAY_NAME}.lnk`
    );
    if (opts.exists(taskbarPath)) {
      const existing = safeRead(taskbarPath);
      if (existing && isElectronExeTarget(existing.target) && !existing.args?.trim()) {
        result.taskbarRepaired = safeWrite(taskbarPath, 'replace', details);
      }
    }
  }

  if (opts.desktopDir) {
    const desktopPath = join(opts.desktopDir, `${WINDOWS_APP_DISPLAY_NAME}.lnk`);
    if (opts.exists(desktopPath)) {
      const existing = safeRead(desktopPath);
      if (existing && isElectronExeTarget(existing.target)) {
        result.desktopUpdated = safeWrite(desktopPath, 'replace', details);
      }
    }
  }

  return result;
}
