import { expect, test, type Page } from '@playwright/test';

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

  // 配置一个 TURN 中继（跨网络场景），手机端应自动继承同一组 ICE 配置
  await pcPage.locator('#turnBox summary').click();
  await pcPage.fill('#turnUrl', 'turn:127.0.0.1:3478');
  await pcPage.fill('#turnUser', 'demo');
  await pcPage.fill('#turnPass', 'demo-pass');
  const codeBeforeTurn = offerCode;
  await pcPage.click('#saveTurn');
  await expect
    .poll(() => pcPage.evaluate(() => window.__porter.offerCode), { timeout: 30_000 })
    .not.toBe(codeBeforeTurn);

  const turnOfferCode = await pcPage.evaluate(() => window.__porter.offerCode);
  expect(turnOfferCode).toMatch(/^v1\.[zp]\./);

  // 手机用窄视口，顺便验证响应式布局
  const phoneContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  });
  const phonePage = await phoneContext.newPage();

  try {
    await phonePage.goto(`/phone.html?debug=1#o=${turnOfferCode}`);
    await phonePage.waitForFunction(() => Boolean(window.__porter?.answerCode), undefined, {
      timeout: 30_000,
    });

    // 手机端 ICE 配置里应包含电脑端下发的 TURN 地址
    const phoneIceServers = await phonePage.evaluate(() => window.__porter.iceServers);
    expect(phoneIceServers).toContain('turn:127.0.0.1:3478');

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

    await phonePage.locator('#sendPayload').click();
    await expect(phonePage.locator('#payloadChip')).toContainText('已送达', { timeout: 30_000 });

    await pcPage.waitForFunction(() => window.__porter?.lastBytes !== null, undefined, {
      timeout: 30_000,
    });
    const received = await pcPage.evaluate(() => Array.from(window.__porter.lastBytes ?? []));
    expect(received).toEqual(payload);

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
