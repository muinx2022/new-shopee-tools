import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FileLogger, formatLogLine } from '../src/main/file-logger';

const tempDirs: string[] = [];

function createTempLogDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'shopee-file-logger-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('formatLogLine', () => {
  it('formats local timestamp and sanitizes embedded newlines', () => {
    const localDate = new Date(2026, 11, 31, 0, 11, 45, 123);
    const line = formatLogLine(
      {
        level: 'warn',
        source: 'live-video',
        message: 'line 1\nline 2\r\nline 3'
      },
      localDate
    );
    expect(line).toBe('[2026-12-31 00:11:45.123] [WARN] [live-video] line 1 | line 2 | line 3');
  });

  it('uses entry.ts when valid and falls back to now when invalid', () => {
    const expected = new Date(2026, 5, 15, 8, 5, 9, 42);
    const validLine = formatLogLine({
      ts: expected.toISOString(),
      level: 'info',
      source: 'app',
      message: 'hello'
    });
    expect(validLine).toBe('[2026-06-15 08:05:09.042] [INFO] [app] hello');

    const fallback = new Date(2026, 0, 2, 3, 4, 5, 6);
    const invalidTsLine = formatLogLine(
      {
        ts: 'not-a-date',
        level: 'error',
        source: 'sys',
        message: 'boom'
      },
      fallback
    );
    expect(invalidTsLine).toBe('[2026-01-02 03:04:05.006] [ERROR] [sys] boom');
  });
});

describe('FileLogger', () => {
  it('creates daily app-YYYY-MM-DD.log and appends formatted lines', () => {
    const logDir = createTempLogDir();
    const fixedNow = new Date(2026, 11, 31, 9, 30, 0, 0);
    const logger = new FileLogger(logDir, { now: () => fixedNow });

    logger.write({ level: 'info', source: 'marketing', message: 'Started run' });
    logger.writeBanner('App started v1.0.0 pid=123');

    const filePath = join(logDir, 'app-2026-12-31.log');
    const content = readFileSync(filePath, 'utf8');
    const lines = content.trim().split('\n');
    expect(lines).toEqual([
      '[2026-12-31 09:30:00.000] [INFO] [marketing] Started run',
      '[2026-12-31 09:30:00.000] [INFO] [app] App started v1.0.0 pid=123'
    ]);
  });

  it('rolls over active log file to .1.log when exceeding maxFileBytes', () => {
    const logDir = createTempLogDir();
    let current = new Date(2026, 11, 31, 10, 0, 0, 0);
    const logger = new FileLogger(logDir, {
      maxFileBytes: 120,
      now: () => current
    });

    // Write enough lines to exceed 120 bytes and trigger size check after 200 writes
    for (let i = 0; i < 205; i++) {
      logger.write({ level: 'info', source: 'test', message: `msg-${i}` });
    }

    const files = readdirSync(logDir).sort();
    expect(files).toContain('app-2026-12-31.log');
    expect(files).toContain('app-2026-12-31.1.log');

    const backup = readFileSync(join(logDir, 'app-2026-12-31.1.log'), 'utf8');
    expect(backup).toContain('msg-0');

    // Advancing day also triggers rollover check immediately
    current = new Date(2027, 0, 1, 0, 0, 1, 0);
    logger.write({ level: 'info', source: 'test', message: 'new-day' });
    expect(readdirSync(logDir)).toContain('app-2027-01-01.log');
  });

  it('prunes log files older than retentionDays and keeps recent files', () => {
    const logDir = createTempLogDir();
    writeFileSync(join(logDir, 'app-2026-12-10.log'), 'old\n', 'utf8');
    writeFileSync(join(logDir, 'app-2026-12-10.1.log'), 'old-backup\n', 'utf8');
    writeFileSync(join(logDir, 'app-2026-12-17.log'), 'boundary-old\n', 'utf8');
    writeFileSync(join(logDir, 'app-2026-12-20.log'), 'recent\n', 'utf8');
    writeFileSync(join(logDir, 'unrelated.txt'), 'keep\n', 'utf8');

    const logger = new FileLogger(logDir, {
      retentionDays: 14,
      now: () => new Date(2026, 11, 31, 12, 0, 0, 0)
    });
    logger.write({ level: 'info', source: 'app', message: 'today' });

    const remaining = readdirSync(logDir).sort();
    expect(remaining).toEqual(['app-2026-12-20.log', 'app-2026-12-31.log', 'unrelated.txt']);
  });

  it('never throws on invalid log directory paths', () => {
    const blockerFile = join(createTempLogDir(), 'not-a-directory');
    writeFileSync(blockerFile, 'file', 'utf8');
    const logger = new FileLogger(join(blockerFile, 'nested'));

    expect(() => {
      logger.write({ level: 'error', source: 'app', message: 'safe' });
      logger.writeBanner('banner');
    }).not.toThrow();
  });
});
