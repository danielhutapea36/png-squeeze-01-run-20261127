// png-squeeze-01-run-20261127 — a lossless PNG re-encoder written from scratch.
//
// One program answers every instance: it reads a 1280x720 RGBA screenshot (a
// stored PNG, colour type 6, every row unfiltered) and writes the same pixels
// back as the smallest PNG it can find, losslessly: every channel of every
// pixel decodes exactly, a fully transparent pixel's colour too.
//
// How it squeezes:
//   * Form reduction — a palette (colour type 3, at most 256 colours, its
//     transparent entries first so tRNS stays short) when the image holds few
//     colours; grey (type 0) or grey+alpha (type 4) when every pixel is grey;
//     RGB (type 2) when every pixel is opaque; and a tRNS key (type 0 or 2)
//     when every non-opaque pixel is one exact transparent value and no opaque
//     pixel shares that value. Two palette orders are tried (by count, by
//     luminance) because neighbouring indices with close luminance filter
//     to smaller deltas.
//   * Per-row filter choice — for every row all five PNG filters are built
//     once and the row keeps the best by one of four rules: a fixed filter
//     for the whole image, the minimum-sum heuristic (PNG spec 12.8), the
//     fewest distinct neighbouring byte pairs, or brute force (each trial
//     row compressed by zlib at level 4 after the 32 KiB written before it,
//     the smallest kept). The five trials are shared across the rules, so a
//     row is filtered five times no matter how many rules run.
//   * Screening — every form x filter choice is weighed by one zlib run at
//     level 6 plus its PLTE/tRNS chunk bytes, the smallest wins; the winner
//     is then re-compressed at levels 6 and 9 with the default and filtered
//     strategies (and Huffman-only when the data is small), and with the
//     stream split into 90-row and 180-row segments so each region gets its
//     own Huffman table, the smallest stream kept. (Measured on the practice
//     set: level 9 is not always smaller than level 6 for the same filtered
//     data, and memLevel 9 is worse than memLevel 8, so every level is
//     tried.) Only Node's built-ins are used; the DEFLATE work is zlib's,
//     the PNG logic above is this file's own.
//
// Deterministic: no clock, no randomness, no environment but the input
// bytes, so two runs write the same bytes.

import { deflateSync, inflateSync, createDeflateRaw, constants as zlibConstants } from 'node:zlib';

