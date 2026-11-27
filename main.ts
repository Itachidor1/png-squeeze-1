// png-squeeze entry: squeeze 1280x720 RGBA screenshots losslessly into the smallest PNG.
//
// Pipeline per image: decode the stored input PNG, analyse it (opaque? grey? how many
// distinct colours?), try several lossless forms (palette / grey / grey+alpha / RGB / RGBA,
// plus a tRNS key when one transparent value covers all non-opaque pixels), try several
// per-row filter choices for each form (fixed filters, minimum-sum, fewest-pairs, and a
// brute-force row choice weighed by trial deflate), screen every candidate with zlib
// level 6, and write the winner with the best of zlib level 9 and a custom
// deflate: lazy-matching LZ77 for a cost model, then an optimal-parsing DP
// (shortest path over the stream, weighed by exact Huffman bit costs) with
// dynamic/fixed Huffman blocks. Everything is deterministic: no clock,
// no randomness, all orderings have explicit tie-breakers.
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const IN = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------------------
// CRC-32 (PNG's) and chunk writing.
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = SIG.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIG, 0);
  let at = SIG.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, width);
  new DataView(d.buffer).setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------------------
// PNG decoding (general: colour types 0/2/3/4/6, filters 0-4) to RGBA.
// ---------------------------------------------------------------------------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function decodePng(bytes) {
  if (bytes.length < 8 || SIG.some((b, i) => bytes[i] !== b)) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(type + ' CRC');
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9] };
      if (header.depth !== 8) throw new Error('bit depth ' + header.depth);
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else throw new Error('unsupported chunk ' + type);
  }
  if (!ended || !header || idat.length === 0) throw new Error('truncated PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  if (raw.length !== height * (stride + 1)) throw new Error('bad inflate length');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else throw new Error('filter ' + ft);
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Image analysis: opaque? grey? distinct colours (up to 256)?
// ---------------------------------------------------------------------------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}

// One fully transparent value (grey or RGB) every non-opaque pixel shares, which no
// opaque pixel uses: the image can drop its alpha channel and key that value by tRNS.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// Palette entries: transparent ones first (by alpha), then by count or by luminance.
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

// The lossless forms an image can take, each with the filter choices to try.
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push({ ...paletteForm(rgba, colours, 'count'), filters: [0] });
    forms.push({ ...paletteForm(rgba, colours, 'luminance'), filters: [0, 'minsum'] });
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}

// ---------------------------------------------------------------------------
// Row filtering.
// ---------------------------------------------------------------------------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Filter every row by `choice`: a fixed type, 'minsum' (least signed-sum), 'pairs'
// (fewest distinct neighbouring byte pairs), or 'brute' (each filter trial-compressed
// at level 4 after the 32 KiB written before it, smallest kept).
const BRUTE_CONTEXT = 32768;
function filtered(samples, width, height, bpp, choice, raw) {
  const stride = width * bpp;
  if (raw === undefined) raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') {
        let n = 0;
        const row = trial[t].subarray(1);
        const mark = ++stamp;
        for (let i = 1; i < row.length; i++) {
          const pair = (row[i - 1] << 8) | row[i];
          if (seen[pair] !== mark) {
            seen[pair] = mark;
            n++;
          }
        }
        cost = n;
      } else {
        cost = deflateSync(
          trial[t],
          before.length === 0
            ? { level: 4, memLevel: 9 }
            : { level: 4, memLevel: 9, dictionary: before },
        ).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// Screen every form x filter choice at zlib level 6; keep the smallest.
function screen(rgba, width, height) {
  let best = null;
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : undefined);
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, bytes };
      } else spare = data;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Custom deflate: lazy-matching LZ77 + dynamic/fixed Huffman, in the manner of
// zopfli. Tried per image against zlib level 9; kept only when smaller AND
// verified by round-trip inflate. Deterministic: fixed hash, fixed chain
// limits, fixed block size, every tie-break explicit.
// ---------------------------------------------------------------------------

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

