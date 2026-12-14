import { formatBytes, sha256Hex, toHex, utf8DecodeStrict, utf8Encode } from '../lib/bytes';
import { encodeBytes, matrixToSvg, type QrMatrix } from '../lib/qr';
import { readOfferCode, packSignal, unpackSignal, normalizeSignalCode } from '../lib/signal';
import { createPeerConnection, detectConnectionPath, localSdp, waitForIceComplete, type ConnectionPath } from '../lib/rtc';
import { Porter } from '../lib/porter';
import { CameraScanner, decodeImageFile, type ScanResult } from '../lib/scan';
import { joinMeteredRoom, readMeteredRoom, type MeteredSession } from '../lib/metered';
import { copyText, must, setChip, setText } from '../lib/ui';

const $ = must;

const answerQr = $<HTMLDivElement>('#answerQr');
const answerCodeEl = $<HTMLTextAreaElement>('#answerCode');
const pairReady = $<HTMLDivElement>('#pairReady');
const pairManual = $<HTMLDivElement>('#pairManual');
const offerInput = $<HTMLTextAreaElement>('#offerInput');
const pairHint = $<HTMLParagraphElement>('#pairHint');
const scanHint = $<HTMLParagraphElement>('#scanHint');
const cameraVideo = $<HTMLVideoElement>('#cameraVideo');
const cameraEmpty = $<HTMLDivElement>('#cameraEmpty');
const payloadPanel = $<HTMLDivElement>('#payloadPanel');
const payloadMetrics = $<HTMLDListElement>('#payloadMetrics');
const payloadPreview = $<HTMLPreElement>('#payloadPreview');
const previewKind = $<HTMLSpanElement>('#previewKind');
const progressWrap = $<HTMLDivElement>('#progressWrap');
const progressBar = $<HTMLDivElement>('#progressBar');

const startScanButton = $<HTMLButtonElement>('#startScan');
const switchCameraButton = $<HTMLButtonElement>('#switchCamera');
const torchButton = $<HTMLButtonElement>('#torch');
const sendButton = $<HTMLButtonElement>('#sendPayload');
const rescanButton = $<HTMLButtonElement>('#rescan');

let pc: RTCPeerConnection | null = null;
let porter: Porter | null = null;
let camera: CameraScanner | null = null;
let connected = false;
let sasValue: string | null = null;
let answerCode = '';
let currentScan: ScanResult | null = null;
let torchOn = false;
let connectionPath: ConnectionPath = 'unknown';

const debugEnabled =
  import.meta.env.DEV || new URLSearchParams(location.search).has('debug');

/** 诊断开关：?relayonly=1 强制只走 TURN 中继 */
const relayOnly = new URLSearchParams(location.search).has('relayonly');

/**
 * 周期性自动发送间隔：每 N 毫秒把当前扫描到的内容发到电脑。
 * 默认 4 秒，可用 ?interval=毫秒 调整（最小 1 秒）。
 */
const AUTO_SEND_INTERVAL_MS = (() => {
  const raw = Number(new URLSearchParams(location.search).get('interval'));
  return Number.isFinite(raw) && raw >= 1_000 ? Math.min(raw, 60_000) : 4_000;
})();

const INTERVAL_LABEL =
  AUTO_SEND_INTERVAL_MS % 1_000 === 0
    ? `${AUTO_SEND_INTERVAL_MS / 1_000} 秒`
    : `${(AUTO_SEND_INTERVAL_MS / 1_000).toFixed(1)} 秒`;

let autoSendTicker: number | null = null;
/** 当前画面中二维码内容的哈希，用来判断是否换了一个码 */
let lastScanHash: string | null = null;
/** 最近一次成功发送的内容哈希，内容没变就不重复发 */
let lastSent: { hash: string; at: number } | null = null;
let sending = false;
let sentCount = 0;
let meteredSession: MeteredSession | null = null;
let meteredRoom = '';

// 页面关闭时主动断开房间，避免占用 Metered 的并发额度
window.addEventListener('pagehide', () => {
  void meteredSession?.close().catch(() => {});
});

function setScanHint(message: string, tone: 'idle' | 'warn' | 'error' = 'idle'): void {
  scanHint.textContent = message;
  scanHint.className = `hint${tone === 'idle' ? '' : ` hint--${tone}`}`;
}

function setPairHint(message: string, tone: 'idle' | 'warn' | 'error' = 'idle'): void {
  pairHint.textContent = message;
  pairHint.className = `hint${tone === 'idle' ? '' : ` hint--${tone}`}`;
}

function renderSvgInto(target: HTMLElement, value: QrMatrix, scale = 6): void {
  target.innerHTML = matrixToSvg(value, { scale, title: '应答码' });
}

