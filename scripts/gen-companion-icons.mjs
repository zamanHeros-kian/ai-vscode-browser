/**
 * Generates the companion extension's toolbar icons (16/32/48/128 PNG) —
 * a browser window with an AI spark — without any image library: raw RGBA
 * pixels -> zlib -> PNG chunks. Run once: node scripts/gen-companion-icons.mjs
 */
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import { fileURLToPath } from 'url';

const outDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'companion-extension', 'icons');
fs.mkdirSync(outDir, { recursive: true });

function crc32(buf) {
  let c;
  const table = [];
  for (let n = 0; n < 256; n++) {
    c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  let crc = 0xffffffff;
  for (const b of buf) crc = table[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function png(size, pixels) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // filter: none
    pixels.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function draw(size) {
  const px = Buffer.alloc(size * size * 4);
  const set = (x, y, r, g, b, a = 255) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const i = (y * size + x) * 4;
    px[i] = r; px[i + 1] = g; px[i + 2] = b; px[i + 3] = a;
  };
  const s = size / 128; // design grid is 128
  const margin = Math.round(8 * s);
  const bodyR = Math.round(14 * s);
  const barH = Math.round(26 * s);

  const insideRounded = (x, y) => {
    const rx = x - margin, ry = y - margin;
    const w = size - 2 * margin, h = size - 2 * margin;
    if (x < margin || y < margin || x >= size - margin || y >= size - margin) return false;
    const rr = bodyR;
    const cx = Math.max(rr, Math.min(w - rr, rx));
    const cy = Math.max(rr, Math.min(h - rr, ry));
    return (rx - cx) * (rx - cx) + (ry - cy) * (ry - cy) <= rr * rr || (rx >= 0 && rx < w && ry >= 0 && ry < h && (rx < rr || rx >= w - rr ? ry >= 0 && ry < h : true));
  };
  void insideRounded;

  // window body: blue (#1f6fd0) with rounded-ish corners
  const blue = [0x25, 0x72, 0xd6];
  const dark = [0x14, 0x4a, 0x91];
  for (let y = margin; y < size - margin; y++) {
    for (let x = margin; x < size - margin; x++) {
      const inTopBar = y < margin + barH;
      const c = inTopBar ? dark : blue;
      set(x, y, c[0], c[1], c[2]);
    }
  }
  // traffic dots in the top bar
  const dotY = Math.round(margin + barH / 2);
  const dotR = Math.max(1, Math.round(4 * s));
  [[margin + Math.round(12 * s), 0xff, 0x9f, 0x43], [margin + Math.round(26 * s), 0xff, 0xd6, 0x6b], [margin + Math.round(40 * s), 0x6f, 0xd1, 0x8f]].forEach(([dx, r, g, b]) => {
    for (let y = dotY - dotR; y <= dotY + dotR; y++) for (let x = dx - dotR; x <= dx + dotR; x++) if ((x - dx) ** 2 + (y - dotY) ** 2 <= dotR * dotR) set(x, y, r, g, b);
  });
  // AI spark (4-point star) centered in the body
  const cx = Math.round(size / 2), cy = Math.round(margin + barH + (size - 2 * margin - barH) / 2);
  const arm = Math.round(26 * s), inner = Math.round(6 * s);
  for (let y = cy - arm; y <= cy + arm; y++) {
    for (let x = cx - arm; x <= cx + arm; x++) {
      const dx = Math.abs(x - cx), dy = Math.abs(y - cy);
      if (dx + dy <= arm && dx <= inner + (arm - Math.max(dx, dy)) * 0 + inner * (1 - (dx + dy) / arm) + 1) {
        if (dx * dy <= inner * inner || dx + dy <= arm) set(x, y, 0xff, 0xff, 0xff);
      }
    }
  }
  return png(size, px);
}

for (const size of [16, 32, 48, 128]) {
  fs.writeFileSync(path.join(outDir, `icon${size}.png`), draw(size));
  console.log(`wrote icons/icon${size}.png`);
}