// Lookup tables: match length / distance -> (code, extra value, extra bits).
const LEN_CODE = new Int32Array(259);
const LEN_VAL = new Int32Array(259);
const LEN_BITS = new Int32Array(259);
for (let len = 3; len <= 258; len++) {
  if (len === 258) {
    LEN_CODE[len] = 285;
    LEN_VAL[len] = 0;
    LEN_BITS[len] = 0;
  } else {
    let i = 0;
    while (i < 28 && LEN_BASE[i + 1] <= len) i++;
    LEN_CODE[len] = 257 + i;
    LEN_VAL[len] = len - LEN_BASE[i];
    LEN_BITS[len] = LEN_EXTRA[i];
  }
}
const DIST_CODE = new Int32Array(32769);
const DIST_VAL = new Int32Array(32769);
const DIST_BITS = new Int32Array(32769);
for (let d = 1; d <= 32768; d++) {
  let i = 0;
  while (i < 29 && DIST_BASE[i + 1] <= d) i++;
  DIST_CODE[d] = i;
  DIST_VAL[d] = d - DIST_BASE[i];
  DIST_BITS[d] = DIST_EXTRA[i];
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// Length-limited Huffman code lengths from symbol frequencies (maxBits 15 for
// literal/length and distance, 7 for the code-length alphabet). Heap-built
// optimal tree; when a depth exceeds maxBits the length counts are clamped and
// the Kraft sum repaired to exactly 2^maxBits, then lengths are reassigned to
// symbols by decreasing frequency. Returns null when no valid limited code
// can be built (caller falls back to fixed Huffman).
function buildLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  let used = 0;
  let only = -1;
  for (let s = 0; s < n; s++) {
    if (freq[s] > 0) {
      used++;
      only = s;
    }
  }
  if (used === 0) return lengths;
  if (used === 1) {
    lengths[only] = 1;
    for (let s = 0; s < n; s++) {
      if (freq[s] === 0) {
        lengths[s] = 1;
        break;
      }
    }
    return lengths;
  }
  // Heap-based Huffman tree over the used symbols.
  const nodeFreq = [];
  const nodeLeft = [];
  const nodeRight = [];
  const nodeSym = [];
  for (let s = 0; s < n; s++) {
    if (freq[s] > 0) {
      nodeFreq.push(freq[s]);
      nodeLeft.push(-1);
      nodeRight.push(-1);
      nodeSym.push(s);
    }
  }
  const m = nodeFreq.length;
  const heap = [];
  const less = (a, b) => nodeFreq[a] < nodeFreq[b] || (nodeFreq[a] === nodeFreq[b] && a < b);
  const heapPush = (id) => {
    heap.push(id);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!less(heap[i], heap[p])) break;
      const t = heap[i];
      heap[i] = heap[p];
      heap[p] = t;
      i = p;
    }
  };
  const heapPop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let s = i;
        if (l < heap.length && less(heap[l], heap[s])) s = l;
        if (r < heap.length && less(heap[r], heap[s])) s = r;
        if (s === i) break;
        const t = heap[i];
        heap[i] = heap[s];
        heap[s] = t;
        i = s;
      }
    }
    return top;
  };
  for (let i = 0; i < m; i++) heapPush(i);
  while (heap.length > 1) {
    const a = heapPop();
    const b = heapPop();
    const id = nodeFreq.length;
    nodeFreq.push(nodeFreq[a] + nodeFreq[b]);
    nodeLeft.push(a);
    nodeRight.push(b);
    nodeSym.push(-1);
    heapPush(id);
  }
  const root = heapPop();
  const depth = new Int32Array(nodeFreq.length);
  const stack = [root];
  depth[root] = 0;
  let maxDepth = 0;
  while (stack.length > 0) {
    const id = stack.pop();
    const d = depth[id];
    const l = nodeLeft[id];
    const r = nodeRight[id];
    if (l === -1) {
      if (d > maxDepth) maxDepth = d;
    } else {
      depth[l] = d + 1;
      depth[r] = d + 1;
      stack.push(l);
      stack.push(r);
    }
  }
  if (maxDepth <= maxBits) {
    for (let i = 0; i < m; i++) lengths[nodeSym[i]] = depth[i];
    return lengths;
  }
  // Clamp the length counts, repair the Kraft sum to exactly 2^maxBits.
  const bl = new Int32Array(maxBits + 2);
  for (let i = 0; i < m; i++) {
    const d = depth[i] > maxBits ? maxBits : depth[i];
    bl[d]++;
  }
  const FULL = 1 << maxBits;
  let kraft = 0;
  for (let l = 1; l <= maxBits; l++) kraft += bl[l] * (1 << (maxBits - l));
  let guard = 0;
  while (kraft !== FULL && guard++ < 100000) {
    if (kraft > FULL) {
      // Lengthen one code: the longest below maxBits.
      let l = maxBits - 1;
      while (l > 0 && bl[l] === 0) l--;
      if (l === 0) return null;
      bl[l]--;
      bl[l + 1]++;
      kraft -= 1 << (maxBits - l - 1);
    } else {
      // Shorten one code: the longest at or below maxBits, above length 1.
      let l = maxBits;
      while (l > 1 && bl[l] === 0) l--;
      if (l <= 1) return null;
      bl[l]--;
      bl[l - 1]++;
      kraft += 1 << (maxBits - l);
    }
  }
  if (kraft !== FULL) return null;
  // Reassign lengths to symbols by decreasing frequency (shortest to most frequent).
  const order = [];
  for (let i = 0; i < m; i++) order.push(i);
  order.sort((x, y) => freq[nodeSym[y]] - freq[nodeSym[x]] || nodeSym[x] - nodeSym[y]);
  let k = 0;
  for (let l = 1; l <= maxBits; l++) {
    for (let j = 0; j < bl[l]; j++) lengths[nodeSym[order[k++]]] = l;
  }
  return lengths;
}