/* ------------------------------------------------------------------ */
/* PNG container: signature, CRC-32, chunks.                          */
/* ------------------------------------------------------------------ */

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// Adler-32 (zlib's checksum) of bytes.
function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length;) {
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

function chunkBytes(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    out.set(chunkBytes(type, data), at);
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  data[8] = 8; // bit depth
  data[9] = colourType;
  return data;
}

/* ------------------------------------------------------------------ */
/* Decoding: a PNG of bit depth 8, colour type 0/2/3/4/6, filters 0-4. */
/* ------------------------------------------------------------------ */

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const READABLE_CHUNKS = new Set(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND']);

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// Undo one filtered row: `row` holds the filter byte then `stride` filtered
// samples; `prev` is the reconstructed row above (or null); `bpp` is the
// bytes of one pixel. Writes the reconstructed row into `out`.
function unfilterRow(row, prev, bpp, out) {
  const type = row[0];
  const stride = out.length;
  if (type === 0) {
    out.set(row.subarray(1, 1 + stride));
    return;
  }
  for (let i = 0; i < stride; i++) {
    const raw = row[1 + i];
    const a = i >= bpp ? out[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    let v;
    if (type === 1) v = raw + a;
    else if (type === 2) v = raw + b;
    else if (type === 3) v = raw + ((a + b) >> 1);
    else if (type === 4) v = raw + paethPredictor(a, b, c);
    else throw new Error(`unknown filter type ${type}`);
    out[i] = v & 0xff;
  }
}

export function decodePng(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < SIGNATURE.length) {
    return { ok: false, why: 'not a PNG' };
  }
  for (let i = 0; i < SIGNATURE.length; i++) {
    if (bytes[i] !== SIGNATURE[i]) return { ok: false, why: 'bad PNG signature' };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIGNATURE.length;
  let header = null;
  let palette = null;
  let trns = null;
  const idatParts = [];
  let sawIend = false;
  while (at < bytes.length) {
    if (sawIend) return { ok: false, why: 'bytes after IEND' };
    if (at + 12 > bytes.length) return { ok: false, why: 'truncated chunk header' };
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) {
      return { ok: false, why: 'truncated chunk' };
    }
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (!READABLE_CHUNKS.has(type)) return { ok: false, why: `unsupported chunk ${type}` };
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      return { ok: false, why: `${type} chunk fails its CRC` };
    }
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (header === null && type !== 'IHDR') return { ok: false, why: 'first chunk is not IHDR' };
    if (type === 'IHDR') {
      if (header !== null) return { ok: false, why: 'two IHDR chunks' };
      if (len !== 13) return { ok: false, why: 'IHDR is not 13 bytes' };
      header = {
        width: 0, height: 0, depth: data[8], colourType: data[9],
        compression: data[10], filter: data[11], interlace: data[12],
      };
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header.width = dv.getUint32(0);
      header.height = dv.getUint32(4);
      if (header.depth !== 8) return { ok: false, why: `bit depth ${header.depth}` };
      if (!(header.colourType in CHANNELS)) return { ok: false, why: `colour type ${header.colourType}` };
      if (header.compression !== 0 || header.filter !== 0 || header.interlace !== 0) {
        return { ok: false, why: 'unsupported compression, filter or interlace method' };
      }
    } else if (type === 'PLTE') {
      if (header.colourType !== 3) return { ok: false, why: 'PLTE without colour type 3' };
      if (len === 0 || len % 3 !== 0 || len > 768) return { ok: false, why: 'bad PLTE length' };
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      sawIend = true;
    }
  }
  if (!header || !sawIend || idatParts.length === 0) {
    return { ok: false, why: 'missing IHDR, IDAT or IEND' };
  }
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const total = idatParts.reduce((s, p) => s + p.length, 0);
  const idat = new Uint8Array(total);
  let off = 0;
  for (const p of idatParts) {
    idat.set(p, off);
    off += p.length;
  }
  let raw;
  try {
    raw = inflateSync(idat);
  } catch (e) {
    return { ok: false, why: `IDAT does not inflate: ${e.message}` };
  }
  if (raw.length !== height * (stride + 1)) {
    return { ok: false, why: `inflated data is ${raw.length} bytes, expected ${height * (stride + 1)}` };
  }
  const samples = new Uint8Array(height * stride);
  const rowBuf = new Uint8Array(stride);
  let prev = null;
  for (let y = 0; y < height; y++) {
    const row = raw.subarray(y * (stride + 1), (y + 1) * (stride + 1));
    unfilterRow(row, prev, bpp, rowBuf);
    samples.set(rowBuf, y * stride);
    prev = samples.subarray(y * stride, (y + 1) * stride);
  }
  // Expand samples to RGBA.
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = 255;
    }
  } else if (colourType === 0) {
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      const g = samples[s];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    // Colour type 3: palette indices, tRNS for alpha.
    if (palette === null) return { ok: false, why: 'palette image without PLTE' };
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const idx = samples[i];
      if (idx * 3 + 2 >= palette.length) return { ok: false, why: 'palette index past PLTE' };
      rgba[d] = palette[idx * 3];
      rgba[d + 1] = palette[idx * 3 + 1];
      rgba[d + 2] = palette[idx * 3 + 2];
      rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { ok: true, width, height, rgba };
}

/* ------------------------------------------------------------------ */
/* Analysis: what the image holds.                                    */
/* ------------------------------------------------------------------ */

// One 32-bit key per RGBA pixel, built from the bytes so it is the same on
// any platform: (r << 24) | (g << 16) | (b << 8) | a, as an unsigned int.
function colourKey(rgba, d) {
  return ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
}

function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const key = colourKey(rgba, d);
      const c = counts.get(key);
      if (c === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else counts.set(key, c + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.entries()].map(([word, count]) => ({
      word,
      count,
      r: (word >>> 24) & 0xff,
      g: (word >>> 16) & 0xff,
      b: (word >>> 8) & 0xff,
      a: word & 0xff,
    }));
  }
  return { opaque, grey, colours };
}

