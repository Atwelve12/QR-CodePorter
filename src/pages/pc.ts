import {
  formatBytes,
  toHex,
  utf8DecodeStrict,
  utf8Encode,
} from '../lib/bytes';
import { encodeBytes, matrixToPngBlob, matrixToSvg, type Ecc, type QrMatrix, drawMatrix } from '../lib/qr';
import { buildPhoneUrl, normalizeSignalCode, packSignal, unpackSignal } from '../lib/signal';
import {
  createPeerConnection,
  detectConnectionPath,
  localSdp,
  waitForIceComplete,
  type ConnectionPath,
  type TurnConfig,
} from '../lib/rtc';
import { describeTurn, loadTurn, parseTurnInput, saveTurn, turnFromUrl } from '../lib/turn';
import { fetchIceConfig } from '../lib/ice';
import {
  buildMeteredPhoneUrl,
  createRoomCode,
  joinMeteredRoom,
  type MeteredSession,
} from '../lib/metered';
import { Porter, type PorterPayload } from '../lib/porter';
import { CameraScanner, decodeImageData } from '../lib/scan';
import {
  copyText,
  downloadBlob,
  downloadText,
  must,
  maybe,
  setChip,
  setText,
} from '../lib/ui';

const $ = must;
const $$ = maybe;

const offerQr = $<HTMLDivElement>('#offerQr');
const offerCodeEl = $<HTMLTextAreaElement>('#offerCode');
const answerInput = $<HTMLInputElement>('#answerInput');
const resultQr = $<HTMLDivElement>('#resultQr');
const resultCard = $<HTMLDivElement>('#resultCard');
const sasBox = $<HTMLDivElement>('#sasBox');
const sasValue = $<HTMLSpanElement>('#sasValue');
const metrics = {
  status: $<HTMLElement>('#metricStatus'),
  bytes: $<HTMLElement>('#metricBytes'),
  version: $<HTMLElement>('#metricVersion'),
  modules: $<HTMLElement>('#metricModules'),
  ecc: $<HTMLElement>('#metricEcc'),
  sha: $<HTMLElement>('#metricSha'),
};
const previewBox = $<HTMLDivElement>('#contentPreview');
const previewKind = $<HTMLSpanElement>('#previewKind');
const previewText = $<HTMLPreElement>('#previewText');
const verifyChip = $<HTMLSpanElement>('#verifyChip');
const historyBox = $<HTMLDivElement>('#history');
const historyList = $<HTMLDivElement>('#historyList');
const pairHint = $<HTMLParagraphElement>('#pairHint');
const eccSelect = $<HTMLSelectElement>('#eccSelect');
const buttons = {
  downloadSvg: $<HTMLButtonElement>('#downloadSvg'),
  downloadPng: $<HTMLButtonElement>('#downloadPng'),
  copySvg: $<HTMLButtonElement>('#copySvg'),
  fullscreen: $<HTMLButtonElement>('#fullscreen'),
  accept: $<HTMLButtonElement>('#acceptAnswer'),
  toggleCamera: $<HTMLButtonElement>('#toggleCamera'),
  stopCamera: $<HTMLButtonElement>('#stopCamera'),
  regenerate: $<HTMLButtonElement>('#regenerate'),
};

let pc: RTCPeerConnection | null = null;
let porter: Porter | null = null;
let camera: CameraScanner | null = null;
let offerCode = '';
let connected = false;
let currentEcc: Ecc = 'M';
let turnServers: TurnConfig[] = [];
let connectionPath: ConnectionPath = 'unknown';
let matrix: QrMatrix | null = null;
let svgMarkup = '';
let lastPayload: PorterPayload | null = null;
const history: PorterPayload[] = [];
/** 当前正在预览的二维码哈希，用来高亮「最近接收」里选中的那个 */
let activeSha: string | null = null;

const debugEnabled =
  import.meta.env.DEV || new URLSearchParams(location.search).has('debug');

