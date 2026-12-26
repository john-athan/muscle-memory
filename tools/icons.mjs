#!/usr/bin/env node
// Draws the extension icons, with nothing but Node.
//
//   node tools/icons.mjs           write src/icons/icon{16,48,128}.png
//   node tools/icons.mjs --check   fail when a committed PNG is not what this draws
//
// A keycap on a dark tile, its face showing a reload arrow: ⇧⌘R means hard reload, which is the chord Figma takes
// away and this extension gives back. The chord sits in the corner as a small legend, the way real keycaps print
// theirs, and is dropped at 16px where it would only be noise.
//
// The geometry is written on a 128 unit canvas, the same one as meta/icon.svg. Each shape is a signed distance
// function, which gives anti-aliasing without a rasteriser. Everything is drawn at eight times the final size and
// reduced with a Lanczos filter: drawing straight to 16x16 leaves strokes landing between pixels however good the
// anti-aliasing is.
import { deflateSync, inflateSync, crc32 } from "node:zlib";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";

const SS = 8;
const SIZES = [16, 48, 128];

// -- shapes: (x, y) -> distance to the outline, negative inside --

const { abs, hypot, min, max, PI } = Math;

const roundRect = (x0, y0, w, h, r) => (x, y) => {
  const dx = abs(x - x0 - w / 2) - (w / 2 - r), dy = abs(y - y0 - h / 2) - (h / 2 - r);
  return hypot(max(dx, 0), max(dy, 0)) + min(max(dx, dy), 0) - r;
};

