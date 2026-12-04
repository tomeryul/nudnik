// A shared picture is shrunk before it goes to Claude. Claude bills a picture by
// its pixels (about width × height / 750 tokens), so an iPhone screenshot
// (1179×2556) costs ~4,000 tokens, while at about half the width it reads the
// same for ~1,300.
//
// Supabase Edge has no native image library, so this is plain code: JPEG (what
// the Shortcut sends) is read by jpeg.ts, PNG here with the runtime's own zlib
// (DecompressionStream), and the smaller picture is written as PNG. Anything it
// can't read, or that fails, is sent as it came.
import { decodeJpeg } from "./jpeg.ts";

/** The most pixels a picture keeps: ~1,350 tokens. */
export const MAX_PIXELS = 1_000_000;
/** Bigger pictures are sent as they are: reading them would take too long. */
const MAX_SOURCE_PIXELS = 6_000_000;

export interface Shrunk {
  bytes: Uint8Array;
  media_type: "image/png";
  width: number;
  height: number;
  from: { width: number; height: number };
}

/** A picture read row by row, top to bottom, as 8-bit RGB. */
interface Rows {
  width: number;
  height: number;
  orientation: number;
  row(y: number, out: Uint8Array): void;
}

/** The picture at no more than maxPixels, or null when it is small enough already or can't be read. */
export async function shrinkImage(bytes: Uint8Array, mediaType: string, maxPixels = MAX_PIXELS): Promise<Shrunk | null> {
  try {
    const size = mediaType === "image/jpeg" ? jpegSize(bytes) : mediaType === "image/png" ? readPngChunks(bytes) : null;
    if (!size || size.width * size.height <= maxPixels || size.width * size.height > MAX_SOURCE_PIXELS) return null;
    const src = await openPicture(bytes, mediaType);
    if (!src) return null;
    const { width: w, height: h } = src;
    const scale = Math.sqrt(maxPixels / (w * h));
    const w2 = Math.max(1, Math.floor(w * scale));
    const h2 = Math.max(1, Math.floor(h * scale));
    const turned = orient(resize(src, w2, h2), w2, h2, src.orientation);
    return {
      bytes: await encodePng(turned.rgb, turned.width, turned.height),
      media_type: "image/png",
      width: turned.width,
      height: turned.height,
      from: { width: w, height: h },
    };
  } catch (e) {
    console.log("shrink failed", String(e));
    return null;
  }
}

/** A JPEG or PNG ready to be read row by row, or null. */
async function openPicture(bytes: Uint8Array, mediaType: string): Promise<Rows | null> {
  if (mediaType === "image/jpeg") return decodeJpeg(bytes, MAX_SOURCE_PIXELS);
  const png = mediaType === "image/png" ? readPngChunks(bytes) : null;
  return png && png.width * png.height <= MAX_SOURCE_PIXELS ? await pngRows(png) : null;
}

/** The whole picture as upright RGB (for tests and checks). */
export async function readPicture(bytes: Uint8Array, mediaType: string): Promise<{ rgb: Uint8Array; width: number; height: number } | null> {
  const src = await openPicture(bytes, mediaType);
  if (!src) return null;
  const rgb = new Uint8Array(src.width * src.height * 3);
  const row = new Uint8Array(src.width * 3);
  for (let y = 0; y < src.height; y++) {
    src.row(y, row);
    rgb.set(row, y * src.width * 3);
  }
  return orient(rgb, src.width, src.height, src.orientation);
}

/** A JPEG's size from its frame header, without decoding it. */
export function jpegSize(b: Uint8Array): { width: number; height: number } | null {
  if (b[0] !== 0xff || b[1] !== 0xd8) return null;
  let pos = 2;
  while (pos + 9 < b.length) {
    if (b[pos] !== 0xff) return null;
    const m = b[pos + 1];
    if (m === 0xff) { pos++; continue; }
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      return { height: (b[pos + 5] << 8) | b[pos + 6], width: (b[pos + 7] << 8) | b[pos + 8] };
    }
    if (m === 0xd9 || m === 0xda) return null;
    pos += 2 + ((b[pos + 2] << 8) | b[pos + 3]);
  }
  return null;
}