/** 诊断开关：?relayonly=1 强制只走 TURN 中继（用于验证跨网络链路） */
const relayOnly = new URLSearchParams(location.search).has('relayonly');

/** ?mode=metered 使用 Metered 房间码配对（扫一次，无需应答码） */
const meteredMode = new URLSearchParams(location.search).get('mode') === 'metered';

let meteredSession: MeteredSession | null = null;
let meteredRoom = '';

function hint(message: string, tone: 'idle' | 'warn' | 'error' = 'idle'): void {
  pairHint.textContent = message;
  pairHint.className = `hint${tone === 'idle' ? '' : ` hint--${tone}`}`;
}

function setLink(tone: 'idle' | 'busy' | 'ok' | 'warn' | 'error', text: string): void {
  setChip('#linkChip', text, tone);
  metrics.status.textContent = text;
}

function renderSvgInto(target: HTMLElement, value: QrMatrix, scale = 8): void {
  target.innerHTML = matrixToSvg(value, { scale, title: '二维码' });
}

/** 配对码二维码以「能被手机相机稳定识读」为优先：版本偏高时降到 L 级，模块更大。 */
function encodeScannable(text: string): QrMatrix {
  const bytes = utf8Encode(text);
  const matrixAtM = encodeBytes(bytes, { ecc: 'M' });
  if (matrixAtM.version <= 18) return matrixAtM;
  return encodeBytes(bytes, { ecc: 'L' });
}

async function boot(): Promise<void> {
  if (!meteredMode) await resolveTurnConfig();
  wireUi();
  if (meteredMode) {
    await startMeteredPairing();
  } else {
    await startPairing();
  }
}

/**
 * TURN 配置来源优先级：?ice=接口 > ?turn=参数/本地保存。
 * 接口模式下凭据由后端签发（带过期时间），前端不接触任何密钥。
 */
async function resolveTurnConfig(): Promise<void> {
  const endpoint = new URLSearchParams(location.search).get('ice');
  if (endpoint) {
    try {
      turnServers = await fetchIceConfig(endpoint);
      $<HTMLInputElement>('#turnUrl').value = turnServers[0]?.urls.join(' ') ?? '';
      updateTurnState();
      return;
    } catch (error) {
      hint(
        `无法从 ICE 接口获取配置：${error instanceof Error ? error.message : '未知错误'}，已回退到本地配置`,
        'warn',
      );
    }
  }
  applyStoredTurn();
}

function applyStoredTurn(): void {
  // URL 参数优先（临时分享/排障），其次本地保存
  const stored = turnFromUrl() ?? loadTurn();
  turnServers = stored ? [stored] : [];
  $<HTMLInputElement>('#turnUrl').value = stored?.urls.join(' ') ?? '';
  $<HTMLInputElement>('#turnUser').value = stored?.username ?? '';
  $<HTMLInputElement>('#turnPass').value = stored?.credential ?? '';
  updateTurnState();
}

function updateTurnState(): void {
  setText('#turnState', describeTurn(turnServers[0] ?? null));
}

function saveTurnFromUi(): void {
  const config = parseTurnInput({
    urls: $<HTMLInputElement>('#turnUrl').value,
    username: $<HTMLInputElement>('#turnUser').value,
    credential: $<HTMLInputElement>('#turnPass').value,
  });

  saveTurn(config);
  turnServers = config ? [config] : [];
  updateTurnState();
  hint(
    config
      ? 'TURN 中继已保存，并已重新生成配对码（手机端会自动继承同一组配置）。'
      : '未填写 TURN 地址，已回到仅 STUN 直连模式。',
  );
  void startPairing();
}

function clearTurn(): void {
  saveTurn(null);
  turnServers = [];
  $<HTMLInputElement>('#turnUrl').value = '';
  $<HTMLInputElement>('#turnUser').value = '';
  $<HTMLInputElement>('#turnPass').value = '';
  updateTurnState();
  hint('已清除 TURN，仅使用 STUN 直连。');
  void startPairing();
}

