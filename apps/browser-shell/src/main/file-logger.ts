import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync
} from 'node:fs';
import { join } from 'node:path';

export interface FileLogEntry {
  ts?: string;
  level: string;
  source: string;
  message: string;
}

export interface FileLoggerOptions {
  retentionDays?: number;
  maxFileBytes?: number;
  now?: () => Date;
}

const DEFAULT_RETENTION_DAYS = 14;
const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;
const SIZE_CHECK_INTERVAL = 200;
const LOG_FILE_RE = /^app-(\d{4}-\d{2}-\d{2})(?:\.\d+)?\.log$/;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function pad3(n: number): string {
  return String(n).padStart(3, '0');
}

function formatLocalDate(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function formatLocalTimestamp(d: Date): string {
  return `${formatLocalDate(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${pad3(d.getMilliseconds())}`;
}

export function formatLogLine(entry: FileLogEntry, now?: Date): string {
  let d: Date | null = null;
  if (entry.ts) {
    const parsed = new Date(entry.ts);
    if (!Number.isNaN(parsed.getTime())) {
      d = parsed;
    }
  }
  const effectiveDate = d ?? now ?? new Date();
  const tsStr = formatLocalTimestamp(effectiveDate);
  const levelStr = String(entry.level || 'info').toUpperCase();
  const sourceStr = String(entry.source || 'app');
  const messageStr = String(entry.message ?? '').replace(/\r?\n/g, ' | ');
  return `[${tsStr}] [${levelStr}] [${sourceStr}] ${messageStr}`;
}

export class FileLogger {
  private readonly logDir: string;
  private readonly retentionDays: number;
  private readonly maxFileBytes: number;
  private readonly now: () => Date;
  private currentDayKey: string | null = null;
  private writesSinceSizeCheck = 0;

  constructor(logDir: string, opts: FileLoggerOptions = {}) {
    this.logDir = logDir;
    this.retentionDays = opts.retentionDays ?? DEFAULT_RETENTION_DAYS;
    this.maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    this.now = opts.now ?? (() => new Date());
  }

  write(entry: FileLogEntry): void {
    try {
      const nowDate = this.now();
      const dayKey = formatLocalDate(nowDate);
      mkdirSync(this.logDir, { recursive: true });

      const activePath = join(this.logDir, `app-${dayKey}.log`);
      const isNewDay = this.currentDayKey !== dayKey;

      if (isNewDay) {
        this.currentDayKey = dayKey;
        this.writesSinceSizeCheck = 0;
        this.pruneOldLogs(nowDate);
        this.maybeRollover(activePath, dayKey);
      } else if (this.writesSinceSizeCheck >= SIZE_CHECK_INTERVAL) {
        this.writesSinceSizeCheck = 0;
        this.maybeRollover(activePath, dayKey);
      }

      const line = formatLogLine(entry, nowDate);
      appendFileSync(activePath, `${line}\n`, 'utf8');
      this.writesSinceSizeCheck += 1;
    } catch {
      // Logger errors must never crash or propagate to callers
    }
  }

  writeBanner(message: string): void {
    this.write({ level: 'info', source: 'app', message });
  }

  private maybeRollover(activePath: string, dayKey: string): void {
    let size = 0;
    try {
      size = statSync(activePath).size;
    } catch {
      return;
    }
    if (size < this.maxFileBytes) return;

    const backupPath = join(this.logDir, `app-${dayKey}.1.log`);
    try {
      rmSync(backupPath, { force: true });
    } catch {
      // ignore
    }
    try {
      renameSync(activePath, backupPath);
    } catch {
      // ignore
    }
  }

  private pruneOldLogs(nowDate: Date): void {
    let entries: string[];
    try {
      entries = readdirSync(this.logDir);
    } catch {
      return;
    }
    const todayMidnight = new Date(
      nowDate.getFullYear(),
      nowDate.getMonth(),
      nowDate.getDate()
    ).getTime();
    const maxAgeMs = Math.max(1, this.retentionDays) * 24 * 60 * 60 * 1000;

    for (const name of entries) {
      const match = LOG_FILE_RE.exec(name);
      if (!match) continue;
      const [y, m, d] = match[1].split('-').map(Number);
      const fileDayMs = new Date(y, m - 1, d).getTime();
      if (Number.isNaN(fileDayMs)) continue;
      if (todayMidnight - fileDayMs >= maxAgeMs) {
        try {
          rmSync(join(this.logDir, name), { force: true });
        } catch {
          // ignore
        }
      }
    }
  }
}