// ---------------------------------------------------------------- reading a PNG

interface PngChunks {
  width: number;
  height: number;
  depth: number;
  color: number; // 0 gray, 2 RGB, 3 palette, 4 gray+alpha, 6 RGBA
  idat: Uint8Array[];
  palette: Uint8Array | null;
  alpha: Uint8Array | null; // tRNS for a palette
}

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function u32(b: Uint8Array, at: number): number {
  return ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;
}

/** The header and image data of a PNG this code can read (not interlaced, not Apple's CgBI). */
function readPngChunks(b: Uint8Array): PngChunks | null {
  if (b.length < 33 || SIGNATURE.some((v, i) => b[i] !== v)) return null;
  const out: PngChunks = { width: 0, height: 0, depth: 0, color: 0, idat: [], palette: null, alpha: null };
  let at = 8;
  while (at + 8 <= b.length) {
    const len = u32(b, at);
    const type = String.fromCharCode(b[at + 4], b[at + 5], b[at + 6], b[at + 7]);
    const data = b.subarray(at + 8, at + 8 + len);
    if (data.length < len) return null;
    if (type === "CgBI") return null;
    if (type === "IHDR") {
      out.width = u32(data, 0);
      out.height = u32(data, 4);
      out.depth = data[8];
      out.color = data[9];
      if (data[10] !== 0 || data[11] !== 0 || data[12] !== 0) return null; // compression, filter, interlace
    } else if (type === "PLTE") out.palette = data;
    else if (type === "tRNS") out.alpha = data;
    else if (type === "IDAT") out.idat.push(data);
    else if (type === "IEND") break;
    at += 12 + len;
  }
  const channels = CHANNELS[out.color];
  if (!out.width || !out.height || !channels || !out.idat.length) return null;
  const okDepth = out.color === 0 ? [1, 2, 4, 8, 16] : out.color === 3 ? [1, 2, 4, 8] : [8, 16];
  if (!okDepth.includes(out.depth)) return null;
  if (out.color === 3 && !out.palette) return null;
  return out;
}

/** Inflates into a buffer of the expected size; more data than that is refused. */
async function inflate(parts: Uint8Array[], size: number): Promise<Uint8Array | null> {
  const out = new Uint8Array(size);
  let filled = 0;
  const reader = new Blob(parts as BlobPart[]).stream().pipeThrough(new DecompressionStream("deflate")).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (filled + value.length > size) {
      await reader.cancel();
      return null;
    }
    out.set(value, filled);
    filled += value.length;
  }
  return filled === size ? out : null;
}

