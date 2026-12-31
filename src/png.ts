import { crc32, deflateSync, inflateSync } from 'node:zlib';

/** Decoded pixels: 4 bytes (RGBA) each, row by row. */
export type Image = { width: number; height: number; data: Buffer };

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// Larger than any screen; bounds the memory a crafted header can ask for.
const MAX_PIXELS = 16_777_216;

/** 8-bit PNG: RGB when every pixel is opaque, else RGBA. */
export function encodePng({ width, height, data }: Image): Buffer {
  let channels = 3;
  for (let index = 3; index < data.length; index += 4) if (data[index] !== 255) { channels = 4; break; }
  const stride = width * channels + 1;
  const rows = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const from = (y * width + x) * 4;
      data.copy(rows, y * stride + 1 + x * channels, from, from + channels);
    }
  }
  const chunk = (type: string, body: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(body.length, 0);
    head.write(type, 4, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body, crc32(type)), 0);
    return Buffer.concat([head, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, channels === 3 ? 2 : 6, 0, 0, 0], 8); // 8-bit, no interlace
  return Buffer.concat([SIGNATURE, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(rows, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

// The predictor of PNG filter 4: whichever of left, up, and up-left is closest to left + up - upLeft.
function paeth(left: number, up: number, upLeft: number): number {
  const fromLeft = Math.abs(up - upLeft);
  const fromUp = Math.abs(left - upLeft);
  const fromUpLeft = Math.abs(left + up - 2 * upLeft);
  return fromLeft <= fromUp && fromLeft <= fromUpLeft ? left : fromUp <= fromUpLeft ? up : upLeft;
}

/** Reads the PNGs that screenshots produce: 8-bit RGB or RGBA, not interlaced. The input may be any file, so every length is checked. */
export function decodePng(file: Buffer): Image {
  const invalid = (why: string) => new Error(`Invalid PNG: ${why}`);
  if (!file.subarray(0, 8).equals(SIGNATURE)) throw invalid('not a PNG file');
  let header: { width: number; height: number; channels: number } | undefined;
  const idat: Buffer[] = [];
  for (let offset = 8; ;) {
    if (offset + 12 > file.length) throw invalid('truncated');
    const length = file.readUInt32BE(offset);
    if (length > file.length - offset - 12) throw invalid('truncated');
    const type = file.toString('latin1', offset + 4, offset + 8);
    const body = file.subarray(offset + 8, offset + 8 + length);
    if (file.readUInt32BE(offset + 8 + length) !== crc32(file.subarray(offset + 4, offset + 8 + length))) throw invalid('bad checksum');
    offset += 12 + length;
    if (!header) {
      if (type !== 'IHDR' || length !== 13) throw invalid('missing header');
      const width = body.readUInt32BE(0);
      const height = body.readUInt32BE(4);
      const [depth, color, compression, filter, interlace] = body.subarray(8);
      if (depth !== 8 || (color !== 2 && color !== 6) || compression !== 0 || filter !== 0 || interlace !== 0) throw invalid('only 8-bit RGB or RGBA without interlace is supported');
      if (!width || !height || width * height > MAX_PIXELS) throw invalid(`unsupported size ${width}x${height}`);
      header = { width, height, channels: color === 2 ? 3 : 4 };
    } else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
  }
  const { width, height, channels } = header;
  const stride = width * channels;
  const size = (stride + 1) * height;
  const raw = inflateSync(Buffer.concat(idat), { maxOutputLength: size });
  if (raw.length !== size) throw invalid('truncated pixel data');
  const data = Buffer.alloc(width * height * 4, 255);
  let previous = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const start = y * (stride + 1);
    const type = raw[start]!;
    if (type > 4) throw invalid(`unknown filter ${type}`);
    const row = raw.subarray(start + 1, start + 1 + stride);
    // Undone in place: each byte adds a prediction from bytes already restored to its left and above.
    if (type) for (let i = 0; i < stride; i++) {
      const left = i >= channels ? row[i - channels]! : 0;
      const up = previous[i]!;
      const upLeft = i >= channels ? previous[i - channels]! : 0;
      row[i] = (row[i]! + (type === 1 ? left : type === 2 ? up : type === 3 ? (left + up) >> 1 : paeth(left, up, upLeft))) & 255;
    }
    for (let x = 0; x < width; x++) row.copy(data, (y * width + x) * 4, x * channels, x * channels + channels);
    previous = row;
  }
  return { width, height, data };
}

/** Encodes to base64, sampling every n-th pixel until `fits` accepts it. width and height stay those of the input. */
export function fitImage(image: Image, fits: (data: string) => boolean, steps = [1, 2, 3, 4, 6, 8, 12, 16]): { captured: true; mimeType: 'image/png'; data: string; width: number; height: number; scale?: number } | { captured: false; reason: 'RESPONSE_LIMIT' } {
  // ponytail: nearest-pixel sampling keeps this dependency-free; box filtering would read text better when downscaled.
  for (const step of steps) {
    const width = Math.ceil(image.width / step);
    const height = Math.ceil(image.height / step);
    const sampled = step === 1 ? image.data : Buffer.alloc(width * height * 4);
    if (step > 1) for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const from = (y * step * image.width + x * step) * 4;
        image.data.copy(sampled, (y * width + x) * 4, from, from + 4);
      }
    }
    const data = encodePng({ width, height, data: sampled }).toString('base64');
    if (fits(data)) return { captured: true, mimeType: 'image/png', data, width: image.width, height: image.height, ...(step > 1 ? { scale: 1 / step } : {}) };
  }
  return { captured: false, reason: 'RESPONSE_LIMIT' };
}