const segment = (x, y, [ax, ay], [bx, by]) => {
  const dx = bx - ax, dy = by - ay;
  const t = max(0, min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
  return hypot(x - ax - t * dx, y - ay - t * dy);
};

const edges = pts => pts.map((p, i) => [p, pts[(i + 1) % pts.length]]);
const outline = pts => (x, y) => min(...edges(pts).map(([a, b]) => segment(x, y, a, b)));

const polygon = pts => (x, y) => {
  let inside = false;
  for (const [[ax, ay], [bx, by]] of edges(pts))
    if ((ay > y) !== (by > y) && x < ax + ((y - ay) / (by - ay)) * (bx - ax)) inside = !inside;
  return (inside ? -1 : 1) * outline(pts)(x, y);
};

const circle = (cx, cy, r) => (x, y) => hypot(x - cx, y - cy) - r;
const ring = (cx, cy, r) => (x, y) => abs(circle(cx, cy, r)(x, y));

/** A clockwise arc from a0 to a1 degrees (y down), the distance to the line itself. */
const arc = (cx, cy, r, a0, a1) => {
  const end = a => [cx + r * Math.cos((a * PI) / 180), cy + r * Math.sin((a * PI) / 180)];
  const [s, e] = [end(a0), end(a1)];
  return (x, y) => {
    const turn = ((Math.atan2(y - cy, x - cx) * 180) / PI - a0 + 720) % 360;
    if (turn <= a1 - a0) return abs(hypot(x - cx, y - cy) - r);
    return min(hypot(x - s[0], y - s[1]), hypot(x - e[0], y - e[1]));
  };
};

/** The union of lines, `width` wide with round caps and joins. */
const stroke = (width, ...lines) => (x, y) => min(...lines.map(l => l(x, y))) - width / 2;
const union = (...shapes) => (x, y) => min(...shapes.map(s => s(x, y)));

// -- paints: y -> [r, g, b] --

const solid = c => () => c;
const vertical = (top, bottom, y0, y1) => y => {
  const t = max(0, min(1, (y - y0) / (y1 - y0)));
  return top.map((v, i) => v + (bottom[i] - v) * t);
};

const INK = [0x2c, 0x2a, 0x36], LEGEND = [0x7a, 0x75, 0x89], CAP_SIDE = [0xa9, 0xa5, 0xb7];

/** The layers of one icon, bottom first: [shape, paint, opacity, box it lies in]. */
function layers(size) {
  const head = [[63.4, 42.8], [57.3, 54.4], [50.3, 42.2]];
  const shift = [[38, 28.5], [42.5, 33], [40.2, 33], [40.2, 37.5], [35.8, 37.5], [35.8, 33], [33.5, 33]];
  const square = [[46.8, 30.8], [51.2, 30.8], [51.2, 35.2], [46.8, 35.2]];
  const loops = [[45.6, 29.6], [52.4, 29.6], [45.6, 36.4], [52.4, 36.4]];
  return [
    // tile, then the cap: shadow, side, face
    [roundRect(0, 0, 128, 128, 28), vertical([0x2c, 0x2a, 0x36], [0x1b, 0x1a, 0x22], 0, 128)],
    [roundRect(20, 28, 88, 82, 20), solid([0, 0, 0]), 89 / 255],
    [roundRect(20, 26, 88, 80, 20), solid(CAP_SIDE)],
    [roundRect(25, 20, 78, 74, 16), vertical([0xfd, 0xfc, 0xf9], [0xe6, 0xe2, 0xec], 20, 94)],
    // the legend, ⇧ and ⌘, too small to read below 48px
    ...(size >= 48 ? [[stroke(1.2, outline(shift), outline(square), ...loops.map(([x, y]) => ring(x, y, 1.2))), solid(LEGEND), 1, [32, 26, 56, 40]]] : []),
    // the reload arrow: 300 degrees of arc, open at the top, and its head
    [stroke(7, arc(64, 62, 17, -60, 240)), solid(INK), 1, [42, 40, 86, 84]],
    [union(polygon(head), stroke(2, outline(head))), solid(INK), 1, [48, 40, 66, 57]],
  ];
}

/** Straight-alpha RGBA, `size` * SS pixels square. */
function draw(size) {
  const side = size * SS, unit = 128 / side;
  const out = new Float32Array(side * side * 4); // premultiplied while compositing
  for (const [shape, paint, opacity = 1, [x0, y0, x1, y1] = [0, 0, 128, 128]] of layers(size)) {
    for (let j = Math.floor(y0 / unit); j < Math.ceil(y1 / unit); j++) {
      const y = (j + 0.5) * unit, rgb = paint(y);
      for (let i = Math.floor(x0 / unit); i < Math.ceil(x1 / unit); i++) {
        const a = max(0, min(1, 0.5 - shape((i + 0.5) * unit, y) / unit)) * opacity;
        if (!a) continue;
        const p = (j * side + i) * 4;
        for (let c = 0; c < 3; c++) out[p + c] = rgb[c] * a + out[p + c] * (1 - a);
        out[p + 3] = 255 * a + out[p + 3] * (1 - a);
      }
    }
  }
  for (let p = 0; p < out.length; p += 4) {
    for (let c = 0; c < 3; c++) out[p + c] = out[p + 3] ? Math.round((out[p + c] * 255) / out[p + 3]) : 0;
    out[p + 3] = Math.round(out[p + 3]);
  }
  return out;
}

const sinc = x => (x === 0 ? 1 : Math.sin(PI * x) / (PI * x));
const lanczos3 = x => (abs(x) < 3 ? sinc(x) * sinc(x / 3) : 0);

/** Separable Lanczos3 reduction by SS, down the columns first, then along the rows. */
function reduce(src, size) {
  const side = size * SS;
  const taps = Array.from({ length: size }, (_, o) => {
    const centre = (o + 0.5) * SS;
    const from = max(0, Math.floor(centre - 3 * SS)), to = min(side, Math.ceil(centre + 3 * SS));
    const w = Array.from({ length: to - from }, (_, k) => lanczos3((from + k + 0.5 - centre) / SS));
    const sum = w.reduce((a, b) => a + b, 0);
    return { from, w: w.map(v => v / sum) };
  });
  const tall = new Float32Array(side * size * 4);
  for (let x = 0; x < side; x++)
    taps.forEach(({ from, w }, y) => {
      for (let c = 0; c < 4; c++) tall[(y * side + x) * 4 + c] = w.reduce((s, v, k) => s + v * src[((from + k) * side + x) * 4 + c], 0);
    });
  const out = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++)
    taps.forEach(({ from, w }, x) => {
      for (let c = 0; c < 4; c++) out[(y * size + x) * 4 + c] = max(0, min(255, Math.round(w.reduce((s, v, k) => s + v * tall[(y * side + from + k) * 4 + c], 0))));
    });
  return out;
}

// -- PNG: 8-bit RGBA, every row filtered "up" --

/** The image data before compression: what two PNGs of this script must agree on, whatever zlib packed them. */
function scanlines(rgba, size) {
  const row = size * 4, raw = Buffer.alloc((row + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (row + 1)] = 2;
    for (let i = 0; i < row; i++) raw[y * (row + 1) + 1 + i] = rgba[y * row + i] - (y ? rgba[(y - 1) * row + i] : 0);
  }
  return raw;
}

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

function png(raw, size) {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  head.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", head), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

/** The image data of a PNG this script wrote: one IDAT chunk after the 33 bytes of signature and header. */
const imageData = file => inflateSync(file.subarray(41, 41 + file.readUInt32BE(33)));

const check = process.argv.includes("--check");
const dir = new URL("../src/icons/", import.meta.url);
mkdirSync(dir, { recursive: true });
let stale = 0;
for (const size of SIZES) {
  const file = new URL(`icon${size}.png`, dir);
  const raw = scanlines(reduce(draw(size), size), size);
  if (!check) {
    writeFileSync(file, png(raw, size));
    console.log(`wrote src/icons/icon${size}.png`);
    continue;
  }
  let same = false;
  try { same = imageData(readFileSync(file)).equals(raw); } catch { /* missing or not one of ours */ }
  if (!same) { console.log(`src/icons/icon${size}.png is not what tools/icons.mjs draws`); stale++; }
}
process.exit(stale ? 1 : 0);