// The one fully transparent value (grey sample, or RGB triple) the image
// may key by tRNS instead of an alpha channel: every pixel is opaque or
// that exact value at alpha 0, and no opaque pixel has that same value.
// Returns the value, or null.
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

function samplesOf(rgba, colourType) {
  const n = rgba.length >>> 2;
  if (colourType === 6) return rgba;
  const ch = colourType === 0 ? 1 : colourType === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (colourType === 0) out[s] = rgba[d];
    else if (colourType === 4) {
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

/* ------------------------------------------------------------------ */
/* Forms: the colour types an image can be written in, exactly.        */
/* ------------------------------------------------------------------ */

function paletteForm(rgba, colours, order) {
  const luminance = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return luminance(x) - luminance(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0
    ? null
    : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) indices[i] = index.get(colourKey(rgba, d));
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function channelForm(rgba, grey, opaque, key) {
  let colourType;
  let trns = null;
  if (grey) {
    colourType = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    colourType = opaque || key !== null ? 2 : 6;
    if (key !== null) {
      trns = Uint8Array.of(0, (key >>> 16) & 0xff, 0, (key >>> 8) & 0xff, 0, key & 0xff);
    }
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[colourType];
  return { colourType, bpp, samples: samplesOf(rgba, colourType), plte: null, trns };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  forms.push(channelForm(rgba, grey, opaque, key));
  return forms;
}

// The bytes a form's PLTE and tRNS chunks add to its file.
function chunkOverhead(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length)
    + (form.trns === null ? 0 : 12 + form.trns.length);
}

/* ------------------------------------------------------------------ */
/* Filtering: the five PNG filters, and the per-row choice rules.      */
/* ------------------------------------------------------------------ */

function filterRowInto(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    let v;
    if (type === 1) v = cur[i] - a;
    else if (type === 2) v = cur[i] - b;
    else if (type === 3) v = cur[i] - ((a + b) >> 1);
    else v = cur[i] - paethPredictor(a, b, c);
    out[i] = v & 0xff;
  }
}

// Sum of a filtered row's bytes read as signed (-128..127), absolute.
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// How many distinct neighbouring byte pairs a filtered row holds.
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

// The filtered data of `samples` (height rows of width*bpp) under one
// choice: a fixed filter type (0-4) for every row, or 'minsum', 'pairs' or
// 'brute' — each row its own best filter by that rule, the lower type on a
// tie. All five trials of a row are built once and shared by the rules.
function filteredData(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const rowLen = stride + 1;
  const raw = new Uint8Array(height * rowLen);
  const trials = [];
  for (let t = 0; t < 5; t++) trials.push(new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * rowLen;
    for (let t = 0; t < 5; t++) filterRowInto(t, cur, prev, bpp, trials[t]);
    let type;
    if (typeof choice === 'number') {
      type = choice;
    } else if (choice === 'minsum') {
      type = 0;
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        const s = signedSum(trials[t]);
        if (s < best) {
          best = s;
          type = t;
        }
      }
    } else if (choice === 'pairs') {
      type = 0;
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        const s = pairsOf(trials[t], seen, ++stamp);
        if (s < best) {
          best = s;
          type = t;
        }
      }
    } else {
      // 'brute': the trial row that compresses smallest at level 4 after
      // the 32 KiB written before it.
      type = 0;
      let best = Infinity;
      const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
      for (let t = 0; t < 5; t++) {
        const trial = new Uint8Array(rowLen);
        trial[0] = t;
        trial.set(trials[t], 1);
        const len = deflateSync(trial, before.length === 0
          ? { level: BRUTE_LEVEL, memLevel: 9 }
          : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
        if (len < best) {
          best = len;
          type = t;
        }
      }
    }
    raw[at] = type;
    raw.set(trials[type], at + 1);
  }
  return raw;
}

/* ------------------------------------------------------------------ */
/* Screening and the final DEFLATE.                                    */
/* ------------------------------------------------------------------ */

const SCREEN = { level: 6, memLevel: 8, strategy: zlibConstants.Z_DEFAULT_STRATEGY };

const FILTER_CHOICES = {
  palette: [0, 'minsum', 'pairs', 'brute'],
  channels: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'],
};

// A zlib stream of `data` split into segments at `cuts` (byte offsets, the
// first 0 and the last data.length): each segment is raw-deflated in turn
// with a Z_SYNC_FLUSH between segments, so every segment starts a fresh
// DEFLATE block with its own Huffman table while the match window carries
// across the boundary. Screenshots are heterogeneous — flat regions beside
// text — so a fresh table per region is smaller than one table for the whole
// stream (measured: about 1-2% on the practice set's large images).
// `deflateRawSync` ignores its flush option, so this uses the streaming API;
// the output is deterministic for the same input and options.
function deflateSplit(data, cuts, level, strategy) {
  return new Promise((resolve, reject) => {
    const stream = createDeflateRaw({ level, memLevel: 8, strategy });
    const chunks = [];
    stream.on('data', (c) => chunks.push(c));
    stream.on('error', reject);
    stream.on('end', () => {
      const raw = Buffer.concat(chunks);
      const out = new Uint8Array(raw.length + 6);
      out[0] = 0x78;
      out[1] = 0x9c; // CMF/FLG with a valid FCHECK
      out.set(raw, 2);
      new DataView(out.buffer).setUint32(2 + raw.length, adler32(data));
      resolve(out);
    });
    let i = 0;
    const step = () => {
      if (i >= cuts.length - 1) return;
      const seg = data.subarray(cuts[i], cuts[i + 1]);
      const last = i === cuts.length - 2;
      i++;
      if (last) stream.end(seg);
      else stream.write(seg, () => stream.flush(zlibConstants.Z_SYNC_FLUSH, step));
    };
    step();
  });
}

// Byte offsets splitting `data` into segments of `every` rows.
function rowCuts(data, rowLen, every) {
  const cuts = [0];
  for (let r = every; r * rowLen < data.length; r += every) cuts.push(r * rowLen);
  cuts.push(data.length);
  return cuts;
}

// The smallest PNG of the image: screen every form x filter choice by one
// zlib run at level 6, then re-compress the winner at levels 6 and 9 with
// the default and filtered strategies, and with the stream split into
// 90-row and 180-row segments, and keep the smallest stream.
async function squeeze(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const choices = form.colourType === 3 ? FILTER_CHOICES.palette : FILTER_CHOICES.channels;
    const overhead = chunkOverhead(form);
    for (const choice of choices) {
      const data = filteredData(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + overhead;
      if (best === null || bytes < best.bytes) {
        best = { form, data, bytes };
      }
    }
  }
  // Measured on the practice set: level 9 is not always smaller than level
  // 6 for the same filtered data (i003: 108,099 vs 107,569), and memLevel 9
  // is worse than memLevel 8 (109,137 vs 107,569), so every level is tried
  // and the smallest stream kept.
  const attempts = [
    { level: 6, memLevel: 8, strategy: zlibConstants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 8, strategy: zlibConstants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 8, strategy: zlibConstants.Z_FILTERED },
  ];
  if (best.data.length < 1024 * 1024) {
    attempts.push({ level: 9, memLevel: 8, strategy: zlibConstants.Z_HUFFMAN_ONLY });
  }
  let idat = null;
  for (const opts of attempts) {
    const stream = deflateSync(best.data, opts);
    if (idat === null || stream.length < idat.length) idat = stream;
  }
  const rowLen = width * best.form.bpp + 1;
  for (const every of [90, 180]) {
    const split = await deflateSplit(best.data, rowCuts(best.data, rowLen, every), 9, zlibConstants.Z_DEFAULT_STRATEGY);
    if (split.length < idat.length) idat = split;
  }
  const chunks = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', new Uint8Array(idat)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/** Re-encode one input PNG's bytes as the smallest PNG this encoder finds. */
export async function encodePng(inputBytes) {
  const image = decodePng(inputBytes);
  if (!image.ok) throw new Error(`input image.png does not decode: ${image.why}`);
  return squeeze(image.rgba, image.width, image.height);
}