// Canonical Huffman codes from code lengths.
function canonicalCodes(lengths) {
  const n = lengths.length;
  let maxLen = 0;
  for (let s = 0; s < n; s++) if (lengths[s] > maxLen) maxLen = lengths[s];
  const bl = new Int32Array(maxLen + 1);
  for (let s = 0; s < n; s++) if (lengths[s] > 0) bl[lengths[s]]++;
  const next = new Int32Array(maxLen + 1);
  let code = 0;
  for (let l = 1; l <= maxLen; l++) {
    code = (code + bl[l - 1]) << 1;
    next[l] = code;
  }
  const codes = new Int32Array(n);
  for (let s = 0; s < n; s++) {
    const l = lengths[s];
    if (l > 0) codes[s] = next[l]++;
  }
  return codes;
}

const FIXED_LIT_LEN = new Uint8Array(288);
for (let s = 0; s < 144; s++) FIXED_LIT_LEN[s] = 8;
for (let s = 144; s < 256; s++) FIXED_LIT_LEN[s] = 9;
for (let s = 256; s < 280; s++) FIXED_LIT_LEN[s] = 7;
for (let s = 280; s < 288; s++) FIXED_LIT_LEN[s] = 8;
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);
const FIXED_LIT_CODE = canonicalCodes(FIXED_LIT_LEN);
const FIXED_DIST_CODE = canonicalCodes(FIXED_DIST_LEN);