function wireUi(): void {
  $<HTMLButtonElement>('#copyOffer').addEventListener('click', async () => {
    if (!offerCode) return;
    const ok = await copyText(offerCode);
    hint(ok ? '配对码已复制' : '复制失败，请手动选择文本复制', ok ? 'idle' : 'warn');
  });

  buttons.accept.addEventListener('click', () => {
    void acceptFromInput();
  });

  answerInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') void acceptFromInput();
  });

  buttons.toggleCamera.addEventListener('click', () => {
    void toggleAnswerCamera();
  });

  buttons.stopCamera.addEventListener('click', () => {
    stopAnswerCamera();
  });

  buttons.downloadSvg.addEventListener('click', () => {
    if (svgMarkup) downloadText(svgMarkup, `qr-${shortSha()}.svg`, 'image/svg+xml;charset=utf-8');
  });

  buttons.downloadPng.addEventListener('click', async () => {
    if (!matrix) return;
    try {
      const blob = await matrixToPngBlob(matrix, { scale: 16 });
      downloadBlob(blob, `qr-${shortSha()}.png`);
    } catch (error) {
      hint(error instanceof Error ? error.message : 'PNG 导出失败', 'error');
    }
  });

  buttons.copySvg.addEventListener('click', async () => {
    if (!svgMarkup) return;
    const ok = await copyText(svgMarkup);
    verifyChip.textContent = ok ? 'SVG 已复制' : '复制失败';
  });

  buttons.fullscreen.addEventListener('click', async () => {
    try {
      await resultCard.requestFullscreen();
    } catch {
      hint('当前浏览器不允许全屏', 'warn');
    }
  });

  eccSelect.addEventListener('change', () => {
    currentEcc = eccSelect.value as Ecc;
    if (lastPayload) void renderPayload(lastPayload);
  });

  buttons.regenerate.addEventListener('click', () => {
    void startPairing();
  });

  $<HTMLButtonElement>('#saveTurn').addEventListener('click', () => {
    try {
      saveTurnFromUi();
    } catch (error) {
      hint(error instanceof Error ? error.message : 'TURN 配置无效', 'error');
    }
  });

  $<HTMLButtonElement>('#clearTurn').addEventListener('click', clearTurn);
}

/** 两种配对模式共用同一个面板：切换时显隐「一问一答」相关控件。 */
function setQrModeUi(visible: boolean): void {
  for (const selector of ['.steps', '.answer-entry', '.camera-slot', '#turnBox', '#regenerate', '#useMetered']) {
    const element = maybe<HTMLElement>(selector);
    if (element) element.hidden = !visible;
  }
}

/** Metered 房间码配对：手机扫一次房间码即可，无需应答码。 */
async function startMeteredPairing(): Promise<void> {
  teardown();
  setQrModeUi(false);
  setChip('#offerChip', '正在创建房间…', 'busy');
  setLink('idle', '未连接');
  sasBox.hidden = true;
  offerQr.innerHTML = '<div class="qr-loading">正在创建房间…</div>';

  meteredRoom = createRoomCode();

  try {
    renderSvgInto(offerQr, encodeScannable(buildMeteredPhoneUrl(meteredRoom)), 8);
    offerCodeEl.value = meteredRoom;
    setChip('#offerChip', '房间已创建 · 等待手机扫码', 'ok');
    hint(`房间码 ${meteredRoom}。手机扫码后会自动连接，无需应答码。`);

    meteredSession = await joinMeteredRoom(meteredRoom, {
      onState: (state) => {
        if (state === 'reconnecting') setLink('warn', '信令重连中…');
      },
      onChannel: (channel, remotePc) => {
        pc = remotePc;
        porter?.close();
        porter = new Porter(channel, 'pc');
        bindPorter(porter);
      },
      onPeerLeft: () => {
        connected = false;
        setLink('warn', '手机已离开');
      },
      onError: (error) => hint(error.message, 'error'),
    });
  } catch (error) {
    setChip('#offerChip', '创建房间失败', 'error');
    hint(error instanceof Error ? error.message : '创建房间失败', 'error');
  }
}

