import { expect, test, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';

declare global {
  interface Window {
    __porter: {
      offerCode: string;
      answerCode: string;
      connected: boolean;
      lastBytes: Uint8Array | null;
      svg: string;
      sas: string | null;
      iceServers: string[];
      turn: unknown[];
      path: 'direct' | 'relay' | 'unknown';
      offerSdp: string;
      room: string;
      sentCount: number;
      autoSendIntervalMs: number;
      acceptAnswer: (code: string) => Promise<void>;
      sendBytes: (bytes: number[]) => Promise<void>;
      verify: () => Promise<boolean>;
    };
  }
}

const waitForConnected = (page: Page) =>
  page.waitForFunction(() => Boolean(window.__porter?.connected), undefined, { timeout: 30_000 });

test('手机端解码二维码 → 二进制直传 → 电脑端矢量重绘', async ({ browser }) => {
  const pcPage = await browser.newPage();
  await pcPage.goto('/pc.html?debug=1');
  await pcPage.waitForFunction(() => Boolean(window.__porter?.offerCode), undefined, {
    timeout: 30_000,
  });

  const offerCode = await pcPage.evaluate(() => window.__porter.offerCode);
  expect(offerCode).toMatch(/^v1\.[zp]\./);

  // 电脑端的配对二维码本身是「手机端链接」，手机扫到会直接打开该地址
  const offerMarkup = await pcPage.locator('#offerQr').innerHTML();
  expect(offerMarkup).toContain('crispEdges');
  expect(offerMarkup).toContain('viewBox=');

  // 手机用窄视口，顺便验证响应式布局
  const phoneContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  });
  const phonePage = await phoneContext.newPage();

  try {
    await phonePage.goto(`/phone.html?debug=1&interval=1000#o=${offerCode}`);
    await phonePage.waitForFunction(() => Boolean(window.__porter?.answerCode), undefined, {
      timeout: 30_000,
    });

    const answerCode = await phonePage.evaluate(() => window.__porter.answerCode);
    expect(answerCode).toMatch(/^v1\.[zp]\./);

    // 电脑端拿到应答码 → 建立直连
    await pcPage.evaluate((code) => window.__porter.acceptAnswer(code), answerCode);
    await waitForConnected(pcPage);
    await waitForConnected(phonePage);

    // 两端 SAS 必须一致
    const waitForSas = (page: Page) =>
      page.waitForFunction(() => Boolean(window.__porter?.sas), undefined, { timeout: 20_000 });
    await Promise.all([waitForSas(pcPage), waitForSas(phonePage)]);

    const [pcSas, phoneSas] = await Promise.all([
      pcPage.evaluate(() => window.__porter.sas),
      phonePage.evaluate(() => window.__porter.sas),
    ]);
    expect(pcSas).toMatch(/^\d{4}$/);
    expect(phoneSas).toBe(pcSas);

    // 用应用自身的编码/绘制代码生成一张二维码 PNG，交给手机端「从相册选择」解码，
    // 这样走的是真实的「识别 → 发送」链路，而不是直接调用发送接口。
    // 负载里含 0x00 / 0xFF 等非法 UTF-8 字节：一旦中途转成字符串就会立刻暴露。
    const payload = Array.from({ length: 300 }, (_, index) => (index * 37 + 200) % 256);

    const pngBase64 = await pcPage.evaluate(async (bytes) => {
      // 变量形式的路径，避免 tsc 把浏览器端模块路径当成 Node 模块去解析
      const moduleUrl: string = '/src/lib/qr.ts';
      const qr = await import(moduleUrl);
      const matrix = qr.encodeBytes(Uint8Array.from(bytes), { ecc: 'M' });
      const canvas = document.createElement('canvas');
      qr.drawMatrix(matrix, canvas, { scale: 12 });
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error('canvas.toBlob 失败');
      const buffer = new Uint8Array(await blob.arrayBuffer());
      let binary = '';
      for (const byte of buffer) binary += String.fromCharCode(byte);
      return btoa(binary);
    }, payload);

    await phonePage.locator('#fileInput').setInputFiles({
      name: 'payload.png',
      mimeType: 'image/png',
      buffer: Buffer.from(pngBase64, 'base64'),
    });

    await expect(phonePage.locator('#payloadPanel')).toBeVisible();
    await expect(phonePage.locator('#previewKind')).toHaveText('BYTE · 二进制');

    // 不点任何按钮：周期性自动发送会把内容发出去（测试里间隔调成 1 秒）
    await expect(phonePage.locator('#payloadChip')).toContainText('已送达', { timeout: 20_000 });

    await pcPage.waitForFunction(() => window.__porter?.lastBytes !== null, undefined, {
      timeout: 30_000,
    });
    const received = await pcPage.evaluate(() => Array.from(window.__porter.lastBytes ?? []));
    expect(received).toEqual(payload);

    // 同一张图再放一次：内容没变，不应重复发送
    expect(await phonePage.evaluate(() => window.__porter.sentCount)).toBe(1);
    await phonePage.locator('#fileInput').setInputFiles({
      name: 'payload.png',
      mimeType: 'image/png',
      buffer: Buffer.from(pngBase64, 'base64'),
    });
    await phonePage.waitForTimeout(1_800);
    expect(await phonePage.evaluate(() => window.__porter.sentCount)).toBe(1);

    // 再发一段不同的内容，制造两条「最近接收」
    await phonePage.evaluate(() => window.__porter.sendBytes([1, 2, 3, 4, 5]));
    await pcPage.waitForFunction(() => (window.__porter.lastBytes?.length ?? 0) === 5, undefined, {
      timeout: 30_000,
    });

    const historyItems = pcPage.locator('.history__item');
    await expect(historyItems).toHaveCount(2);

    // 反复点历史条目：只切换预览，不应该不断新增历史
    await historyItems.nth(1).click();
    await historyItems.nth(0).click();
    await historyItems.nth(1).click();
    await expect(historyItems).toHaveCount(2);
    await expect(pcPage.locator('.history__item--active')).toHaveCount(1);

    // 电脑端把渲染结果再解码一次，验证「矢量重绘」字节一致
    expect(await pcPage.evaluate(() => window.__porter.verify())).toBe(true);

    const svg = await pcPage.evaluate(() => window.__porter.svg);
    expect(svg).toContain('viewBox=');
    expect(svg).toContain('shape-rendering="crispEdges"');

    // 长截图时 sticky 顶栏与滤镜动画会在拼接图上留下痕迹，截图前先冻住
    const freeze = {
      content:
        '.topbar{position:static;backdrop-filter:none}.camera__scanline{animation:none;filter:none}',
    };
    await pcPage.addStyleTag(freeze);
    await phonePage.addStyleTag(freeze);

    await pcPage.screenshot({ path: 'docs/screenshots/pc-render.png', fullPage: true });
    await phonePage.screenshot({
      path: 'docs/screenshots/phone-scan.png',
      fullPage: true,
      animations: 'disabled',
    });
  } finally {
    await phoneContext.close();
  }
});

