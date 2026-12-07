// 生产构建冒烟测试：用 vite preview 起 dist，确认相对路径资源可用、配对码能生成。
// 用法：pnpm build && node scripts/smoke-dist.mjs
import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const viteBin = fileURLToPath(new URL('../node_modules/vite/bin/vite.js', import.meta.url));
const baseUrl = 'http://127.0.0.1:5200';

const server = spawn(process.execPath, [viteBin, 'preview', '--port', '5200', '--strictPort'], {
  cwd: fileURLToPath(new URL('..', import.meta.url)),
  stdio: 'ignore',
});

async function waitForServer(timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/pc.html`);
      if (response.ok) return;
    } catch {
      /* 还没起来 */
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('vite preview 未能在超时内启动');
}

let browser;
try {
  await waitForServer();
  browser = await chromium.launch({ args: ['--disable-features=WebRtcHideLocalIpsWithMdns'] });
  const page = await browser.newPage();

  const failures = [];
  page.on('requestfailed', (request) => failures.push(`${request.url()} ${request.failure()?.errorText}`));
  page.on('console', (message) => {
    if (message.type() === 'error') failures.push(message.text());
  });

  await page.goto(`${baseUrl}/pc.html?debug=1`);
  await page.waitForFunction(() => Boolean(window.__porter?.offerCode), undefined, { timeout: 20_000 });

  const state = await page.evaluate(() => ({
    offerCodeLength: window.__porter.offerCode.length,
    hasSvg: Boolean(document.querySelector('#offerQr svg')),
    crisp: document.querySelector('#offerQr svg')?.getAttribute('shape-rendering'),
    phonePath: new URL(document.baseURI).pathname,
  }));

  if (!state.hasSvg || state.crisp !== 'crispEdges') throw new Error('配对二维码未以 SVG 渲染');
  if (state.offerCodeLength < 100) throw new Error('配对码异常');
  if (failures.length > 0) throw new Error(`资源或控制台错误：\n${failures.join('\n')}`);

  console.log('✓ 生产构建可用', state);
} finally {
  await browser?.close();
  server.kill();
}
