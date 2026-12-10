#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePngRgba(width, height, pixels) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * stride] = 0; // filter None
    pixels.copy(raw, y * stride + 1, y * width * 4, (y + 1) * width * 4);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

function blendPixel(buf, idx, r, g, b, alpha) {
  const a = Math.max(0, Math.min(1, alpha));
  const inv = 1 - a;
  const oldA = buf[idx + 3] / 255;
  const outA = a + oldA * inv;
  if (outA <= 0) return;
  buf[idx] = Math.round((r * a + buf[idx] * oldA * inv) / outA);
  buf[idx + 1] = Math.round((g * a + buf[idx + 1] * oldA * inv) / outA);
  buf[idx + 2] = Math.round((b * a + buf[idx + 2] * oldA * inv) / outA);
  buf[idx + 3] = Math.round(outA * 255);
}

/**
 * Draw a crisp circular emblem with a crescent/chord motif and status accent ring.
 */
function renderIcon(size, [accentR, accentG, accentB], [bgR, bgG, bgB] = [20, 25, 34]) {
  const pixels = Buffer.alloc(size * size * 4);
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const outerR = size * 0.45;
  const ringInner = size * 0.36;

  // Crescent/chord inner cutout circle offset to look like a stylized closed lid / moon + chord bars
  const barW = Math.max(1.5, size * 0.065);
  const barGap = size * 0.11;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const idx = (y * size + x) * 4;
      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.hypot(dx, dy);

      // Base circular badge with 1px anti-aliased edge
      const bodyCov = Math.max(0, Math.min(1, outerR + 0.6 - dist));
      if (bodyCov > 0) {
        blendPixel(pixels, idx, bgR, bgG, bgB, bodyCov);
      }

      // Accent outer ring
      if (dist >= ringInner - 0.8 && dist <= outerR + 0.6) {
        const innerCov = Math.max(0, Math.min(1, dist - (ringInner - 0.8)));
        const ringCov = Math.min(bodyCov, innerCov);
        if (ringCov > 0) {
          blendPixel(pixels, idx, accentR, accentG, accentB, ringCov);
        }
      }

      // Three stylized equalizer/chord vertical bars inside the circle
      const barSpecs = [
        { bx: cx - barGap, halfH: size * 0.11 },
        { bx: cx, halfH: size * 0.17 },
        { bx: cx + barGap, halfH: size * 0.13 }
      ];
      for (const bar of barSpecs) {
        const distX = Math.abs(x - bar.bx) - barW / 2;
        const distY = Math.abs(y - cy) - bar.halfH;
        const sdf = Math.max(distX, distY);
        const barCov = Math.max(0, Math.min(1, 0.7 - sdf));
        if (barCov > 0) {
          blendPixel(pixels, idx, accentR, accentG, accentB, barCov);
        }
      }
    }
  }

  return encodePngRgba(size, size, pixels);
}

function generateAll() {
  const outDir = path.resolve(__dirname, '..', 'assets', 'icons');
  fs.mkdirSync(outDir, { recursive: true });

  const specs = [
    { name: 'closed-chord.png', size: 256, accent: [86, 196, 150] },
    { name: 'tray-idle.png', size: 32, accent: [148, 163, 184] },
    { name: 'tray-protected.png', size: 32, accent: [52, 211, 153] },
    { name: 'tray-warning.png', size: 32, accent: [245, 158, 11] },
    { name: 'tray-error.png', size: 32, accent: [248, 113, 113] }
  ];

  for (const spec of specs) {
    const buf = renderIcon(spec.size, spec.accent);
    fs.writeFileSync(path.join(outDir, spec.name), buf);
  }
  console.log(`Generated ${specs.length} icons in ${outDir}`);
}

generateAll();

