// Reads a baseline JPEG: what an iPhone Shortcut sends for a shared screenshot or
// photo (8-bit, Huffman, sequential). Progressive, arithmetic, 12-bit and CMYK
// files return null and are sent to Claude as they came.

export interface JpegImage {
  width: number;
  height: number;
  /** EXIF orientation, 1–8 (1 = as stored). */
  orientation: number;
  /** Writes row y as 8-bit RGB into out (width × 3). */
  row(y: number, out: Uint8Array): void;
}

interface Component {
  id: number;
  h: number;
  v: number;
  tq: number;
  blocksPerLine: number;
  blocksPerColumn: number;
  plane: Uint8Array; // decoded samples, blocksPerLine*8 wide
  pred: number;
}

interface Huffman {
  lut: Uint16Array; // 9-bit lookup: (length << 8) | symbol, 0 = longer code
  maxcode: Int32Array; // by length 1..16, -1 when none
  valptr: Int32Array;
  mincode: Int32Array;
  symbols: Uint8Array;
}

const ZIGZAG = Int32Array.from([
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21,
  28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61,
  54, 47, 55, 62, 63,
]);

const LUT_BITS = 9;

function buildHuffman(counts: Uint8Array, symbols: Uint8Array): Huffman {
  const lut = new Uint16Array(1 << LUT_BITS);
  const maxcode = new Int32Array(18).fill(-1);
  const valptr = new Int32Array(17);
  const mincode = new Int32Array(17);
  let code = 0, k = 0;
  for (let len = 1; len <= 16; len++) {
    valptr[len] = k;
    mincode[len] = code;
    for (let i = 0; i < counts[len - 1]; i++, k++, code++) {
      if (len <= LUT_BITS) {
        const shift = LUT_BITS - len;
        for (let s = 0; s < 1 << shift; s++) lut[(code << shift) | s] = (len << 8) | symbols[k];
      }
    }
    maxcode[len] = counts[len - 1] ? code - 1 : -1;
    code <<= 1;
  }
  maxcode[17] = 0x7fffffff;
  return { lut, maxcode, valptr, mincode, symbols };
}

/** The EXIF orientation in an APP1 segment, or 1. */
function exifOrientation(d: Uint8Array): number {
  if (d.length < 14 || String.fromCharCode(...d.subarray(0, 4)) !== "Exif") return 1;
  const t = 6;
  const le = d[t] === 0x49;
  const u16 = (at: number) => (le ? d[at] | (d[at + 1] << 8) : (d[at] << 8) | d[at + 1]);
  const u32 = (at: number) => (le ? u16(at) + u16(at + 2) * 65536 : u16(at) * 65536 + u16(at + 2));
  const ifd = t + u32(t + 4);
  if (ifd + 2 > d.length) return 1;
  const n = u16(ifd);
  for (let i = 0; i < n; i++) {
    const e = ifd + 2 + i * 12;
    if (e + 12 > d.length) break;
    if (u16(e) === 0x0112) {
      const o = u16(e + 8);
      return o >= 1 && o <= 8 ? o : 1;
    }
  }
  return 1;
}