/** The PNG's rows as RGB, transparency laid over white. */
async function pngRows(png: PngChunks): Promise<Rows | null> {
  const { width: w, height: h, depth, color } = png;
  const channels = CHANNELS[color];
  const stride = Math.ceil((w * channels * depth) / 8);
  const bpp = Math.max(1, (channels * depth) >> 3); // bytes back to the "left" pixel
  const raw = await inflate(png.idat, h * (stride + 1));
  if (!raw) return null;
  const palette = png.palette, palAlpha = png.alpha;
  const step = depth === 16 ? 2 : 1;
  let undone = 0; // rows unfiltered so far (each needs the one above)

  return {
    width: w, height: h, orientation: 1,
    row(y, rgb) {
      for (; undone <= y; undone++) {
        const start = undone * (stride + 1);
        const up = undone ? raw.subarray(start - stride, start) : null;
        if (!unfilter(raw[start], raw.subarray(start + 1, start + 1 + stride), up, bpp)) throw new Error("bad png filter");
      }
      const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
      if (color === 2 || color === 6) {
        const px = channels * step;
        for (let x = 0, i = 0, o = 0; x < w; x++, i += px, o += 3) {
          const r = row[i], g = row[i + step], b = row[i + 2 * step];
          if (color === 6) {
            const a = row[i + 3 * step];
            rgb[o] = over(r, a); rgb[o + 1] = over(g, a); rgb[o + 2] = over(b, a);
          } else {
            rgb[o] = r; rgb[o + 1] = g; rgb[o + 2] = b;
          }
        }
      } else if (color === 4 || (color === 0 && depth >= 8)) {
        const px = channels * step;
        for (let x = 0, i = 0, o = 0; x < w; x++, i += px, o += 3) {
          const v = color === 4 ? over(row[i], row[i + step]) : row[i];
          rgb[o] = v; rgb[o + 1] = v; rgb[o + 2] = v;
        }
      } else {
        // gray below 8 bits, or a palette: several pixels in a byte
        const mask = (1 << depth) - 1;
        for (let x = 0, o = 0; x < w; x++, o += 3) {
          const bit = x * depth;
          const v = (row[bit >> 3] >> (8 - depth - (bit & 7))) & mask;
          if (color === 0) {
            const g = Math.round((v * 255) / mask);
            rgb[o] = g; rgb[o + 1] = g; rgb[o + 2] = g;
          } else {
            const a = palAlpha && v < palAlpha.length ? palAlpha[v] : 255;
            rgb[o] = over(palette![v * 3] ?? 0, a);
            rgb[o + 1] = over(palette![v * 3 + 1] ?? 0, a);
            rgb[o + 2] = over(palette![v * 3 + 2] ?? 0, a);
          }
        }
      }
    },
  };
}

const over = (c: number, a: number) => (a === 255 ? c : Math.round((c * a + 255 * (255 - a)) / 255));