function encodeScannable(text: string): QrMatrix {
  const bytes = utf8Encode(text);
  const atM = encodeBytes(bytes, { ecc: 'M' });
  return atM.version <= 18 ? atM : encodeBytes(bytes, { ecc: 'L' });
}

async function boot(): Promise<void> {
  wireUi();
  startAutoSendTicker();

  const room = readMeteredRoom();
  if (room) {
    await startMeteredJoin(room);
    return;
  }

  const offerCode = readOfferCode();
  if (!offerCode) {
    pairManual.hidden = false;
    setChip('#pairChip', '等待配对码', 'idle');
    setPairHint('没有检测到配对信息。把电脑端显示的配对码粘贴到下面，或重新扫电脑上的配对码。');
    return;
  }

  try {
    await pairWithOffer(offerCode);
  } catch (error) {
    pairManual.hidden = false;
    setChip('#pairChip', '配对失败', 'error');
    setPairHint(error instanceof Error ? error.message : '配对失败', 'error');
  }
}

function wireUi(): void {
  $<HTMLButtonElement>('#copyAnswer').addEventListener('click', async () => {
    if (!answerCode) return;
    const ok = await copyText(answerCode);
    setPairHint(ok ? '应答码已复制，可以发到电脑上粘贴' : '复制失败，请手动选择文本复制', ok ? 'idle' : 'warn');
  });

  $<HTMLButtonElement>('#useOffer').addEventListener('click', async () => {
    const raw = offerInput.value.trim();
    if (!raw) {
      setPairHint('请先粘贴电脑端的配对码', 'warn');
      return;
    }
    try {
      setChip('#pairChip', '正在配对…', 'busy');
      await pairWithOffer(normalizeSignalCode(raw));
      offerInput.value = '';
    } catch (error) {
      setChip('#pairChip', '配对失败', 'error');
      setPairHint(error instanceof Error ? error.message : '配对失败', 'error');
    }
  });

  startScanButton.addEventListener('click', () => {
    void startCamera();
  });

  switchCameraButton.addEventListener('click', async () => {
    if (!camera?.active) return;
    const next = await camera.nextDevice();
    if (!next) return;
    try {
      await camera.start(cameraVideo, next);
      setScanHint('已切换镜头，继续对准二维码');
    } catch (error) {
      setScanHint(error instanceof Error ? error.message : '切换镜头失败', 'error');
    }
  });

  torchButton.addEventListener('click', async () => {
    if (!camera?.active) return;
    const supported = await camera.setTorch(!torchOn);
    if (!supported) {
      setScanHint('当前摄像头不支持补光', 'warn');
      return;
    }
    torchOn = !torchOn;
    torchButton.textContent = torchOn ? '关闭补光' : '补光';
  });

  $<HTMLInputElement>('#fileInput').addEventListener('change', async (event) => {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    try {
      setScanHint('正在解析图片…');
      const result = await decodeImageFile(file);
      if (!result) {
        setScanHint('图片里没有识别到二维码，换一张试试', 'warn');
        return;
      }
      void handleScan(result);
    } catch (error) {
      setScanHint(error instanceof Error ? error.message : '图片解析失败', 'error');
    }
  });

  sendButton.addEventListener('click', () => {
    void sendCurrent(false);
  });

  rescanButton.addEventListener('click', () => {
    resetForNextScan();
  });
}

async function startMeteredJoin(room: string): Promise<void> {
  meteredRoom = room;
  pairManual.hidden = true;
  setChip('#pairChip', '正在连接电脑…', 'busy');
  setPairHint(`房间码 ${room}，正在等待电脑端建立连接…`);

  try {
    meteredSession = await joinMeteredRoom(room, {
      onState: (state) => {
        if (state === 'reconnecting') setChip('#linkChip', '信令重连中…', 'warn');
      },
      onChannel: (channel, remotePc) => {
        pc = remotePc;
        attachChannel(channel);
      },
      onPeerLeft: () => {
        connected = false;
        setChip('#linkChip', '电脑已离开', 'warn');
      },
      onError: (error) => setScanHint(error.message, 'error'),
    });
    setChip('#pairChip', '已加入房间', 'ok');
    setPairHint('已加入房间，等待电脑端建立连接…');
  } catch (error) {
    setChip('#pairChip', '连接失败', 'error');
    setPairHint(error instanceof Error ? error.message : '连接失败', 'error');
  }
}