/** Decodes a baseline JPEG of at most maxPixels, or returns null. */
export function decodeJpeg(b: Uint8Array, maxPixels: number): JpegImage | null {
  if (b[0] !== 0xff || b[1] !== 0xd8) return null;
  const qt: Int32Array[] = [];
  const dc: Huffman[] = [];
  const ac: Huffman[] = [];
  let comps: Component[] = [];
  let width = 0, height = 0, hmax = 1, vmax = 1, mcusX = 0, mcusY = 0;
  let restart = 0, orientation = 1, adobe = -1, sawFrame = false, scans = 0;
  let pos = 2;

  while (pos < b.length) {
    if (b[pos] !== 0xff) { pos++; continue; }
    const marker = b[pos + 1];
    if (marker === 0xff) { pos++; continue; }
    pos += 2;
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue;
    if (marker === 0xd9) break; // EOI
    const len = (b[pos] << 8) | b[pos + 1];
    const d = b.subarray(pos + 2, pos + len);
    if (d.length !== len - 2) return null;

    if (marker === 0xe1) {
      if (orientation === 1) orientation = exifOrientation(d);
    } else if (marker === 0xee) {
      if (String.fromCharCode(...d.subarray(0, 5)) === "Adobe" && d.length >= 12) adobe = d[11];
    } else if (marker === 0xdb) {
      for (let i = 0; i < d.length;) {
        const p = d[i] >> 4, id = d[i] & 15;
        i++;
        const t = new Int32Array(64);
        for (let k = 0; k < 64; k++, i += p ? 2 : 1) t[k] = p ? (d[i] << 8) | d[i + 1] : d[i];
        qt[id] = t;
      }
    } else if (marker === 0xc4) {
      for (let i = 0; i < d.length;) {
        const cls = d[i] >> 4, id = d[i] & 15;
        const counts = d.subarray(i + 1, i + 17);
        const n = counts.reduce((a, c) => a + c, 0);
        const table = buildHuffman(counts, d.slice(i + 17, i + 17 + n));
        (cls ? ac : dc)[id] = table;
        i += 17 + n;
      }
    } else if (marker === 0xdd) {
      restart = (d[0] << 8) | d[1];
    } else if (marker === 0xc0 || marker === 0xc1) {
      if (d[0] !== 8) return null;
      height = (d[1] << 8) | d[2];
      width = (d[3] << 8) | d[4];
      const n = d[5];
      if (!width || !height || width * height > maxPixels || (n !== 1 && n !== 3)) return null;
      comps = [];
      for (let i = 0; i < n; i++) {
        const c = d.subarray(6 + i * 3, 9 + i * 3);
        const h = c[1] >> 4, v = c[1] & 15;
        if (h < 1 || h > 4 || v < 1 || v > 4) return null;
        comps.push({ id: c[0], h, v, tq: c[2], blocksPerLine: 0, blocksPerColumn: 0, plane: new Uint8Array(0), pred: 0 });
      }
      hmax = Math.max(...comps.map((c) => c.h));
      vmax = Math.max(...comps.map((c) => c.v));
      mcusX = Math.ceil(width / (8 * hmax));
      mcusY = Math.ceil(height / (8 * vmax));
      for (const c of comps) {
        c.blocksPerLine = mcusX * c.h;
        c.blocksPerColumn = mcusY * c.v;
        c.plane = new Uint8Array(c.blocksPerLine * 8 * c.blocksPerColumn * 8);
      }
      sawFrame = true;
    } else if (marker >= 0xc2 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return null; // progressive, lossless, arithmetic
    } else if (marker === 0xda) {
      if (!sawFrame) return null;
      const ns = d[0];
      const scan: { c: Component; dc: Huffman; ac: Huffman }[] = [];
      for (let i = 0; i < ns; i++) {
        const c = comps.find((x) => x.id === d[1 + i * 2]);
        const t = d[2 + i * 2];
        if (!c || !dc[t >> 4] || !ac[t & 15] || !qt[c.tq]) return null;
        scan.push({ c, dc: dc[t >> 4], ac: ac[t & 15] });
      }
      const end = decodeScan(b, pos + len, scan, qt, restart, mcusX, mcusY, width, height, hmax, vmax);
      if (end < 0) return null;
      scans++;
      pos = end;
      continue;
    }
    pos += len;
  }
  if (!sawFrame || !scans) return null;

  // A three-part JPEG is YCbCr, unless an Adobe marker says it is plain RGB.
  const rgbStored = comps.length === 3 && adobe === 0;
  const parts = comps.map((c) => ({
    plane: c.plane,
    stride: c.blocksPerLine * 8,
    xs: Int32Array.from({ length: width }, (_, x) => Math.floor((x * c.h) / hmax)),
    yf: c.v / vmax,
  }));
  return {
    width, height, orientation,
    row(y, out) {
      if (parts.length === 1) {
        const p = parts[0], base = Math.floor(y * p.yf) * p.stride;
        for (let x = 0, o = 0; x < width; x++, o += 3) out[o] = out[o + 1] = out[o + 2] = p.plane[base + p.xs[x]];
        return;
      }
      const [a, b1, c] = parts;
      const ra = Math.floor(y * a.yf) * a.stride, rb = Math.floor(y * b1.yf) * b1.stride, rc = Math.floor(y * c.yf) * c.stride;
      for (let x = 0, o = 0; x < width; x++, o += 3) {
        const Y = a.plane[ra + a.xs[x]], Cb = b1.plane[rb + b1.xs[x]], Cr = c.plane[rc + c.xs[x]];
        if (rgbStored) { out[o] = Y; out[o + 1] = Cb; out[o + 2] = Cr; continue; }
        out[o] = clamp(Y + 1.402 * (Cr - 128));
        out[o + 1] = clamp(Y - 0.344136 * (Cb - 128) - 0.714136 * (Cr - 128));
        out[o + 2] = clamp(Y + 1.772 * (Cb - 128));
      }
    },
  };
}