async function startPairing(): Promise<void> {
  teardown();
  setQrModeUi(true);
  setChip('#offerChip', '正在生成配对码…', 'busy');
  setLink('idle', '未连接');
  sasBox.hidden = true;
  offerQr.innerHTML = '<div class="qr-loading">正在生成配对二维码…</div>';

  try {
    if (relayOnly && turnServers.length === 0) {
      setChip('#offerChip', '缺少 TURN 配置', 'error');
      hint('已启用「仅中继」诊断模式，但没有配置 TURN 服务器。', 'error');
      return;
    }

    pc = createPeerConnection(turnServers, { relayOnly });
    const channel = pc.createDataChannel('porter', { ordered: true });
    porter = new Porter(channel, 'pc');
    bindPorter(porter);
    pc.onconnectionstatechange = () => {
      const state = pc?.connectionState;
      if (state === 'failed') {
        setLink('error', '直连失败');
        hint(
          '直连失败：两端网络无法穿透 NAT。若手机与电脑不在同一 Wi-Fi，请在下方「跨网络？配置 TURN 中继」填一个 TURN 服务器，保存后重新扫新的配对码。',
          'error',
        );
      }
      if (state === 'disconnected') setLink('warn', '连接中断');
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    // 配置了 TURN 时分配中继地址需要更久，放宽等待上限
    await waitForIceComplete(pc, turnServers.length > 0 || relayOnly ? 10_000 : 4000);

    const packed = await packSignal('offer', localSdp(pc), {
      turn: turnServers.length > 0 ? turnServers : undefined,
    });
    offerCode = packed.code;
    offerCodeEl.value = offerCode;

    const url = buildPhoneUrl(offerCode);
    renderSvgInto(offerQr, encodeScannable(url), 8);

    const turnNote = turnServers.length > 0 ? '，已附带 TURN 中继' : '';
    setChip('#offerChip', '配对码已就绪 · 等待手机扫描', 'ok');
    hint(
      `已生成自包含配对码（SDP ${packed.stats.jsonBytes} B → 码 ${packed.stats.packedBytes} B，${packed.stats.candidates} 个候选${turnNote}）。`,
    );
  } catch (error) {
    setChip('#offerChip', '生成失败', 'error');
    hint(error instanceof Error ? error.message : '生成配对码失败', 'error');
  }
}

function bindPorter(instance: Porter): void {
  instance.onopen = () => {
    connected = true;
    setLink('ok', '已连接 · 等待手机扫码');
    hint('加密通道已建立。现在用手机扫描要搬运的二维码。');

    const current = pc;
    if (!current) return;
    void detectConnectionPath(current).then((path) => {
      if (!connected) return;
      connectionPath = path;
      if (path === 'unknown') return;
      const label = path === 'relay' ? '中继' : '直连';
      setLink('ok', `已连接 · ${label}`);
      hint(
        path === 'relay'
          ? '当前通过 TURN 中继转发（内容仍是端到端加密的）。'
          : '当前为点对点直连，数据不经过任何服务器。',
      );
    });
  };
  instance.onsas = (sas) => {
    sasValue.textContent = sas;
    sasBox.hidden = false;
  };
  instance.onclose = () => {
    connected = false;
    setLink('warn', '连接已断开');
  };
  instance.onerror = (error) => {
    hint(error.message, 'error');
  };
  instance.onprogress = (received, total) => {
    const percent = total ? Math.round((received / total) * 100) : 0;
    setLink('busy', `接收中 ${percent}%`);
  };
  instance.onpayload = (payload) => {
    void renderPayload(payload);
  };
}

async function acceptFromInput(): Promise<void> {
  const raw = answerInput.value.trim();
  if (!raw) {
    hint('请先用摄像头扫描手机的应答码，或粘贴应答码文本。', 'warn');
    return;
  }
  try {
    await acceptAnswer(raw);
  } catch {
    /* acceptAnswer 已把错误展示到界面 */
  }
}

async function acceptAnswer(raw: string): Promise<void> {
  if (!pc || !porter) throw new Error('配对尚未初始化');
  try {
    const normalized = normalizeSignalCode(raw);
    const envelope = await unpackSignal(normalized);
    if (envelope.kind !== 'answer') throw new Error('这是配对码，不是应答码');

    setLink('busy', '正在建立直连…');
    hint('正在应用应答码，等待 DataChannel 建立…');
    await pc.setRemoteDescription({ type: 'answer', sdp: envelope.sdp });
    await porter.waitForOpen(15_000);
    stopAnswerCamera();
    answerInput.value = '';
  } catch (error) {
    stopAnswerCamera();
    setLink('error', '连接失败');
    hint(error instanceof Error ? error.message : '连接失败', 'error');
    throw error;
  }
}

async function toggleAnswerCamera(): Promise<void> {
  if (camera?.active) {
    stopAnswerCamera();
    return;
  }
  const box = $<HTMLDivElement>('#cameraBox');
  const video = $<HTMLVideoElement>('#cameraVideo');
  box.hidden = false;
  buttons.toggleCamera.textContent = '停止摄像头';

  camera = new CameraScanner({
    onResult: (result) => {
      const code = result.text.trim();
      stopAnswerCamera();
      answerInput.value = code;
      void acceptAnswer(code).catch(() => {
        /* acceptAnswer 已展示错误 */
      });
    },
    onError: (error) => hint(error.message, 'error'),
  });

  try {
    await camera.start(video);
    hint('把手机屏幕上的应答码对准取景框…');
  } catch (error) {
    stopAnswerCamera();
    hint(
      error instanceof Error ? error.message : '无法打开摄像头，可改为粘贴应答码',
      'error',
    );
  }
}

function stopAnswerCamera(): void {
  camera?.stop();
  camera = null;
  const box = $$<HTMLDivElement>('#cameraBox');
  if (box) box.hidden = true;
  buttons.toggleCamera.textContent = '用摄像头扫描应答码';
}

async function renderPayload(
  payload: PorterPayload,
  options: { record?: boolean } = {},
): Promise<void> {
  lastPayload = payload;
  const { bytes, meta } = payload;
  activeSha = meta.sha256;

  let nextMatrix: QrMatrix;
  try {
    nextMatrix = encodeBytes(bytes, { ecc: currentEcc });
  } catch (error) {
    setLink('error', '编码失败');
    hint(error instanceof Error ? error.message : '编码失败', 'error');
    return;
  }

  matrix = nextMatrix;
  svgMarkup = matrixToSvg(nextMatrix, { scale: 8, title: '二维码' });
  resultQr.innerHTML = svgMarkup;
  resultQr.dataset.empty = 'false';

  const row = metrics;
  row.bytes.textContent = `${formatBytes(bytes.length)} (${bytes.length} B)`;
  row.version.textContent = `v${nextMatrix.version}`;
  row.modules.textContent = `${nextMatrix.size} × ${nextMatrix.size}`;
  row.ecc.textContent = nextMatrix.downgradedFrom
    ? `${nextMatrix.ecc}（容量所限，自 ${nextMatrix.downgradedFrom} 降级）`
    : nextMatrix.ecc;
  row.sha.textContent = `${meta.sha256.slice(0, 16)}…`;
  row.sha.title = meta.sha256;

  for (const button of [buttons.downloadSvg, buttons.downloadPng, buttons.copySvg, buttons.fullscreen]) {
    button.disabled = false;
  }

  const text = utf8DecodeStrict(bytes);
  previewBox.hidden = false;
  previewKind.textContent = text === null ? 'BYTE · 二进制' : 'TEXT · UTF-8';
  previewText.textContent =
    text === null
      ? `${toHex(bytes.subarray(0, Math.min(bytes.length, 256)))}\n${
          bytes.length > 256 ? `… 共 ${bytes.length} 字节` : ''
        }`
      : text;

  // 从历史里点选只切换预览，不再生成新的历史条目
  if (options.record === false) {
    markActiveHistory();
  } else {
    appendHistory(payload);
  }
  verifyChip.textContent = '矢量自检中…';
  const ok = await verifyRendered(nextMatrix, bytes);
  verifyChip.textContent = ok ? '矢量自检：字节一致 ✓' : '矢量自检未通过 ✗';

  setLink('ok', ok ? '已接收 · 渲染完成' : '已接收 · 自检异常');
}

async function verifyRendered(value: QrMatrix, bytes: Uint8Array): Promise<boolean> {
  try {
    const canvas = document.createElement('canvas');
    drawMatrix(value, canvas, { scale: 6 });
    const ctx = canvas.getContext('2d');
    if (!ctx) return false;
    const decoded = decodeImageData(ctx.getImageData(0, 0, canvas.width, canvas.height), {
      inversionAttempts: 'attemptBoth',
    });
    if (!decoded || decoded.bytes.length !== bytes.length) return false;
    return decoded.bytes.every((byte, index) => byte === bytes[index]);
  } catch {
    return false;
  }
}

function appendHistory(payload: PorterPayload): void {
  const sha = payload.meta.sha256;
  const existing = history.findIndex((item) => item.meta.sha256 === sha);
  if (existing !== -1) history.splice(existing, 1);

  history.unshift({ bytes: payload.bytes, meta: payload.meta });
  if (history.length > 8) history.length = 8;
  renderHistoryList();
}

function renderHistoryList(): void {
  historyBox.hidden = history.length === 0;
  historyList.replaceChildren();

  for (const entry of history) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'history__item';
    button.dataset.sha = entry.meta.sha256;
    button.title = `${formatBytes(entry.bytes.length)} · ${entry.meta.sha256.slice(0, 12)}`;
    try {
      button.innerHTML = matrixToSvg(encodeBytes(entry.bytes, { ecc: currentEcc }), { scale: 2 });
    } catch {
      button.textContent = 'ERR';
    }
    button.addEventListener('click', () => {
      void renderPayload(entry, { record: false });
    });
    historyList.appendChild(button);
  }

  markActiveHistory();
}