async function pairWithOffer(rawOffer: string): Promise<void> {
  const envelope = await unpackSignal(rawOffer);
  if (envelope.kind !== 'offer') throw new Error('这是应答码，请粘贴电脑端显示的配对码');

  setChip('#pairChip', '正在建立直连…', 'busy');

  // 电脑端配置的 TURN 会随 offer 一起传过来，手机无需再填
  pc = createPeerConnection(envelope.turn ?? [], { relayOnly });
  pc.ondatachannel = (event) => {
    attachChannel(event.channel);
  };

  await pc.setRemoteDescription({ type: 'offer', sdp: envelope.sdp });
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  await waitForIceComplete(pc, envelope.turn?.length || relayOnly ? 10_000 : 4000);

  const packed = await packSignal('answer', localSdp(pc));
  answerCode = packed.code;
  answerCodeEl.value = answerCode;
  $<HTMLDetailsElement>('#answerCodeBox').hidden = false;
  renderSvgInto(answerQr, encodeScannable(answerCode), 6);
  pairReady.hidden = false;

  setChip('#pairChip', '应答码已就绪', 'ok');
  setPairHint(
    envelope.turn?.length
      ? '本次配对已启用 TURN 中继，跨网络也能连接。把上面的应答码给电脑端扫描吧。'
      : '把上面的应答码给电脑端扫描，然后点下面开启摄像头扫码。',
  );
}

function attachChannel(channel: RTCDataChannel): void {
  porter = new Porter(channel, 'phone');
  porter.onopen = () => {
    connected = true;
    setChip('#linkChip', '已连接', 'ok');
    setChip('#pairChip', '配对成功', 'ok');
    setPairHint('已与电脑建立加密直连，开始扫描目标二维码吧。');

    const current = pc;
    if (!current) return;
    void detectConnectionPath(current).then((path) => {
      if (!connected) return;
      connectionPath = path;
      if (path === 'unknown') return;
      const label = path === 'relay' ? '中继' : '直连';
      setChip('#linkChip', `已连接 · ${label}`, 'ok');
    });

    // 连接建立前就扫到码的话，连上后自动补发
    if (currentScan) void sendCurrent(true);
  };
  porter.onsas = (sas) => {
    sasValue = sas;
    setPairHint(`安全校验码 ${sas}，请与电脑端核对一致。`);
  };
  porter.onclose = () => {
    connected = false;
    setChip('#linkChip', '已断开', 'warn');
  };
  porter.onerror = (error) => {
    setScanHint(error.message, 'error');
  };
}

async function startCamera(): Promise<void> {
  if (camera?.active) {
    camera.resume();
    return;
  }
  camera = new CameraScanner({
    onResult: (result) => handleScan(result),
    onError: (error) => setScanHint(error.message, 'error'),
  });

  try {
    await camera.start(cameraVideo);
    cameraEmpty.hidden = true;
    switchCameraButton.hidden = false;
    torchButton.hidden = false;
    startScanButton.textContent = '正在扫码…';
    setChip('#scanChip', '扫描中…', 'busy');
    setScanHint('把取景框对准二维码，识别后会自动停下');
  } catch (error) {
    camera = null;
    setChip('#scanChip', '无法开启', 'error');
    setScanHint(error instanceof Error ? error.message : '无法打开摄像头', 'error');
  }
}

async function handleScan(result: ScanResult): Promise<void> {
  // 扫描器每识别一次会自暂停，这里立即恢复以保持连续扫描
  camera?.resume();

  const hash = await sha256Hex(result.bytes);
  // 同一个码会反复被解出：内容没变就忽略
  if (lastScanHash === hash) return;

  lastScanHash = hash;
  currentScan = result;

  setChip('#scanChip', '持续扫描中', 'busy');
  setScanHint(
    `已捕获 ${result.bytes.length} 字节${result.binary ? '（Byte 模式）' : ''}，每 ${INTERVAL_LABEL}自动发送一次`,
  );

  const text = utf8DecodeStrict(result.bytes);
  payloadMetrics.replaceChildren(
    metricRow('字节数', `${result.bytes.length} B`),
    metricRow('二维码版本', `v${result.version}`),
    metricRow('数据模式', result.binary ? 'Byte（二进制）' : '文本'),
    metricRow('大小', formatBytes(result.bytes.length)),
  );

  previewKind.textContent = result.binary ? 'BYTE · 二进制' : 'TEXT · UTF-8';
  payloadPreview.textContent =
    text ?? `${toHex(result.bytes.subarray(0, Math.min(result.bytes.length, 256)))}\n${
      result.bytes.length > 256 ? `… 共 ${result.bytes.length} 字节` : ''
    }`;

  payloadPanel.hidden = false;
  progressWrap.hidden = true;
  progressBar.style.width = '0%';

  if (!connected) {
    setChip('#payloadChip', '等待连接后自动发送', 'warn');
    setText('#sendHint', `与电脑连接后会每 ${INTERVAL_LABEL}自动发送一次，无需点击。`);
    return;
  }

  const alreadySent = lastSent?.hash === hash;
  setChip(
    '#payloadChip',
    alreadySent ? '内容已发送过' : `等待自动发送（每 ${INTERVAL_LABEL}）`,
    alreadySent ? 'idle' : 'busy',
  );
  setText('#sendHint', `无需点击：保持相机对准二维码，每 ${INTERVAL_LABEL}自动发送一次。`);
}