const clamp = (v: number) => (v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v));

/** Decodes one sequential scan into the components' planes; returns where the data ends, or -1. */
function decodeScan(
  b: Uint8Array, start: number, scan: { c: Component; dc: Huffman; ac: Huffman }[], qt: Int32Array[],
  restart: number, mcusX: number, mcusY: number, width: number, height: number, hmax: number, vmax: number,
): number {
  let pos = start, buf = 0, bits = 0, marker = false;
  const fill = () => {
    while (bits <= 24) {
      let byte = 0;
      if (!marker && pos < b.length) {
        byte = b[pos];
        if (byte === 0xff) {
          const next = b[pos + 1];
          if (next === 0) pos += 2;
          else { marker = true; byte = 0; }
        } else pos++;
      }
      buf = (buf << 8) | byte;
      bits += 8;
    }
  };
  const getBits = (n: number) => {
    if (bits < n) fill();
    bits -= n;
    return (buf >>> bits) & ((1 << n) - 1);
  };
  const decode = (t: Huffman) => {
    if (bits < 16) fill();
    const e = t.lut[(buf >>> (bits - LUT_BITS)) & ((1 << LUT_BITS) - 1)];
    if (e) { bits -= e >> 8; return e & 255; }
    let len = LUT_BITS + 1;
    let code = (buf >>> (bits - len)) & ((1 << len) - 1);
    while (len <= 16 && code > t.maxcode[len]) { len++; code = (buf >>> (bits - len)) & ((1 << len) - 1); }
    if (len > 16) throw new Error("bad huffman code");
    bits -= len;
    return t.symbols[t.valptr[len] + code - t.mincode[len]];
  };
  const extend = (v: number, s: number) => (v < 1 << (s - 1) ? v - (1 << s) + 1 : v);

  const coef = new Int32Array(64);
  const block = (sc: { c: Component; dc: Huffman; ac: Huffman }, row: number, col: number) => {
    const { c } = sc, q = qt[c.tq];
    coef.fill(0);
    const t = decode(sc.dc);
    c.pred += t ? extend(getBits(t), t) : 0;
    coef[0] = c.pred * q[0];
    let acs = false;
    for (let k = 1; k < 64;) {
      const rs = decode(sc.ac), s = rs & 15, r = rs >> 4;
      if (!s) {
        if (r !== 15) break;
        k += 16;
        continue;
      }
      k += r;
      if (k > 63) break;
      coef[ZIGZAG[k]] = extend(getBits(s), s) * q[k];
      acs = true;
      k++;
    }
    const stride = c.blocksPerLine * 8;
    const at = row * 8 * stride + col * 8;
    if (!acs) {
      const v = clamp(coef[0] / 8 + 128);
      for (let y = 0; y < 8; y++) c.plane.fill(v, at + y * stride, at + y * stride + 8);
    } else idct(coef, c.plane, at, stride);
  };

  const single = scan.length === 1;
  // A scan of one part walks that part's own blocks, not whole MCUs.
  const c0 = scan[0].c;
  const cols = single ? Math.ceil(Math.ceil((width * c0.h) / hmax) / 8) : mcusX;
  const rows = single ? Math.ceil(Math.ceil((height * c0.v) / vmax) / 8) : mcusY;
  const total = cols * rows;
  for (const s of scan) s.c.pred = 0;
  try {
    for (let n = 0; n < total; n++) {
      if (restart && n && n % restart === 0) {
        // the restart marker: drop the bits left, find RSTn, start afresh
        bits = 0; buf = 0; marker = false;
        while (pos + 1 < b.length && !(b[pos] === 0xff && b[pos + 1] >= 0xd0 && b[pos + 1] <= 0xd7)) pos++;
        pos += 2;
        for (const s of scan) s.c.pred = 0;
      }
      const my = (n / cols) | 0, mx = n % cols;
      if (single) block(scan[0], my, mx);
      else for (const s of scan) {
        for (let v = 0; v < s.c.v; v++) for (let h = 0; h < s.c.h; h++) block(s, my * s.c.v + v, mx * s.c.h + h);
      }
    }
  } catch {
    return -1;
  }
  // the next marker after the data
  while (pos + 1 < b.length && !(b[pos] === 0xff && b[pos + 1] !== 0 && !(b[pos + 1] >= 0xd0 && b[pos + 1] <= 0xd7))) pos++;
  return pos;
}