// LSB-first bit writer.
class BitWriter {
  constructor(capacity) {
    this.buf = new Uint8Array(Math.max(1024, capacity));
    this.pos = 0;
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
  grow(need) {
    if (this.pos + need <= this.buf.length) return;
    const nb = new Uint8Array(Math.max(this.buf.length * 2, this.pos + need));
    nb.set(this.buf.subarray(0, this.pos));
    this.buf = nb;
  }
  bits(value, count) {
    this.bitBuf |= value << this.bitCnt;
    this.bitCnt += count;
    while (this.bitCnt >= 8) {
      this.grow(1);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  // A canonical Huffman code is MSB-first; emit it bit-reversed, LSB-first.
  huffman(code, len) {
    let v = 0;
    for (let i = 0; i < len; i++) {
      v = (v << 1) | (code & 1);
      code >>>= 1;
    }
    this.bits(v, len);
  }
  align() {
    if (this.bitCnt > 0) {
      this.grow(1);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
  }
  bytes() {
    return this.buf.subarray(0, this.pos);
  }
}

// --- LZ77 with lazy matching -------------------------------------------------
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const MAX_CHAIN = 4096;
const WINDOW = 32768;
const MIN_MATCH = 3;
const MAX_MATCH = 258;

function hash3(input, pos) {
  const x = (input[pos] << 16) ^ (input[pos + 1] << 8) ^ input[pos + 2];
  return (Math.imul(x, 2654435761) >>> (32 - HASH_BITS)) & (HASH_SIZE - 1);
}

function matchLen(input, u32, a, b, maxLen) {
  let len = 0;
  const limit = Math.min(maxLen, input.length - a, input.length - b);
  if (u32 !== null && (a & 3) === (b & 3)) {
    // Align to a word boundary (both sides move together), then compare words.
    while (len < limit && ((a + len) & 3) !== 0) {
      if (input[a + len] !== input[b + len]) return len;
      len++;
    }
    const maxWord = (limit - len) >>> 2;
    const aw = (a + len) >>> 2;
    const bw = (b + len) >>> 2;
    const maxW = Math.min(maxWord, u32.length - aw, u32.length - bw);
    let w = 0;
    while (w < maxW) {
      if (u32[aw + w] !== u32[bw + w]) break;
      w++;
    }
    len += w * 4;
  }
  while (len + 4 <= limit) {
    const x = input[a + len] | (input[a + len + 1] << 8) | (input[a + len + 2] << 16) | (input[a + len + 3] << 24);
    const y = input[b + len] | (input[b + len + 1] << 8) | (input[b + len + 2] << 16) | (input[b + len + 3] << 24);
    if (x !== y) break;
    len += 4;
  }
  while (len < limit && input[a + len] === input[b + len]) len++;
  return len;
}

function findMatch(input, u32, pos, head, prev, maxChain = MAX_CHAIN) {
  const n = input.length;
  if (pos + MIN_MATCH > n) return 0;
  const h = hash3(input, pos);
  let best = 0;
  let bestDist = 0;
  let cand = head[h];
  const maxLen = Math.min(MAX_MATCH, n - pos);
  let chain = 0;
  let limit = maxChain;
  while (cand >= 0 && chain < limit) {
    chain++;
    const dist = pos - cand;
    if (dist > WINDOW) break;
    if (best > 0 && input[cand + best] !== input[pos + best]) {
      cand = prev[cand];
      continue;
    }
    const len = matchLen(input, u32, pos, cand, maxLen);
    if (len > best) {
      best = len;
      bestDist = dist;
      if (len >= maxLen) break;
      if (len >= 128) limit = Math.min(limit, 128);
      else if (len >= 32) limit = Math.min(limit, 512);
    }
    cand = prev[cand];
  }
  return best | (bestDist << 16);
}

// Parse the whole stream once: flags (0 literal, 1 match), a (byte or length),
// b (distance, 0 for literals).
// A Uint32Array view of the input for fast match-length compares (null when the
// input is not word-aligned).
function wordsOf(input) {
  if (input.byteOffset % 4 !== 0) return null;
  return new Uint32Array(input.buffer, input.byteOffset, input.length >>> 2);
}

function parseLZ77(input) {
  const n = input.length;
  const u32 = wordsOf(input);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  const flags = new Uint8Array(n);
  const a = new Uint16Array(n);
  const b = new Uint16Array(n);
  let items = 0;
  const insert = (pos) => {
    if (pos + 2 >= n) return; // no 3-byte match can start here
    const h = hash3(input, pos);
    prev[pos] = head[h];
    head[h] = pos;
  };
  let pos = 0;
  while (pos < n) {
    if (pos + MIN_MATCH > n) {
      while (pos < n) {
        flags[items] = 0;
        a[items] = input[pos];
        b[items] = 0;
        items++;
        pos++;
      }
      break;
    }
    const packed = findMatch(input, u32, pos, head, prev);
    const len0 = packed & 0xffff;
    const dist0 = packed >>> 16;
    insert(pos);
    if (len0 >= MIN_MATCH) {
      // Lazy: only worth checking one step ahead when the match is short.
      let len1 = 0;
      if (len0 < 32 && pos + 1 + MIN_MATCH <= n) {
        len1 = findMatch(input, u32, pos + 1, head, prev) & 0xffff;
      }
      if (len1 > len0) {
        flags[items] = 0;
        a[items] = input[pos];
        b[items] = 0;
        items++;
        pos++;
        continue;
      }
      flags[items] = 1;
      a[items] = len0;
      b[items] = dist0;
      items++;
      for (let j = pos + 1; j < pos + len0; j++) insert(j);
      pos += len0;
    } else {
      flags[items] = 0;
      a[items] = input[pos];
      b[items] = 0;
      items++;
      pos++;
    }
  }
  return { flags: flags.subarray(0, items), a: a.subarray(0, items), b: b.subarray(0, items), items };
}

// Optimal parsing: a forward shortest-path DP over the stream. At each position
// the edges are a literal, or a match of any length that shares the longest
// match's distance (one length per length-code, the longest of its code, plus
// the longest itself), each weighed by its exact bit cost under the given
// Huffman cost model (litCost/distCost: bits per symbol). Unlike lazy matching
// it weighs cost, not just length, and it can spend a few literals to align
// onto a far better match later. Same {flags, a, b, items} shape as parseLZ77,
// so the emitter is shared.
const DP_CHAIN = 512;

function parseOptimal(input, litCost, distCost) {
  const n = input.length;
  const u32 = wordsOf(input);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  const costs = new Float64Array(n + 1);
  costs.fill(Infinity);
  costs[0] = 0;
  const chLen = new Int32Array(n + 1); // length of the edge into j (1 = literal)
  const chDist = new Int32Array(n + 1);
  // Bit cost of a match of each length (length-code bits + extra bits).
  const lenCost = new Float64Array(259);
  for (let L = 3; L <= 258; L++) lenCost[L] = litCost[LEN_CODE[L]] + LEN_BITS[L];
  for (let i = 0; i < n; i++) {
    const base = costs[i];
    const litC = base + litCost[input[i]];
    if (litC < costs[i + 1]) {
      costs[i + 1] = litC;
      chLen[i + 1] = 1;
      chDist[i + 1] = 0;
    }
    if (i + MIN_MATCH <= n) {
      const packed = findMatch(input, u32, i, head, prev, DP_CHAIN);
      const longest = packed & 0xffff;
      const dist = packed >>> 16;
      if (longest >= MIN_MATCH) {
        const distC = distCost[DIST_CODE[dist]] + DIST_BITS[dist];
        // One candidate length per length-code: the longest length of that code
        // (same bit cost as any shorter length of the code, furthest reach).
        for (let k = 0; k < LEN_BASE.length; k++) {
          const top = k + 1 < LEN_BASE.length ? LEN_BASE[k + 1] - 1 : 258;
          const L = Math.min(top, longest);
          if (L < LEN_BASE[k]) break;
          const c = base + lenCost[L] + distC;
          const j = i + L;
          if (c < costs[j]) {
            costs[j] = c;
            chLen[j] = L;
            chDist[j] = dist;
          }
        }
      }
    }
    if (i + 2 < n) {
      const h = hash3(input, i);
      prev[i] = head[h];
      head[h] = i;
    }
  }
  // Reconstruct the cheapest path backwards, then reverse it.
  const flags = new Uint8Array(n);
  const a = new Uint16Array(n);
  const b = new Uint16Array(n);
  let items = 0;
  const rev = [];
  let j = n;
  while (j > 0) {
    const L = chLen[j];
    if (L === 1) {
      rev.push([0, input[j - 1], 0]);
      j -= 1;
    } else {
      rev.push([1, L, chDist[j]]);
      j -= L;
    }
  }
  for (let k = rev.length - 1; k >= 0; k--) {
    flags[items] = rev[k][0];
    a[items] = rev[k][1];
    b[items] = rev[k][2];
    items++;
  }
  return { flags: flags.subarray(0, items), a: a.subarray(0, items), b: b.subarray(0, items), items };
}

// Run-length encode the concatenated literal/length + distance code lengths
// with the code-length alphabet (16 repeat-previous, 17 repeat-zero, 18 repeat-zero-long).
function rleLengths(litLen, litCount, distLen, distCount) {
  const total = litCount + distCount;
  const lens = new Uint8Array(total);
  lens.set(litLen.subarray(0, litCount), 0);
  lens.set(distLen.subarray(0, distCount), litCount);
  const syms = [];
  const vals = [];
  const bits = [];
  let i = 0;
  while (i < total) {
    const v = lens[i];
    if (v === 0) {
      let z = 0;
      while (i + z < total && lens[i + z] === 0) z++;
      i += z;
      while (z >= 11) {
        const m = Math.min(z, 138);
        syms.push(18);
        vals.push(m - 11);
        bits.push(7);
        z -= m;
      }
      if (z >= 3) {
        syms.push(17);
        vals.push(z - 3);
        bits.push(3);
        z = 0;
      }
      while (z > 0) {
        syms.push(0);
        vals.push(0);
        bits.push(0);
        z--;
      }
    } else {
      syms.push(v);
      vals.push(0);
      bits.push(0);
      i++;
      let r = 0;
      while (i + r < total && lens[i + r] === v) r++;
      i += r;
      while (r >= 3) {
        const m = Math.min(r, 6);
        syms.push(16);
        vals.push(m - 3);
        bits.push(2);
        r -= m;
      }
      while (r > 0) {
        syms.push(v);
        vals.push(0);
        bits.push(0);
        r--;
      }
    }
  }
  return { syms, vals, bits };
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const BLOCK_INPUT = 262144;

// Emit one deflate block (items [s, e)) as dynamic Huffman when that beats
// fixed Huffman, else fixed. `last` sets BFINAL.
function emitBlock(w, flags, a, b, s, e, last) {
  const litFreq = new Int32Array(286);
  const distFreq = new Int32Array(30);
  let hasMatch = false;
  for (let i = s; i < e; i++) {
    if (flags[i]) {
      hasMatch = true;
      litFreq[LEN_CODE[a[i]]]++;
      distFreq[DIST_CODE[b[i]]]++;
    } else {
      litFreq[a[i]]++;
    }
  }
  litFreq[256]++;

  // Exact bit cost of the fixed-Huffman form of this block.
  let fixedCost = 3 + FIXED_LIT_LEN[256];
  for (let i = s; i < e; i++) {
    if (flags[i]) {
      fixedCost += FIXED_LIT_LEN[LEN_CODE[a[i]]] + LEN_BITS[a[i]] + 5 + DIST_BITS[b[i]];
    } else {
      fixedCost += FIXED_LIT_LEN[a[i]];
    }
  }

  let useDynamic = false;
  let litLen = null;
  let litCode = null;
  let distLen = null;
  let distCode = null;
  let clLen = null;
  let clCode = null;
  let clCount = 0;
  let litCount = 0;
  let distCount = 0;
  let rle = null;
  let dynCost = Infinity;
  if (hasMatch) {
    litLen = buildLengths(litFreq, 15);
    distLen = buildLengths(distFreq, 15);
    if (litLen !== null && distLen !== null) {
      litCount = 257;
      for (let s2 = 285; s2 >= 257; s2--) {
        if (litLen[s2] > 0) {
          litCount = s2 + 1;
          break;
        }
      }
      distCount = 1;
      for (let s2 = 29; s2 >= 0; s2--) {
        if (distLen[s2] > 0) {
          distCount = s2 + 1;
          break;
        }
      }
      rle = rleLengths(litLen, litCount, distLen, distCount);
      const clFreq = new Int32Array(19);
      for (const sym of rle.syms) clFreq[sym]++;
      clLen = buildLengths(clFreq, 7);
      if (clLen !== null) {
        clCount = 4;
        for (let k = 18; k >= 4; k--) {
          if (clLen[CL_ORDER[k]] > 0) {
            clCount = k + 1;
            break;
          }
        }
        dynCost = 3 + 14 + 3 * clCount + litLen[256];
        for (let k = 0; k < rle.syms.length; k++) dynCost += clLen[rle.syms[k]] + rle.bits[k];
        for (let i = s; i < e; i++) {
          if (flags[i]) {
            dynCost += litLen[LEN_CODE[a[i]]] + LEN_BITS[a[i]] + distLen[DIST_CODE[b[i]]] + DIST_BITS[b[i]];
          } else {
            dynCost += litLen[a[i]];
          }
        }
        if (dynCost < fixedCost) {
          useDynamic = true;
          litCode = canonicalCodes(litLen);
          distCode = canonicalCodes(distLen);
          clCode = canonicalCodes(clLen);
        }
      }
    }
  }

  if (useDynamic) {
    w.bits(last ? 1 : 0, 1);
    w.bits(2, 2);
    w.bits(litCount - 257, 5);
    w.bits(distCount - 1, 5);
    w.bits(clCount - 4, 4);
    for (let k = 0; k < clCount; k++) w.bits(clLen[CL_ORDER[k]], 3);
    for (let k = 0; k < rle.syms.length; k++) {
      w.huffman(clCode[rle.syms[k]], clLen[rle.syms[k]]);
      if (rle.bits[k] > 0) w.bits(rle.vals[k], rle.bits[k]);
    }
    for (let i = s; i < e; i++) {
      if (flags[i]) {
        const lc = LEN_CODE[a[i]];
        w.huffman(litCode[lc], litLen[lc]);
        if (LEN_BITS[a[i]] > 0) w.bits(LEN_VAL[a[i]], LEN_BITS[a[i]]);
        const dc = DIST_CODE[b[i]];
        w.huffman(distCode[dc], distLen[dc]);
        if (DIST_BITS[b[i]] > 0) w.bits(DIST_VAL[b[i]], DIST_BITS[b[i]]);
      } else {
        w.huffman(litCode[a[i]], litLen[a[i]]);
      }
    }
    w.huffman(litCode[256], litLen[256]);
  } else {
    w.bits(last ? 1 : 0, 1);
    w.bits(1, 2);
    for (let i = s; i < e; i++) {
      if (flags[i]) {
        const lc = LEN_CODE[a[i]];
        w.huffman(FIXED_LIT_CODE[lc], FIXED_LIT_LEN[lc]);
        if (LEN_BITS[a[i]] > 0) w.bits(LEN_VAL[a[i]], LEN_BITS[a[i]]);
        const dc = DIST_CODE[b[i]];
        w.huffman(FIXED_DIST_CODE[dc], FIXED_DIST_LEN[dc]);
        if (DIST_BITS[b[i]] > 0) w.bits(DIST_VAL[b[i]], DIST_BITS[b[i]]);
      } else {
        w.huffman(FIXED_LIT_CODE[a[i]], FIXED_LIT_LEN[a[i]]);
      }
    }
    w.huffman(FIXED_LIT_CODE[256], FIXED_LIT_LEN[256]);
  }
}

// Bit costs per symbol from a parse's frequencies: the dynamic Huffman lengths
// where a symbol is used, else the fixed lengths. The optimal parser weighs its
// edges with these, so literals that compress cheaply are no longer mistaken
// for expensive ones.
function costModel(parsed) {
  const { flags, a, b, items } = parsed;
  const litFreq = new Int32Array(286);
  const distFreq = new Int32Array(30);
  for (let i = 0; i < items; i++) {
    if (flags[i]) {
      litFreq[LEN_CODE[a[i]]]++;
      distFreq[DIST_CODE[b[i]]]++;
    } else {
      litFreq[a[i]]++;
    }
  }
  litFreq[256]++;
  const litLen = buildLengths(litFreq, 15);
  const distLen = buildLengths(distFreq, 15);
  const litCost = new Float64Array(286);
  const distCost = new Float64Array(30);
  for (let s = 0; s < 286; s++) litCost[s] = litLen !== null && litLen[s] > 0 ? litLen[s] : FIXED_LIT_LEN[s];
  for (let s = 0; s < 30; s++) distCost[s] = distLen !== null && distLen[s] > 0 ? distLen[s] : FIXED_DIST_LEN[s];
  return { litCost, distCost };
}

// The zlib stream of the filtered bytes for one LZ77 parse: split into blocks,
// each written with the cheaper of dynamic and fixed Huffman.
function emitParsed(input, parsed) {
  const { flags, a, b, items } = parsed;
  const blocks = [];
  let start = 0;
  let acc = 0;
  for (let i = 0; i < items; i++) {
    acc += flags[i] ? a[i] : 1;
    if (acc >= BLOCK_INPUT) {
      blocks.push([start, i + 1]);
      start = i + 1;
      acc = 0;
    }
  }
  if (start < items) blocks.push([start, items]);
  if (blocks.length === 0) blocks.push([0, 0]);
  const w = new BitWriter(input.length + 1024);
  for (let bi = 0; bi < blocks.length; bi++) {
    emitBlock(w, flags, a, b, blocks[bi][0], blocks[bi][1], bi === blocks.length - 1);
  }
  w.align();
  const deflated = w.bytes();
  const out = new Uint8Array(deflated.length + 6);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(deflated, 2);
  new DataView(out.buffer).setUint32(2 + deflated.length, adler32(input));
  return out;
}

// The custom zlib stream of the filtered bytes (header + deflate + Adler-32):
// a fast lazy parse gives the cost model, the optimal parser re-parses with it,
// and the smaller of the two emitted streams wins.
function deflateCustom(input) {
  const lazy = parseLZ77(input);
  let best = emitParsed(input, lazy);
  try {
    const model = costModel(lazy);
    const optimal = parseOptimal(input, model.litCost, model.distCost);
    const stream = emitParsed(input, optimal);
    if (stream.length < best.length) best = stream;
  } catch {
    // Keep the lazy stream.
  }
  return best;
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// Final compression of the winner's filtered data: try a few level-9 settings,
// then the custom deflate; keep the smallest stream that round-trips exactly.
const FINAL_VARIANTS = [
  { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
];

function encode(rgba, width, height) {
  const best = screen(rgba, width, height);
  let idat = null;
  for (const opts of FINAL_VARIANTS) {
    const z = deflateSync(best.data, opts);
    if (idat === null || z.length < idat.length) idat = z;
  }
  try {
    const custom = deflateCustom(best.data);
    if (custom.length < idat.length) {
      const back = inflateSync(custom);
      let same = back.length === best.data.length;
      if (same) {
        for (let i = 0; i < back.length; i++) {
          if (back[i] !== best.data[i]) {
            same = false;
            break;
          }
        }
      }
      if (same) idat = custom;
    }
  } catch {
    // Any failure in the custom encoder: keep zlib's stream.
  }
  return pngOfForm(width, height, best.form, idat);
}

// ---------------------------------------------------------------------------
// Main: every instance in /input, one answer in /output/<id>/image.png.
// ---------------------------------------------------------------------------
for (const id of readdirSync(IN).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(IN, id, 'image.png'))));
  mkdirSync(join(OUT, id), { recursive: true });
  writeFileSync(join(OUT, id, 'image.png'), encode(image.rgba, image.width, image.height));
}