/** 启动周期性自动发送：每隔 AUTO_SEND_INTERVAL_MS 把当前内容发一次。 */
function startAutoSendTicker(): void {
  if (autoSendTicker !== null) return;
  autoSendTicker = window.setInterval(() => {
    void flushLatestScan();
  }, AUTO_SEND_INTERVAL_MS);
}

/** 到点了：内容有变化才发，没变化就跳过，避免重复刷屏。 */
async function flushLatestScan(): Promise<void> {
  if (!currentScan || !porter || !connected || sending) return;
  const hash = lastScanHash ?? (await sha256Hex(currentScan.bytes));
  if (lastSent?.hash === hash) return;
  await sendCurrent(true);
}

/** 回到扫码状态，准备识别下一个码。 */
function resetForNextScan(): void {
  currentScan = null;
  lastScanHash = null;
  payloadPanel.hidden = true;
  progressWrap.hidden = true;
  progressBar.style.width = '0%';

  if (camera?.active) {
    camera.resume();
    setChip('#scanChip', '持续扫描中', 'busy');
    setScanHint(`把取景框对准二维码，识别后每 ${INTERVAL_LABEL}自动发送一次`);
  } else {
    setChip('#scanChip', '未开始', 'idle');
    setScanHint('点击「开启摄像头扫码」继续');
  }
}

function metricRow(label: string, value: string): HTMLDivElement {
  const wrapper = document.createElement('div');
  const dt = document.createElement('dt');
  dt.textContent = label;
  const dd = document.createElement('dd');
  dd.textContent = value;
  wrapper.append(dt, dd);
  return wrapper;
}

async function sendCurrent(auto = false): Promise<void> {
  if (!currentScan) return;

  if (!porter || !connected) {
    setChip('#payloadChip', '等待连接', 'warn');
    setText('#sendHint', `与电脑连接后会每 ${INTERVAL_LABEL}自动发送一次，无需点击。`);
    return;
  }
  if (sending) return;

  sending = true;
  const bytes = currentScan.bytes;
  const hash = lastScanHash ?? (await sha256Hex(bytes));
  sendButton.disabled = true;
  setChip('#payloadChip', auto ? '自动发送中…' : '发送中…', 'busy');
  progressWrap.hidden = false;
  progressBar.style.width = '35%';

  try {
    await porter.send(bytes, '扫描结果');
    lastSent = { hash, at: Date.now() };
    sentCount += 1;
    progressBar.style.width = '100%';
    setChip('#payloadChip', `已送达 · 每 ${INTERVAL_LABEL}自动发送`, 'ok');
    setText(
      '#sendHint',
      `电脑端已收到 ${formatBytes(bytes.length)}，SHA-256 校验一致。继续扫新的二维码即可。`,
    );
  } catch (error) {
    progressBar.style.width = '0%';
    setChip('#payloadChip', '发送失败', 'error');
    setText(
      '#sendHint',
      `${error instanceof Error ? error.message : '发送失败'}（可点「发送到电脑」重试）`,
    );
  } finally {
    sending = false;
    sendButton.disabled = false;
  }
}

function installDebugApi(): void {
  if (!debugEnabled) return;
  const api = {
    get answerCode(): string {
      return answerCode;
    },
    get connected(): boolean {
      return connected;
    },
    get sas(): string | null {
      return sasValue;
    },
    get iceServers(): string[] {
      const servers = pc?.getConfiguration().iceServers ?? [];
      return servers.flatMap((server) =>
        Array.isArray(server.urls) ? server.urls : [server.urls],
      );
    },
    get path(): ConnectionPath {
      return connectionPath;
    },
    get room(): string {
      return meteredRoom;
    },
    get sentCount(): number {
      return sentCount;
    },
    get autoSendIntervalMs(): number {
      return AUTO_SEND_INTERVAL_MS;
    },
    get lastScan(): { length: number; binary: boolean; version: number } | null {
      return currentScan
        ? { length: currentScan.bytes.length, binary: currentScan.binary, version: currentScan.version }
        : null;
    },
    sendBytes: async (bytes: number[] | Uint8Array): Promise<void> => {
      if (!porter) throw new Error('通道尚未建立');
      await porter.send(Uint8Array.from(bytes), 'debug');
    },
  };
  (window as unknown as { __porter: unknown }).__porter = api;
}

installDebugApi();
void boot();