// Integer IDCT (the islow method from the IJG library, as in stb_image).
const f2f = (x: number) => Math.round(x * 4096);
const C0541 = f2f(0.5411961), C1847 = f2f(-1.847759065), C0765 = f2f(0.765366865);
const C1175 = f2f(1.175875602), C0298 = f2f(0.298631336), C2053 = f2f(2.053119869), C3072 = f2f(3.072711026);
const C1501 = f2f(1.50132111), C0899 = f2f(-0.899976223), C2562 = f2f(-2.562915447), C1961 = f2f(-1.96157056);
const C0390 = f2f(-0.390180644);
const tmp = new Int32Array(64);

function idct(d: Int32Array, out: Uint8Array, at: number, stride: number) {
  for (let i = 0; i < 8; i++) {
    if (!d[i + 8] && !d[i + 16] && !d[i + 24] && !d[i + 32] && !d[i + 40] && !d[i + 48] && !d[i + 56]) {
      const v = d[i] * 4;
      for (let k = 0; k < 64; k += 8) tmp[i + k] = v;
      continue;
    }
    let p2 = d[i + 16], p3 = d[i + 48];
    let p1 = (p2 + p3) * C0541;
    let t2 = p1 + p3 * C1847, t3 = p1 + p2 * C0765;
    p2 = d[i]; p3 = d[i + 32];
    let t0 = (p2 + p3) * 4096, t1 = (p2 - p3) * 4096;
    const x0 = t0 + t3 + 512, x3 = t0 - t3 + 512, x1 = t1 + t2 + 512, x2 = t1 - t2 + 512;
    t0 = d[i + 56]; t1 = d[i + 40]; t2 = d[i + 24]; t3 = d[i + 8];
    p3 = t0 + t2; let p4 = t1 + t3; p1 = t0 + t3; p2 = t1 + t2;
    const p5 = (p3 + p4) * C1175;
    t0 *= C0298; t1 *= C2053; t2 *= C3072; t3 *= C1501;
    p1 = p5 + p1 * C0899; p2 = p5 + p2 * C2562; p3 *= C1961; p4 *= C0390;
    t3 += p1 + p4; t2 += p2 + p3; t1 += p2 + p4; t0 += p1 + p3;
    tmp[i] = (x0 + t3) >> 10; tmp[i + 56] = (x0 - t3) >> 10;
    tmp[i + 8] = (x1 + t2) >> 10; tmp[i + 48] = (x1 - t2) >> 10;
    tmp[i + 16] = (x2 + t1) >> 10; tmp[i + 40] = (x2 - t1) >> 10;
    tmp[i + 24] = (x3 + t0) >> 10; tmp[i + 32] = (x3 - t0) >> 10;
  }
  for (let r = 0; r < 8; r++) {
    const v = r * 8, o = at + r * stride;
    let p2 = tmp[v + 2], p3 = tmp[v + 6];
    let p1 = (p2 + p3) * C0541;
    let t2 = p1 + p3 * C1847, t3 = p1 + p2 * C0765;
    p2 = tmp[v]; p3 = tmp[v + 4];
    let t0 = (p2 + p3) * 4096, t1 = (p2 - p3) * 4096;
    const bias = 65536 + (128 << 17);
    const x0 = t0 + t3 + bias, x3 = t0 - t3 + bias, x1 = t1 + t2 + bias, x2 = t1 - t2 + bias;
    t0 = tmp[v + 7]; t1 = tmp[v + 5]; t2 = tmp[v + 3]; t3 = tmp[v + 1];
    p3 = t0 + t2; let p4 = t1 + t3; p1 = t0 + t3; p2 = t1 + t2;
    const p5 = (p3 + p4) * C1175;
    t0 *= C0298; t1 *= C2053; t2 *= C3072; t3 *= C1501;
    p1 = p5 + p1 * C0899; p2 = p5 + p2 * C2562; p3 *= C1961; p4 *= C0390;
    t3 += p1 + p4; t2 += p2 + p3; t1 += p2 + p4; t0 += p1 + p3;
    out[o] = byte((x0 + t3) >> 17); out[o + 7] = byte((x0 - t3) >> 17);
    out[o + 1] = byte((x1 + t2) >> 17); out[o + 6] = byte((x1 - t2) >> 17);
    out[o + 2] = byte((x2 + t1) >> 17); out[o + 5] = byte((x2 - t1) >> 17);
    out[o + 3] = byte((x3 + t0) >> 17); out[o + 4] = byte((x3 - t0) >> 17);
  }
}

const byte = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : v);
