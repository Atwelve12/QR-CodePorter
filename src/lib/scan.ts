/**
 * 扫码：jsQR 从相机帧或图片中解出二维码，优先返回 binaryData（原始字节），
 * 而不是 data（经过 UTF-8 解码的字符串），这是二进制无损的前提。
 */

import jsQR from 'jsqr';
import type { QRCode as JsQrResult } from 'jsqr';

export interface ScanResult {
  bytes: Uint8Array;
  /** jsQR 解析出的文本（可能是有损的，仅用于展示） */
  text: string;
  /** 是否为 Byte 模式（binaryData 非空） */
  binary: boolean;
  version: number;
}

export function toScanResult(result: JsQrResult): ScanResult {
  const binaryData = Array.isArray(result.binaryData) ? result.binaryData : [];
  const binary = binaryData.length > 0;
  const bytes = binary
    ? Uint8Array.from(binaryData)
    : new TextEncoder().encode(result.data);
  return { bytes, text: result.data, binary, version: result.version };
}

export function decodeImageData(
  image: ImageData,
  options: { inversionAttempts?: 'dontInvert' | 'attemptBoth' | 'invertFirst' } = {},
): ScanResult | null {
  const result = jsQR(image.data, image.width, image.height, {
    inversionAttempts: options.inversionAttempts ?? 'attemptBoth',
  });
  return result ? toScanResult(result) : null;
}

interface LoadedImage {
  source: CanvasImageSource;
  width: number;
  height: number;
  dispose: () => void;
}

/**
 * createImageBitmap 更快，但不支持 SVG（下载的二维码正是 SVG），
 * 因此失败时退回 <img> 解码，兼容各类图片格式。
 */
async function loadImage(file: File): Promise<LoadedImage> {
  try {
    const bitmap = await createImageBitmap(file);
    return {
      source: bitmap,
      width: bitmap.width,
      height: bitmap.height,
      dispose: () => bitmap.close(),
    };
  } catch {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.decoding = 'async';
    try {
      await new Promise<void>((resolve, reject) => {
        image.onload = () => resolve();
        image.onerror = () => reject(new Error('图片无法解析'));
        image.src = url;
      });
    } catch (error) {
      URL.revokeObjectURL(url);
      throw error;
    }

    const width = image.naturalWidth || image.width;
    const height = image.naturalHeight || image.height;
    if (!width || !height) {
      URL.revokeObjectURL(url);
      throw new Error('图片没有有效尺寸');
    }

    return {
      source: image,
      width,
      height,
      dispose: () => URL.revokeObjectURL(url),
    };
  }
}

/** 从相册图片解码：先缩放上限 1600px，兼顾速度与密集码识别率。 */
export async function decodeImageFile(file: File): Promise<ScanResult | null> {
  const image = await loadImage(file);
  try {
    const scale = Math.min(1, 1600 / Math.max(image.width, image.height));
    const width = Math.max(1, Math.round(image.width * scale));
    const height = Math.max(1, Math.round(image.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('当前环境不支持 Canvas 2D');
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(image.source, 0, 0, width, height);
    return decodeImageData(ctx.getImageData(0, 0, width, height), {
      inversionAttempts: 'attemptBoth',
    });
  } finally {
    image.dispose();
  }
}

export interface CameraHandlers {
  onResult: (result: ScanResult) => void;
  onError?: (error: Error) => void;
}

export class CameraScanner {
  private stream: MediaStream | null = null;
  private video: HTMLVideoElement | null = null;
  private rafId: number | null = null;
  private running = false;
  private lastFrameAt = 0;
  private readonly canvas = document.createElement('canvas');
  private readonly context: CanvasRenderingContext2D | null;
  private readonly handlers: CameraHandlers;
  private currentDeviceId: string | null = null;
  private paused = false;

  constructor(handlers: CameraHandlers) {
    this.handlers = handlers;
    this.context = this.canvas.getContext('2d', { willReadFrequently: true });
  }

  get active(): boolean {
    return this.running;
  }

  get track(): MediaStreamTrack | null {
    return this.stream?.getVideoTracks()[0] ?? null;
  }

  static get supported(): boolean {
    return Boolean(navigator.mediaDevices?.getUserMedia) && window.isSecureContext;
  }

  static async cameras(): Promise<MediaDeviceInfo[]> {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((device) => device.kind === 'videoinput');
  }

  async start(video: HTMLVideoElement, deviceId?: string): Promise<void> {
    if (!CameraScanner.supported) {
      throw new Error('摄像头需要 HTTPS（或 localhost）环境，请通过 GitHub Pages 打开');
    }
    if (!this.context) throw new Error('当前环境不支持 Canvas 2D');

    this.stop();
    this.video = video;
    this.paused = false;

    const constraints: MediaStreamConstraints = {
      audio: false,
      video: {
        ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
        ...(!deviceId ? { facingMode: { ideal: 'environment' } } : {}),
        width: { ideal: 1920 },
        height: { ideal: 1080 },
      },
    };

    this.stream = await navigator.mediaDevices.getUserMedia(constraints);
    this.currentDeviceId = this.track?.getSettings().deviceId ?? deviceId ?? null;

    video.srcObject = this.stream;
    video.muted = true;
    await video.play();

    this.running = true;
    this.lastFrameAt = 0;
    this.scheduleTick();
  }

  stop(): void {
    this.running = false;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop();
      this.stream = null;
    }
    if (this.video) {
      this.video.srcObject = null;
      this.video = null;
    }
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
  }

  async nextDevice(): Promise<string | null> {
    const cameras = await CameraScanner.cameras();
    if (cameras.length < 2) return null;
    const index = cameras.findIndex((camera) => camera.deviceId === this.currentDeviceId);
    const next = cameras[(index + 1) % cameras.length];
    return next.deviceId;
  }

  async setTorch(on: boolean): Promise<boolean> {
    const track = this.track;
    if (!track?.getCapabilities) return false;
    const capabilities = track.getCapabilities() as MediaTrackCapabilities & { torch?: boolean };
    if (!capabilities.torch) return false;
    try {
      await track.applyConstraints({
        advanced: [{ torch: on } as unknown as MediaTrackConstraintSet],
      });
      return true;
    } catch {
      return false;
    }
  }

  private scheduleTick(): void {
    this.rafId = requestAnimationFrame((now) => this.tick(now));
  }

  private tick(now: number): void {
    if (!this.running) return;
    this.scheduleTick();
    if (this.paused) return;
    if (now - this.lastFrameAt < 90) return;
    this.lastFrameAt = now;

    const video = this.video;
    const ctx = this.context;
    if (!video || !ctx || video.readyState < 2) return;

    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh) return;

    const scale = Math.min(1, 880 / Math.max(vw, vh));
    const width = Math.max(1, Math.round(vw * scale));
    const height = Math.max(1, Math.round(vh * scale));
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }

    ctx.drawImage(video, 0, 0, width, height);
    let result: ScanResult | null = null;
    try {
      result = decodeImageData(ctx.getImageData(0, 0, width, height), {
        inversionAttempts: 'dontInvert',
      });
    } catch (error) {
      this.handlers.onError?.(error instanceof Error ? error : new Error(String(error)));
    }

    if (result) {
      this.paused = true;
      this.handlers.onResult(result);
    }
  }
}
