import { describe, expect, it } from 'vitest';
import jsQR from 'jsqr';
import { MAX_QR_BYTES, encodeBytes, matrixToSvg, type QrMatrix } from '../src/lib/qr';

/** 确定性伪随机，避免测试波动 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function bytesOf(length: number, seed = 7): Uint8Array {
  const random = mulberry32(seed);
  return Uint8Array.from({ length }, () => Math.floor(random() * 256));
}

/** 把矩阵栅格化成 RGBA，直接喂给 jsQR —— 等价于「屏幕/打印」后的真实扫码。 */
function rasterize(matrix: QrMatrix, scale = 5, margin = 4) {
  const total = matrix.size + margin * 2;
  const px = total * scale;
  const data = new Uint8ClampedArray(px * px * 4).fill(255);

  for (let row = 0; row < matrix.size; row += 1) {
    for (let col = 0; col < matrix.size; col += 1) {
      if (matrix.bits[row * matrix.size + col] !== 1) continue;
      for (let y = 0; y < scale; y += 1) {
        for (let x = 0; x < scale; x += 1) {
          const pxX = (col + margin) * scale + x;
          const pxY = (row + margin) * scale + y;
          const index = (pxY * px + pxX) * 4;
          data[index] = 0;
          data[index + 1] = 0;
          data[index + 2] = 0;
        }
      }
    }
  }
  return { data, width: px, height: px };
}

function decode(matrix: QrMatrix, scale = 5): Uint8Array {
  const { data, width, height } = rasterize(matrix, scale);
  const result = jsQR(data, width, height, { inversionAttempts: 'attemptBoth' });
  if (!result) throw new Error('jsQR 未能识别重新编码后的二维码');
  return Uint8Array.from(result.binaryData);
}

describe('二维码字节级重编码', () => {
  const cases: Array<[string, Uint8Array]> = [
    ['单个 0x00', Uint8Array.of(0x00)],
    ['单个 0xff', Uint8Array.of(0xff)],
    ['极值组合', Uint8Array.of(0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff)],
    ['随机 32 B', bytesOf(32)],
    ['随机 200 B', bytesOf(200, 11)],
    ['随机 800 B', bytesOf(800, 12)],
    ['随机 1600 B', bytesOf(1600, 13)],
  ];

  for (const [name, bytes] of cases) {
    it(`解码回原始字节：${name}`, () => {
      const matrix = encodeBytes(bytes, { ecc: 'M' });
      const decoded = decode(matrix);
      expect(decoded.length).toBe(bytes.length);
      expect(Array.from(decoded)).toEqual(Array.from(bytes));
    });
  }

  it('超过 M 级容量时自动降级纠错等级，仍然字节一致', () => {
    const bytes = bytesOf(2500, 21);
    const matrix = encodeBytes(bytes, { ecc: 'M' });
    expect(matrix.ecc).toBe('L');
    expect(matrix.downgradedFrom).toBe('M');
    expect(Array.from(decode(matrix))).toEqual(Array.from(bytes));
  });

  it('超过单张二维码上限时给出明确错误', () => {
    expect(() => encodeBytes(bytesOf(MAX_QR_BYTES + 1))).toThrow(/超过单张二维码上限/);
  });

  it('小数据使用低版本，避免二维码过密', () => {
    const matrix = encodeBytes(new TextEncoder().encode('hello'), { ecc: 'M' });
    expect(matrix.version).toBeLessThanOrEqual(2);
    // 版本 N 的模块数 = 17 + 4N
    expect(matrix.size).toBe(17 + 4 * matrix.version);
  });

  it('SVG 输出为矢量并启用 crispEdges', () => {
    const matrix = encodeBytes(bytesOf(120, 3));
    const svg = matrixToSvg(matrix, { scale: 8 });
    expect(svg.startsWith('<svg')).toBe(true);
    expect(svg).toContain('shape-rendering="crispEdges"');
    expect(svg).toContain(`viewBox="0 0 ${matrix.size + 8} ${matrix.size + 8}"`);
    expect(svg).toContain('<path fill="#000000"');
    // 静默区底板存在，保证扫码器有白边
    expect(svg).toContain('<rect width=');
  });

  it('同一份字节的编码结果稳定', () => {
    const bytes = bytesOf(64, 5);
    const first = encodeBytes(bytes, { ecc: 'Q' });
    const second = encodeBytes(bytes, { ecc: 'Q' });
    expect(Array.from(first.bits)).toEqual(Array.from(second.bits));
  });
});
