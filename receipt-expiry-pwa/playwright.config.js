import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  use: {
    baseURL: 'http://127.0.0.1:4173',
    // CI にシステム Chrome は入っていないため、Playwright 同梱 Chromium を使う。
    headless: true,
  },
  // スマホ幅と PC 幅の両方で同じフローを走らせる。
  projects: [
    { name: 'mobile', use: { viewport: { width: 375, height: 812 } } },
    { name: 'desktop', use: { viewport: { width: 1280, height: 720 } } },
  ],
  webServer: {
    command: 'node oci/server.js',
    url: 'http://127.0.0.1:4173',
    env: {
      PORT: '4173',
      PUBLIC_ORIGIN: 'http://127.0.0.1:4173',
      // 実 API の push フローを検証するため、テスト用の VAPID 公開鍵を渡す。
      VAPID_PUBLIC_KEY: 'BBH70Vd1epc-FBv8gqa8ZrwgLMcXqJMq4eTHzloq7NW_9oBkqriptpJ100zUK_7oDv9Pb6_qLE64gxPtIJObuFk',
      DATA_DIR: process.env.TMPDIR || '/tmp',
      // 本番 (Cloudflare Pages / nginx) と同じセキュリティヘッダを E2E でも付与し、
      // CSP でアプリ・Service Worker・canvas が壊れないことを検証できるようにする。
      // 注意: reuseExistingServer が効くと古いサーバ（ヘッダ無し）に繋がるため、
      // ヘッダ検証をしたいときは 4173 を空けてから実行すること。
      SECURITY_HEADERS: '1',
    },
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
  },
});
