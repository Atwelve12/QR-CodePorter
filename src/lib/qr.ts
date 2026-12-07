/**
 * 二维码编码：把「原始字节」按 8-bit Byte 模式重新编码为矩阵，并渲染为 SVG / PNG。
 *
 * 关键点：
 * - qrcode-generator 的 stringToBytes 默认按 charCode & 0xff 映射，正好是字节语义，
 *   因此把字节转成「每个字符 1 字节」的二进制字符串即可做到字节级无损。
 * - SVG 使用整数模块坐标 + shape-rendering="crispEdges"，任意缩放与高分屏下都锐利。
 * - PNG 走 canvas 整数像素绘制，仅用于导出与自动化校验。
 */

import qrcodegen from 'qrcode-generator';

export type Ecc = 'L' | 'M' | 'Q' | 'H';

export interface QrMatrix {
  /** 模块数（不含静默区） */
  size: number;
  /** 二维码版本 1–40 */
  version: number;
  ecc: Ecc;
  /** 行优先的模块位图，1 = 深色 */
  bits: Uint8Array;
  /** 因容量不足而自动降级时，记录用户原本要求的等级 */
  downgradedFrom?: Ecc;
}

/** 单张二维码的理论最大字节数（版本 40-L，Byte 模式） */
export const MAX_QR_BYTES = 2953;

/** 从高到低，降级时按顺序尝试 */
const ECC_ORDER: Ecc[] = ['H', 'Q', 'M', 'L'];

function bytesToBinaryString(bytes: Uint8Array): string {
  let out = '';
  const step = 0x4000;
  for (let i = 0; i < bytes.length; i += step) {
    out += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return out;
}

function encodeAtEcc(bytes: Uint8Array, ecc: Ecc): QrMatrix {
  const qr = qrcodegen(0, ecc);
  qr.addData(bytesToBinaryString(bytes), 'Byte');
  qr.make();

  const size = qr.getModuleCount();
  const version = (size - 17) / 4;
  if (!Number.isInteger(version) || version < 1 || version > 40) {
    throw new Error(`二维码生成异常：模块数 ${size}`);
  }

  const bits = new Uint8Array(size * size);
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      bits[row * size + col] = qr.isDark(row, col) ? 1 : 0;
    }
  }
  return { size, version, ecc, bits };
}

export interface EncodeOptions {
  ecc?: Ecc;
  /** 容量不足时是否允许自动降低纠错等级（默认 true） */
  allowDowngrade?: boolean;
}

export function encodeBytes(bytes: Uint8Array, options: EncodeOptions = {}): QrMatrix {
  const requested = options.ecc ?? 'M';
  const allowDowngrade = options.allowDowngrade ?? true;

  if (bytes.length > MAX_QR_BYTES) {
    throw new Error(
      `数据 ${bytes.length} 字节，超过单张二维码上限 ${MAX_QR_BYTES} 字节（版本 40-L）`,
    );
  }

  const candidates = allowDowngrade
    ? ECC_ORDER.slice(ECC_ORDER.indexOf(requested))
    : [requested];

  let lastError: unknown;
  for (const ecc of candidates) {
    try {
      const matrix = encodeAtEcc(bytes, ecc);
      if (ecc !== requested) matrix.downgradedFrom = requested;
      return matrix;
    } catch (error) {
      lastError = error;
    }
  }

  throw new Error(
    `无法编码：${bytes.length} 字节在纠错等级 ${candidates.join('/')} 下均超出容量` +
      (lastError instanceof Error ? `（${lastError.message}）` : ''),
  );
}

export interface SvgOptions {
  /** 静默区宽度，单位为模块，QR 规范建议 4 */
  margin?: number;
  /** 默认显示尺寸 = 模块数 × scale，不影响矢量清晰度 */
  scale?: number;
  dark?: string;
  light?: string;
  /** 是否绘制白色底板（透明背景会让部分扫码器失败，默认 true） */
  background?: boolean;
  title?: string;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 把同色连续模块合并为 h/v 线段，整张图输出为单条 path。 */
export function matrixToSvg(matrix: QrMatrix, options: SvgOptions = {}): string {
  const margin = options.margin ?? 4;
  const scale = options.scale ?? 8;
  const dark = options.dark ?? '#000000';
  const light = options.light ?? '#ffffff';
  const background = options.background ?? true;
  const { size, bits } = matrix;

  const total = size + margin * 2;
  const parts: string[] = [];

  for (let row = 0; row < size; row += 1) {
    let col = 0;
    while (col < size) {
      if (bits[row * size + col] !== 1) {
        col += 1;
        continue;
      }
      let run = 1;
      while (col + run < size && bits[row * size + col + run] === 1) run += 1;
      parts.push(`M${col + margin} ${row + margin}h${run}v1h-${run}z`);
      col += run;
    }
  }

  const px = total * scale;
  const title = escapeXml(options.title ?? 'QR Code');
  const bg = background ? `<rect width="${total}" height="${total}" fill="${light}"/>` : '';

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" ` +
    `viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img" aria-label="${title}">` +
    `<title>${title}</title>${bg}<path fill="${dark}" d="${parts.join('')}"/></svg>`
  );
}

/** 整数像素绘制矩阵，用于 PNG 导出与「渲染结果再解码」校验。 */
export function drawMatrix(
  matrix: QrMatrix,
  canvas: HTMLCanvasElement,
  options: { margin?: number; scale?: number; light?: string; dark?: string } = {},
): void {
  const margin = options.margin ?? 4;
  const scale = options.scale ?? 12;
  const total = matrix.size + margin * 2;
  const px = total * scale;

  canvas.width = px;
  canvas.height = px;

  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('当前环境不支持 Canvas 2D');

  ctx.imageSmoothingEnabled = false;
  ctx.fillStyle = options.light ?? '#ffffff';
  ctx.fillRect(0, 0, px, px);
  ctx.fillStyle = options.dark ?? '#000000';
  for (let row = 0; row < matrix.size; row += 1) {
    for (let col = 0; col < matrix.size; col += 1) {
      if (matrix.bits[row * matrix.size + col] === 1) {
        ctx.fillRect((col + margin) * scale, (row + margin) * scale, scale, scale);
      }
    }
  }
}

export async function matrixToPngBlob(
  matrix: QrMatrix,
  options: { margin?: number; scale?: number } = {},
): Promise<Blob> {
  const canvas = document.createElement('canvas');
  drawMatrix(matrix, canvas, options);
  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('PNG 导出失败'));
    }, 'image/png');
  });
}
