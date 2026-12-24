import { existsSync, mkdirSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { app, session, type AuthInfo, type Session, type WebContents } from 'electron';
import type { BrowserProfileDto } from '@new-shopee-tools/shared-contracts';
import { buildCleanChromeUserAgent } from './chromium-flags';
import { parseProxyUrl } from './proxy-utils';

const ACCEPT_LANGUAGE = 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7';
const PROXY_BYPASS_RULES = 'localhost;127.0.0.1;[::1];<local>';
const MAX_PROXY_AUTH_ATTEMPTS = 2;

export interface SessionLogger {
  info: (source: string, message: string) => void;
  warn: (source: string, message: string) => void;
}

interface StoredProxyAuth {
  profileName: string;
  username: string;
  password: string;
  attemptsByHostPort: Map<string, number>;
}

function uniqueDownloadPath(dir: string, originalName: string): string {
  const cleaned = originalName.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').trim();
  const safeName = !cleaned || cleaned === '.' || cleaned === '..' ? 'download' : cleaned;
  let candidate = join(dir, safeName);
  if (!existsSync(candidate)) return candidate;
  const ext = extname(safeName);
  const stem = ext ? basename(safeName, ext) : safeName;
  for (let i = 1; i < 10_000; i++) {
    candidate = join(dir, `${stem} (${i})${ext}`);
    if (!existsSync(candidate)) return candidate;
  }
  return join(dir, `${stem}-${Date.now()}${ext}`);
}

export class SessionManager {
  private configuredPartitions = new Set<string>();
  private downloadHookedPartitions = new Set<string>();
  private proxyAuthBySession = new Map<Session, StoredProxyAuth>();
  private cleanUa: string;

  constructor(private readonly logger: SessionLogger) {
    this.cleanUa = buildCleanChromeUserAgent(app.userAgentFallback || '', app.getName());
  }

  getCleanUserAgent(): string {
    return this.cleanUa;
  }

  async getOrConfigureSession(profile: BrowserProfileDto): Promise<Session> {
    const ses = session.fromPartition(profile.partitionKey, { cache: true });

    if (!this.configuredPartitions.has(profile.partitionKey)) {
      this.configuredPartitions.add(profile.partitionKey);
      const rawUa = ses.getUserAgent() || app.userAgentFallback || '';
      const cleanUa = buildCleanChromeUserAgent(rawUa, app.getName());
      this.cleanUa = cleanUa;
      ses.setUserAgent(cleanUa, ACCEPT_LANGUAGE);

      ses.webRequest.onBeforeSendHeaders((details, callback) => {
        const headers = { ...details.requestHeaders };
        const hasAcceptLang = Object.keys(headers).some((k) => k.toLowerCase() === 'accept-language');
        if (!hasAcceptLang) {
          headers['Accept-Language'] = ACCEPT_LANGUAGE;
        }
        callback({ requestHeaders: headers });
      });
    }

    if (!this.downloadHookedPartitions.has(profile.partitionKey)) {
      this.downloadHookedPartitions.add(profile.partitionKey);
      ses.on('will-download', (_event, item) => {
        try {
          const downloadDir = join(app.getPath('userData'), 'downloads', String(profile.id));
          mkdirSync(downloadDir, { recursive: true });
          const targetPath = uniqueDownloadPath(downloadDir, item.getFilename());
          item.setSavePath(targetPath);
          this.logger.info('download', `[${profile.name}] Bắt đầu tải: ${basename(targetPath)}`);
          item.once('done', (_e, state) => {
            if (state === 'completed') {
              this.logger.info('download', `[${profile.name}] Đã tải xong: ${targetPath}`);
            } else {
              this.logger.warn('download', `[${profile.name}] Tải kết thúc trạng thái ${state}: ${basename(targetPath)}`);
            }
          });
        } catch (err) {
          this.logger.warn('download', `Không đặt được đường dẫn tải: ${err instanceof Error ? err.message : String(err)}`);
        }
      });
    }

    await this.applyProxyForProfile(profile);
    return ses;
  }

  async applyProxyForProfile(profile: BrowserProfileDto): Promise<void> {
    const ses = session.fromPartition(profile.partitionKey, { cache: true });
    const parsed = parseProxyUrl(profile.proxyUrl);
    if (!parsed.ok) {
      this.proxyAuthBySession.delete(ses);
      await ses.setProxy({ mode: 'direct' });
      this.logger.warn('session', `[${profile.name}] Proxy không hợp lệ (${parsed.error}) — tạm dùng IP trực tiếp.`);
      return;
    }

    if (parsed.mode === 'fixed_servers' && parsed.proxyRules) {
      if (parsed.username !== null) {
        this.proxyAuthBySession.set(ses, {
          profileName: profile.name,
          username: parsed.username,
          password: parsed.password ?? '',
          attemptsByHostPort: new Map()
        });
      } else {
        this.proxyAuthBySession.delete(ses);
      }

      await ses.setProxy({
        mode: 'fixed_servers',
        proxyRules: parsed.proxyRules,
        proxyBypassRules: PROXY_BYPASS_RULES
      });
      this.logger.info('session', `[${profile.name}] Proxy: ${parsed.masked}`);
    } else {
      this.proxyAuthBySession.delete(ses);
      await ses.setProxy({ mode: 'direct' });
    }
  }

  handleProxyLogin(
    event: Electron.Event,
    webContents: WebContents,
    authInfo: AuthInfo,
    callback: (username?: string, password?: string) => void
  ): void {
    if (!authInfo.isProxy) return;
    const entry = this.proxyAuthBySession.get(webContents.session);
    if (!entry) return;

    const hostKey = `${authInfo.host}:${authInfo.port}`.toLowerCase();
    const attempts = (entry.attemptsByHostPort.get(hostKey) ?? 0) + 1;
    entry.attemptsByHostPort.set(hostKey, attempts);

    if (attempts > MAX_PROXY_AUTH_ATTEMPTS) {
      event.preventDefault();
      this.logger.warn(
        'session',
        `[${entry.profileName}] Proxy ${hostKey} từ chối xác thực quá ${MAX_PROXY_AUTH_ATTEMPTS} lần — dừng gửi thông tin đăng nhập.`
      );
      callback();
      return;
    }

    event.preventDefault();
    callback(entry.username, entry.password);
  }

  async readShopeeCookie(partitionKey: string, name: string): Promise<string> {
    const ses = session.fromPartition(partitionKey, { cache: true });
    const direct = await ses.cookies.get({ url: 'https://banhang.shopee.vn', name });
    if (direct.length > 0 && direct[0].value) {
      return direct[0].value;
    }
    const domainMatches = await ses.cookies.get({ domain: 'shopee.vn', name });
    const preferred = domainMatches.find((c) => (c.domain ?? '').includes('banhang')) ?? domainMatches[0];
    return preferred?.value ?? '';
  }
}