/** Undoes a row's PNG filter in place; `up` is the row above, already undone. */
function unfilter(type: number, row: Uint8Array, up: Uint8Array | null, bpp: number): boolean {
  const n = row.length;
  switch (type) {
    case 0:
      return true;
    case 1:
      for (let i = bpp; i < n; i++) row[i] = (row[i] + row[i - bpp]) & 255;
      return true;
    case 2:
      if (up) for (let i = 0; i < n; i++) row[i] = (row[i] + up[i]) & 255;
      return true;
    case 3:
      for (let i = 0; i < n; i++) {
        const left = i >= bpp ? row[i - bpp] : 0;
        row[i] = (row[i] + ((left + (up ? up[i] : 0)) >> 1)) & 255;
      }
      return true;
    case 4:
      for (let i = 0; i < n; i++) {
        const a = i >= bpp ? row[i - bpp] : 0;
        const b = up ? up[i] : 0;
        const c = i >= bpp && up ? up[i - bpp] : 0;
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        row[i] = (row[i] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      }
      return true;
    default:
      return false;
  }
}

// ---------------------------------------------------------------- shrinking

/** Which source pixels each target pixel covers, and how much of each (a box filter, which keeps thin text strokes). */
function coverage(from: number, to: number) {
  const ratio = from / to;
  const first = new Int32Array(to);
  const count = new Int32Array(to);
  const offset = new Int32Array(to);
  const weights: number[] = [];
  for (let o = 0; o < to; o++) {
    const start = o * ratio, end = Math.min(from, (o + 1) * ratio);
    const lo = Math.floor(start), hi = Math.min(from, Math.ceil(end));
    first[o] = lo;
    count[o] = hi - lo;
    offset[o] = weights.length;
    for (let i = lo; i < hi; i++) weights.push((Math.min(end, i + 1) - Math.max(start, i)) / ratio);
  }
  return { first, count, offset, weights: Float32Array.from(weights) };
}

/** Area-average downscale, reading the source one row at a time. */
function resize(src: Rows, w2: number, h2: number): Uint8Array {
  const { width: w } = src;
  const cx = coverage(w, w2);
  const cy = coverage(src.height, h2);
  const line = w2 * 3;
  const rgbRow = new Uint8Array(w * 3);
  const across = new Float32Array(line); // the last source row, already shrunk across
  let acrossRow = -1;
  const acc = new Float32Array(line);
  const out = new Uint8Array(line * h2);

  const shrunkRow = (y: number) => {
    if (y === acrossRow) return across;
    src.row(y, rgbRow);
    for (let x = 0, t = 0; x < w2; x++, t += 3) {
      let r = 0, g = 0, b = 0;
      for (let i = cx.first[x], k = cx.offset[x], end = i + cx.count[x]; i < end; i++, k++) {
        const wt = cx.weights[k], s = i * 3;
        r += rgbRow[s] * wt; g += rgbRow[s + 1] * wt; b += rgbRow[s + 2] * wt;
      }
      across[t] = r; across[t + 1] = g; across[t + 2] = b;
    }
    acrossRow = y;
    return across;
  };

  for (let oy = 0; oy < h2; oy++) {
    acc.fill(0);
    for (let j = cy.first[oy], k = cy.offset[oy], end = j + cy.count[oy]; j < end; j++, k++) {
      const wt = cy.weights[k], row = shrunkRow(j);
      for (let i = 0; i < line; i++) acc[i] += row[i] * wt;
    }
    const o = oy * line;
    for (let i = 0; i < line; i++) out[o + i] = acc[i] >= 255 ? 255 : Math.round(acc[i]);
  }
  return out;
}

/** Turns the picture upright by its EXIF orientation (1 = already upright). */
export function orient(rgb: Uint8Array, w: number, h: number, orientation: number): { rgb: Uint8Array; width: number; height: number } {
  if (orientation <= 1 || orientation > 8) return { rgb, width: w, height: h };
  const swap = orientation >= 5;
  const W = swap ? h : w, H = swap ? w : h;
  const out = new Uint8Array(rgb.length);
  for (let Y = 0; Y < H; Y++) {
    for (let X = 0; X < W; X++) {
      let x: number, y: number;
      switch (orientation) {
        case 2: x = w - 1 - X; y = Y; break;
        case 3: x = w - 1 - X; y = h - 1 - Y; break;
        case 4: x = X; y = h - 1 - Y; break;
        case 5: x = Y; y = X; break;
        case 6: x = Y; y = h - 1 - X; break;
        case 7: x = w - 1 - Y; y = h - 1 - X; break;
        default: x = w - 1 - Y; y = X; // 8
      }
      const s = (y * w + x) * 3, o = (Y * W + X) * 3;
      out[o] = rgb[s]; out[o + 1] = rgb[s + 1]; out[o + 2] = rgb[s + 2];
    }
  }
  return { rgb: out, width: W, height: H };
}

// ---------------------------------------------------------------- writing a PNG

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(parts: Uint8Array[]): number {
  let c = 0xffffffff;
  for (const p of parts) for (let i = 0; i < p.length; i++) c = CRC_TABLE[(c ^ p[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  const name = new TextEncoder().encode(type);
  out.set(name, 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32([name, data]));
  return out;
}

async function deflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** An 8-bit RGB PNG; each row stored as the difference from the pixel on its left. */
export async function encodePng(rgb: Uint8Array, w: number, h: number): Promise<Uint8Array> {
  const line = w * 3;
  const raw = new Uint8Array(h * (line + 1));
  for (let y = 0; y < h; y++) {
    const o = y * (line + 1), s = y * line;
    raw[o] = 1; // Sub
    for (let i = 0; i < line; i++) raw[o + 1 + i] = (rgb[s + i] - (i >= 3 ? rgb[s + i - 3] : 0)) & 255;
  }
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, w);
  v.setUint32(4, h);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const parts = [Uint8Array.from(SIGNATURE), chunk("IHDR", ihdr), chunk("IDAT", await deflate(raw)), chunk("IEND", new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
