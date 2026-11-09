// Writes build/icon.ico for the desktop shortcut: the same navy tile with an orange and a
// green bar as the tray icon, at 16, 32 and 48 px. Run once: node tools/make-icon.mjs
import fs from 'node:fs';
import path from 'node:path';

const NAVY = [0x0f, 0x23, 0x41];
const ORANGE = [0xff, 0x45, 0x00];
const GREEN = [0x78, 0x99, 0x22];

// Bar positions as fractions of the tile, matching the 16 px tray drawing in src/main.js.
function pixel(x, y, s) {
  const fx = (x + 0.5) / s;
  const fy = (y + 0.5) / s;
  if (fy >= 4 / 16 && fy < 7 / 16 && fx >= 2 / 16 && fx < 14 / 16) return ORANGE;
  if (fy >= 9 / 16 && fy < 12 / 16 && fx >= 2 / 16 && fx < 10 / 16) return GREEN;
  return NAVY;
}

// ICO entries hold a BMP without its file header: BITMAPINFOHEADER with doubled height,
// bottom-up BGRA rows, then a 1-bit AND mask (all zero = fully opaque).
function bmpEntry(s) {
  const maskRow = Math.ceil(s / 32) * 4;
  const buf = Buffer.alloc(40 + s * s * 4 + maskRow * s);
  buf.writeUInt32LE(40, 0);
  buf.writeInt32LE(s, 4);
  buf.writeInt32LE(s * 2, 8);
  buf.writeUInt16LE(1, 12);
  buf.writeUInt16LE(32, 14);
  buf.writeUInt32LE(s * s * 4 + maskRow * s, 20);
  for (let y = 0; y < s; y++) {
    for (let x = 0; x < s; x++) {
      const [r, g, b] = pixel(x, s - 1 - y, s);
      const o = 40 + (y * s + x) * 4;
      buf[o] = b;
      buf[o + 1] = g;
      buf[o + 2] = r;
      buf[o + 3] = 0xff;
    }
  }
  return buf;
}

const sizes = [16, 32, 48];
const images = sizes.map(bmpEntry);
const header = Buffer.alloc(6 + 16 * sizes.length);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(sizes.length, 4);
let offset = header.length;
sizes.forEach((s, i) => {
  const e = 6 + i * 16;
  header[e] = s;
  header[e + 1] = s;
  header.writeUInt16LE(1, e + 4);
  header.writeUInt16LE(32, e + 6);
  header.writeUInt32LE(images[i].length, e + 8);
  header.writeUInt32LE(offset, e + 12);
  offset += images[i].length;
});

const out = path.resolve(import.meta.dirname, '..', 'build', 'icon.ico');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, Buffer.concat([header, ...images]));
console.log(`wrote ${out} (${offset} bytes)`);