test('首页可以打开电脑端与手机端', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('h1')).toContainText('手机扫码');
  await expect(page.locator('a[href="./pc.html"]').first()).toBeVisible();
});

test('Metered 房间码：扫一次即可建立连接并传数据', async ({ browser }) => {
  const pcPage = await browser.newPage();
  await pcPage.goto('/pc.html?debug=1&mode=metered');
  await pcPage.waitForFunction(() => Boolean(window.__porter?.room), undefined, { timeout: 30_000 });

  const room = await pcPage.evaluate(() => window.__porter.room);
  expect(room.startsWith('qrporter-')).toBe(true);

  const phonePage = await browser.newPage();
  await phonePage.goto(`/phone.html?debug=1#m=${encodeURIComponent(room)}`);
  await waitForConnected(pcPage);
  await waitForConnected(phonePage);

  const payload = [7, 6, 5, 0, 254, 255, 128];
  await phonePage.evaluate((bytes) => window.__porter.sendBytes(bytes), payload);
  await pcPage.waitForFunction(() => window.__porter.lastBytes !== null, undefined, {
    timeout: 30_000,
  });
  const received = await pcPage.evaluate(() => Array.from(window.__porter.lastBytes ?? []));
  expect(received).toEqual(payload);
  expect(await phonePage.evaluate(() => window.__porter.room)).toBe(room);

  await pcPage.screenshot({ path: 'docs/screenshots/pc-metered.png', fullPage: true });
});

function startTurnServer(): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['scripts/turn-server.mjs'], {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('TURN 启动超时')), 15_000);
    child.stdout?.on('data', (chunk) => {
      if (String(chunk).includes('TURN listening')) {
        clearTimeout(timer);
        resolve(child);
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`TURN 服务提前退出：${code}`));
    });
  });
}

test('强制中继：数据经 TURN 转发也能送达', async ({ browser }) => {
  const turn = await startTurnServer();
  try {
    const pcPage = await browser.newPage();

    // 前端通过 ?ice= 从后端服务拉取 ICE 配置（这里用路由桩模拟服务端响应）
    await pcPage.route('**/api/ice-servers', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          iceServers: [
            { urls: 'stun:stun.relay.metered.ca:80' },
            { urls: 'turn:127.0.0.1:3478', username: 'demo', credential: 'demo-pass' },
          ],
          ttlSeconds: 86_400,
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          label: 'test',
        }),
      }),
    );

    await pcPage.goto(
      `/pc.html?debug=1&relayonly=1&ice=${encodeURIComponent('/api/ice-servers')}`,
    );
    await pcPage.waitForFunction(() => Boolean(window.__porter?.offerCode), undefined, {
      timeout: 30_000,
    });
    const offerCode = await pcPage.evaluate(() => window.__porter.offerCode);

    // 关键回归：离线 SDP 必须保留 relay 候选，否则对端根本不知道中继地址
    const offerSdp = await pcPage.evaluate(() => window.__porter.offerSdp);
    expect(offerSdp).toContain('typ relay');

    const phonePage = await browser.newPage();
    await phonePage.goto(`/phone.html?debug=1&relayonly=1#o=${offerCode}`);
    await phonePage.waitForFunction(() => Boolean(window.__porter?.answerCode), undefined, {
      timeout: 30_000,
    });
    const answerCode = await phonePage.evaluate(() => window.__porter.answerCode);

    await pcPage.evaluate((code) => window.__porter.acceptAnswer(code), answerCode);
    await waitForConnected(pcPage);
    await waitForConnected(phonePage);

    await Promise.all([
      pcPage.waitForFunction(() => window.__porter.path === 'relay', undefined, { timeout: 20_000 }),
      phonePage.waitForFunction(() => window.__porter.path === 'relay', undefined, { timeout: 20_000 }),
    ]);

    const payload = [0, 1, 2, 253, 254, 255, 128];
    await phonePage.evaluate((bytes) => window.__porter.sendBytes(bytes), payload);
    await pcPage.waitForFunction(() => window.__porter.lastBytes !== null, undefined, {
      timeout: 30_000,
    });
    const received = await pcPage.evaluate(() => Array.from(window.__porter.lastBytes ?? []));
    expect(received).toEqual(payload);
  } finally {
    turn.kill();
  }
});
