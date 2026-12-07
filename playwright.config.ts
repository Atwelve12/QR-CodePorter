import { defineConfig } from '@playwright/test';
import { fileURLToPath } from 'node:url';

const viteBin = fileURLToPath(new URL('./node_modules/vite/bin/vite.js', import.meta.url));

export default defineConfig({
  testDir: './e2e',
  timeout: 90_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: 'http://127.0.0.1:5199',
    // 关闭 mDNS 候选混淆，让同一台机器上的两个页面可以用真实 IP 直连
    launchOptions: {
      args: ['--disable-features=WebRtcHideLocalIpsWithMdns'],
    },
    viewport: { width: 1440, height: 1000 },
  },
  webServer: {
    // 直接用当前 Node 跑 Vite，避免 PATH 里没有 pnpm 的环境
    command: `"${process.execPath}" "${viteBin}" --port 5199 --strictPort --host 127.0.0.1`,
    url: 'http://127.0.0.1:5199/pc.html',
    reuseExistingServer: true,
    timeout: 60_000,
  },
});
