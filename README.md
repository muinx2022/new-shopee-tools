# New Shopee Tools

Nền tảng quản trị đa hồ sơ Shopee Seller Centre thế hệ mới (Electron + React + TypeScript + .NET 8 Sidecar).

## Kiến trúc tổng quan

- `packages/shared-contracts`: Hợp đồng TypeScript dùng chung giữa Main, Preload, Renderer và giao thức JSON-RPC 2.0 NDJSON với .NET Sidecar.
- `apps/browser-shell`: Ứng dụng desktop Electron (Chromium nhúng bằng `WebContentsView`, cô lập `session.fromPartition` theo từng hồ sơ, proxy riêng từng hồ sơ, bắt popup hai chế độ, trusted input qua `webContents.debugger`, không spoofing `navigator.webdriver`).
- `sidecar/Shopee.Sidecar`: Tiến trình nền .NET 8 giao tiếp qua `stdin/stdout` JSON-RPC 2.0, quản lý SQLite (hồ sơ, danh sách shop, ảnh chụp sản phẩm) và tích hợp đồng bộ lên Hub (mặc định tắt ở PoC giai đoạn 1).

## Yêu cầu môi trường

- **Node.js** `>= 20` (đã kiểm chứng trên `v24.19.0`)
- **pnpm** `>= 9` (`pnpm@9.15.4`) — trên Windows PowerShell dùng `pnpm`, không dùng `npm.ps1`
- **.NET 8 SDK** (để build `Shopee.Sidecar.exe`)

## Lệnh phát triển & kiểm thử

```powershell
# Cài đặt dependencies (và tải Electron binary)
pnpm install

# Build Sidecar (.NET 8) — chạy trước khi dev/smoke
dotnet build sidecar/Shopee.Sidecar/Shopee.Sidecar.csproj -c Release

# Typecheck toàn workspace
pnpm typecheck

# Build toàn bộ packages + apps
pnpm build

# Chạy unit tests (Vitest)
pnpm test

# Chạy smoke test headless kiểm tra UA sạch + WebContentsView + kết nối Sidecar
pnpm smoke

# Chạy ứng dụng PoC
pnpm dev
```

## Hướng dẫn PoC Giai đoạn 1 (an toàn — chỉ đọc)

1. Mở app, tạo hoặc chọn **Hồ sơ** trong tab **Hồ sơ & Xem Shop**.
2. Bấm **Mở Subaccount** (hoặc **Mở /portal/shop**).
3. Nếu tab hiện cảnh báo **Xác minh** (`/verify`) hoặc **Đăng nhập** (`/login`, `/signin`), ứng dụng tự chuyển focus sang tab đó và **dừng tự động** để bạn thao tác trực tiếp bằng tay.
4. Chạy lần lượt:
   - **1. SSO → Kênh NB** (từ trang Subaccount sang `/portal/shop`).
   - **2. Đọc DS Shop** (quét mọi trang `/portal/shop` và lưu vào SQLite).
   - **3. Đồng bộ SP chọn** (đọc **chỉ GET** danh sách live/draft/tuỳ chọn bằng lõi `seller-sync-core.js` nguyên bản).
5. Tùy chọn **Đẩy lên Hub sau khi đọc** mặc định **TẮT**; chỉ bật sau khi đã lưu và kiểm tra kết nối trong tab **Hub & Cài đặt**.