/** 用描边框标示当前正在预览的二维码。 */
function markActiveHistory(): void {
  for (const child of Array.from(historyList.children)) {
    const element = child as HTMLElement;
    element.classList.toggle('history__item--active', element.dataset.sha === activeSha);
  }
}

function shortSha(): string {
  return lastPayload?.meta.sha256.slice(0, 8) ?? 'code';
}

function teardown(): void {
  stopAnswerCamera();
  porter?.close();
  porter = null;
  connected = false;
  void meteredSession?.close().catch(() => {});
  meteredSession = null;
  try {
    pc?.close();
  } catch {
    /* 忽略重复关闭 */
  }
  pc = null;
  connectionPath = 'unknown';
  setText('#sasValue', '----');
  sasBox.hidden = true;
}

function installDebugApi(): void {
  if (!debugEnabled) return;
  const api = {
    get offerCode(): string {
      return offerCode;
    },
    get connected(): boolean {
      return connected;
    },
    get sas(): string | null {
      return porter?.sas ?? null;
    },
    get lastBytes(): Uint8Array | null {
      return lastPayload ? new Uint8Array(lastPayload.bytes) : null;
    },
    get svg(): string {
      return svgMarkup;
    },
    get turn(): TurnConfig[] {
      return turnServers.map((entry) => ({
        ...entry,
        urls: [...entry.urls],
      }));
    },
    get path(): ConnectionPath {
      return connectionPath;
    },
    get offerSdp(): string {
      return pc?.localDescription?.sdp ?? '';
    },
    get room(): string {
      return meteredRoom;
    },
    acceptAnswer: (code: string) => acceptAnswer(code),
    verify: async (): Promise<boolean> => {
      if (!matrix || !lastPayload) return false;
      return verifyRendered(matrix, lastPayload.bytes);
    },
  };
  (window as unknown as { __porter: unknown }).__porter = api;
}

installDebugApi();
void boot();
