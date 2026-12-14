// 用一个真实 TURN 服务器验证跨网络中继链路。
// 用法（凭据只经环境变量传入，不落盘）：
//   TURN_URLS="turn:a:80,turn:b:443" TURN_USER=xxx TURN_PASS=yyy pnpm verify:turn
import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const urls = process.env.TURN_URLS?.trim();
const username = process.env.TURN_USER?.trim();
const credential = process.env.TURN_PASS?.trim();

if (!urls || !username) {
  console.error('需要环境变量 TURN_URLS（逗号分隔）与 TURN_USER（以及可选的 TURN_PASS）');
  process.exit(1);
}

const root = fileURLToPath(new URL('..', import.meta.url));
const viteBin = fileURLToPath(new URL('../node_modules/vite/bin/vite.js', import.meta.url));
const base = 'http://127.0.0.1:5300';

const server = spawn(process.execPath, [viteBin, '--port', '5300', '--strictPort', '--host', '127.0.0.1'], {
  cwd: root,
  stdio: 'ignore',
});

async function waitForServer(timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${base}/pc.html`)).ok) return;
    } catch {
      /* 启动中 */
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('vite 启动超时');
}

const params = new URLSearchParams({
  debug: '1',
  relayonly: '1',
  turn: urls,
  turnuser: username,
  ...(credential ? { turnpass: credential } : {}),
});

let browser;
try {
  await waitForServer();
  browser = await chromium.launch({ args: ['--disable-features=WebRtcHideLocalIpsWithMdns'] });

  const pcPage = await browser.newPage();
  const start = Date.now();
  await pcPage.goto(`${base}/pc.html?${params}`);
  await pcPage.waitForFunction(() => Boolean(window.__porter?.offerCode), undefined, { timeout: 40_000 });

  const offerCode = await pcPage.evaluate(() => window.__porter.offerCode);
  const offerSdp = await pcPage.evaluate(() => window.__porter.offerSdp);
  const relayCandidates = (offerSdp.match(/typ relay/g) ?? []).length;

  console.log(`offer 生成耗时 ${Date.now() - start} ms`);
  console.log(`配对码长度 ${offerCode.length} 字符`);
  console.log(`offer 中的中继候选数 ${relayCandidates}`);

  const phonePage = await browser.newPage();
  await phonePage.goto(`${base}/phone.html?debug=1&relayonly=1#o=${offerCode}`);
  await phonePage.waitForFunction(() => Boolean(window.__porter?.answerCode), undefined, { timeout: 40_000 });
  const answerCode = await phonePage.evaluate(() => window.__porter.answerCode);

  await pcPage.evaluate((code) => window.__porter.acceptAnswer(code), answerCode);
  await pcPage.waitForFunction(() => window.__porter?.connected, undefined, { timeout: 40_000 });
  await phonePage.waitForFunction(() => window.__porter?.connected, undefined, { timeout: 40_000 });

  const [pcPath, phonePath] = await Promise.all([
    pcPage.evaluate(() => window.__porter.path),
    phonePage.evaluate(() => window.__porter.path),
  ]);

  const payload = [0, 1, 2, 3, 250, 251, 252, 253, 254, 255];
  await phonePage.evaluate((bytes) => window.__porter.sendBytes(bytes), payload);
  await pcPage.waitForFunction(() => window.__porter?.lastBytes !== null, undefined, { timeout: 40_000 });
  const received = await pcPage.evaluate(() => Array.from(window.__porter.lastBytes ?? []));
  const ok = JSON.stringify(received) === JSON.stringify(payload);

  console.log(`连接路径：PC=${pcPath} phone=${phonePath}`);
  console.log(`数据校验：${ok ? '通过' : '失败'}`);

  if (!ok || pcPath !== 'relay' || phonePath !== 'relay' || relayCandidates === 0) {
    process.exitCode = 2;
  } else {
    console.log('✓ 真实 TURN 中继链路可用');
  }
} finally {
  await browser?.close();
  server.kill();
}
