/**
 * Zero-dependency ISO/IEC 18004 QR Code Generator (Byte Mode, ECC Level M, Versions 1..10).
 * Supports URLs up to 213 UTF-8 bytes offline with crisp SVG & PNG DataURL rendering.
 */
(function (global) {
  "use strict";

  // Version 1..10 Level M parameters: [totalCodewords, ecPerBlock, numBlocksGroup1, dataPerBlockG1, numBlocksGroup2, dataPerBlockG2]
  const VERSION_M = [
    null,
    [26, 10, 1, 16, 0, 0],     // v1:  14 byte capacity
    [44, 16, 1, 28, 0, 0],     // v2:  26 byte capacity
    [70, 26, 1, 44, 0, 0],     // v3:  42 byte capacity
    [100, 18, 2, 32, 0, 0],    // v4:  62 byte capacity
    [134, 24, 2, 43, 0, 0],    // v5:  84 byte capacity
    [172, 16, 4, 27, 0, 0],    // v6: 106 byte capacity
    [196, 18, 4, 31, 0, 0],    // v7: 122 byte capacity
    [242, 22, 2, 38, 2, 39],   // v8: 152 byte capacity
    [292, 22, 3, 36, 2, 37],   // v9: 180 byte capacity
    [346, 26, 4, 43, 1, 44],   // v10: 213 byte capacity
  ];

  const ALIGN_POS = [
    null,
    [],
    [6, 18],
    [6, 22],
    [6, 26],
    [6, 30],
    [6, 34],
    [6, 22, 38],
    [6, 24, 42],
    [6, 26, 46],
    [6, 28, 50],
  ];

  // Precomputed 15-bit format strings for ECC Level M (00) + masks 0..7
  const FORMAT_BITS_M = [
    0x5412, 0x5125, 0x5e7c, 0x5b4b,
    0x45f9, 0x40ce, 0x4f97, 0x4aa0,
  ];

  // Precomputed 18-bit version info strings for versions 7..10
  const VERSION_BITS = {
    7: 0x07c94,
    8: 0x085bc,
    9: 0x09a99,
    10: 0x0a4d3,
  };

  // GF(256) log/exp tables with primitive polynomial 0x11d
  const GF_EXP = new Uint8Array(512);
  const GF_LOG = new Uint8Array(256);
  (function initGF() {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      GF_EXP[i] = x;
      GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
  })();

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return GF_EXP[GF_LOG[a] + GF_LOG[b]];
  }

  function rsGeneratorPoly(degree) {
    let poly = [1];
    for (let i = 0; i < degree; i++) {
      const next = new Array(poly.length + 1).fill(0);
      const factor = GF_EXP[i];
      for (let j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], factor);
      }
      poly = next;
    }
    return poly;
  }

  function rsEncode(data, ecLen) {
    const gen = rsGeneratorPoly(ecLen);
    const rem = new Uint8Array(ecLen);
    for (let i = 0; i < data.length; i++) {
      const factor = data[i] ^ rem[0];
      for (let j = 0; j < ecLen - 1; j++) rem[j] = rem[j + 1];
      rem[ecLen - 1] = 0;
      if (factor !== 0) {
        for (let j = 0; j < ecLen; j++) {
          rem[j] ^= gfMul(gen[j + 1], factor);
        }
      }
    }
    return rem;
  }

  function utf8Bytes(str) {
    if (typeof TextEncoder !== "undefined") {
      return Array.from(new TextEncoder().encode(str));
    }
    const enc = unescape(encodeURIComponent(str));
    const arr = [];
    for (let i = 0; i < enc.length; i++) arr.push(enc.charCodeAt(i));
    return arr;
  }

  function pickVersion(byteLen) {
    for (let v = 1; v <= 10; v++) {
      const [, , g1c, g1d, g2c, g2d] = VERSION_M[v];
      const totalData = g1c * g1d + g2c * g2d;
      const countBits = v <= 9 ? 8 : 16;
      const neededBits = 4 + countBits + byteLen * 8;
      if (neededBits <= totalData * 8) return v;
    }
    throw new Error("URL vượt quá độ dài tối đa cho mã QR (213 bytes)");
  }

  function buildCodewords(bytes, version) {
    const [, ecPerBlock, g1c, g1d, g2c, g2d] = VERSION_M[version];
    const totalData = g1c * g1d + g2c * g2d;
    const countBits = version <= 9 ? 8 : 16;

    const bits = [];
    const pushBits = (val, len) => {
      for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
    };

    pushBits(0b0100, 4); // Byte mode
    pushBits(bytes.length, countBits);
    for (const b of bytes) pushBits(b, 8);

    // Terminator (up to 4 zero bits)
    const maxBits = totalData * 8;
    const term = Math.min(4, maxBits - bits.length);
    for (let i = 0; i < term; i++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);

    const dataBytes = [];
    for (let i = 0; i < bits.length; i += 8) {
      let val = 0;
      for (let j = 0; j < 8; j++) val = (val << 1) | bits[i + j];
      dataBytes.push(val);
    }

    const pad = [0xec, 0x11];
    let pi = 0;
    while (dataBytes.length < totalData) {
      dataBytes.push(pad[pi & 1]);
      pi++;
    }

    // Split into RS blocks & interleave
    const dataBlocks = [];
    const ecBlocks = [];
    let offset = 0;
    for (let i = 0; i < g1c; i++) {
      const blk = dataBytes.slice(offset, offset + g1d);
      offset += g1d;
      dataBlocks.push(blk);
      ecBlocks.push(rsEncode(blk, ecPerBlock));
    }
    for (let i = 0; i < g2c; i++) {
      const blk = dataBytes.slice(offset, offset + g2d);
      offset += g2d;
      dataBlocks.push(blk);
      ecBlocks.push(rsEncode(blk, ecPerBlock));
    }

    const out = [];
    const maxD = Math.max(g1d, g2d);
    for (let col = 0; col < maxD; col++) {
      for (const blk of dataBlocks) {
        if (col < blk.length) out.push(blk[col]);
      }
    }
    for (let col = 0; col < ecPerBlock; col++) {
      for (const blk of ecBlocks) out.push(blk[col]);
    }
    return out;
  }

  function createMatrix(version) {
    const size = version * 4 + 17;
    const mod = Array.from({ length: size }, () => new Uint8Array(size));
    const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

    const setFunc = (r, c, val) => {
      if (r < 0 || c < 0 || r >= size || c >= size) return;
      mod[r][c] = val ? 1 : 0;
      isFunc[r][c] = 1;
    };

    const drawFinder = (tr, tc) => {
      for (let dr = -1; dr <= 7; dr++) {
        for (let dc = -1; dc <= 7; dc++) {
          const r = tr + dr;
          const c = tc + dc;
          if (r < 0 || c < 0 || r >= size || c >= size) continue;
          const on =
            (dr >= 0 && dr <= 6 && (dc === 0 || dc === 6)) ||
            (dc >= 0 && dc <= 6 && (dr === 0 || dr === 6)) ||
            (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4);
          setFunc(r, c, on);
        }
      }
    };

    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);

    // Timing patterns
    for (let i = 8; i < size - 8; i++) {
      setFunc(6, i, i % 2 === 0);
      setFunc(i, 6, i % 2 === 0);
    }

    // Alignment patterns
    const pos = ALIGN_POS[version];
    for (let i = 0; i < pos.length; i++) {
      for (let j = 0; j < pos.length; j++) {
        const cr = pos[i];
        const cc = pos[j];
        if (isFunc[cr][cc]) continue;
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) {
            const d = Math.max(Math.abs(dr), Math.abs(dc));
            setFunc(cr + dr, cc + dc, d !== 1);
          }
        }
      }
    }

    // Reserve format areas + dark module
    for (let i = 0; i <= 8; i++) {
      if (i !== 6) {
        setFunc(8, i, 0);
        setFunc(i, 8, 0);
      }
    }
    for (let i = 0; i < 8; i++) setFunc(8, size - 1 - i, 0);
    for (let i = 0; i < 7; i++) setFunc(size - 1 - i, 8, 0);
    setFunc(size - 8, 8, 1);

    // Reserve & draw version info for v7+
    if (version >= 7 && VERSION_BITS[version]) {
      const vbits = VERSION_BITS[version];
      for (let i = 0; i < 18; i++) {
        const bit = (vbits >>> i) & 1;
        const a = Math.floor(i / 3);
        const b = size - 11 + (i % 3);
        setFunc(a, b, bit);
        setFunc(b, a, bit);
      }
    }

    return { size, mod, isFunc };
  }

  function placeData(size, mod, isFunc, codewords) {
    let bitIdx = 0;
    const totalBits = codewords.length * 8;
    let upward = true;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let step = 0; step < size; step++) {
        const r = upward ? size - 1 - step : step;
        for (let dx = 0; dx < 2; dx++) {
          const c = right - dx;
          if (isFunc[r][c]) continue;
          let bit = 0;
          if (bitIdx < totalBits) {
            bit = (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
            bitIdx++;
          }
          mod[r][c] = bit;
        }
      }
      upward = !upward;
    }
  }

  function maskBit(mask, r, c) {
    switch (mask) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
      default: return false;
    }
  }

  function drawFormat(size, mod, mask) {
    const bits = FORMAT_BITS_M[mask];
    const bit = (i) => (bits >>> i) & 1;

    // Top-left
    for (let i = 0; i <= 5; i++) mod[8][i] = bit(14 - i);
    mod[8][7] = bit(8);
    mod[8][8] = bit(7);
    mod[7][8] = bit(6);
    for (let i = 9; i < 15; i++) mod[14 - i][8] = bit(14 - i);

    // Bottom-left & top-right
    for (let i = 0; i < 8; i++) mod[8][size - 1 - i] = bit(i);
    for (let i = 0; i < 7; i++) mod[size - 1 - i][8] = bit(14 - i);
  }

  function penaltyScore(size, mod) {
    let score = 0;
    // Rule 1: adjacent runs >= 5
    for (let r = 0; r < size; r++) {
      let run = 1;
      for (let c = 1; c < size; c++) {
        if (mod[r][c] === mod[r][c - 1]) run++;
        else { if (run >= 5) score += 3 + (run - 5); run = 1; }
      }
      if (run >= 5) score += 3 + (run - 5);
    }
    for (let c = 0; c < size; c++) {
      let run = 1;
      for (let r = 1; r < size; r++) {
        if (mod[r][c] === mod[r - 1][c]) run++;
        else { if (run >= 5) score += 3 + (run - 5); run = 1; }
      }
      if (run >= 5) score += 3 + (run - 5);
    }
    // Rule 2: 2x2 blocks
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const v = mod[r][c];
        if (v === mod[r][c + 1] && v === mod[r + 1][c] && v === mod[r + 1][c + 1]) score += 3;
      }
    }
    // Rule 4: dark ratio balance
    let dark = 0;
    for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) dark += mod[r][c];
    const pct = (dark * 100) / (size * size);
    score += Math.floor(Math.abs(pct - 50) / 5) * 10;
    return score;
  }

  function encodeMatrix(text) {
    const bytes = utf8Bytes(String(text || ""));
    const version = pickVersion(bytes.length);
    const codewords = buildCodewords(bytes, version);
    const { size, mod: baseMod, isFunc } = createMatrix(version);
    placeData(size, baseMod, isFunc, codewords);

    let bestMask = 0;
    let bestScore = Infinity;
    let bestMod = null;

    for (let m = 0; m < 8; m++) {
      const trial = baseMod.map((row) => Uint8Array.from(row));
      for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++) {
          if (!isFunc[r][c] && maskBit(m, r, c)) trial[r][c] ^= 1;
        }
      }
      drawFormat(size, trial, m);
      const sc = penaltyScore(size, trial);
      if (sc < bestScore) {
        bestScore = sc;
        bestMask = m;
        bestMod = trial;
      }
    }
    return { size, version, mask: bestMask, modules: bestMod };
  }

  function toSvg(text, { size = 200, margin = 4, fg = "#2a1214", bg = "#ffffff" } = {}) {
    const qr = encodeMatrix(text);
    const total = qr.size + margin * 2;
    const paths = [];
    for (let r = 0; r < qr.size; r++) {
      for (let c = 0; c < qr.size; c++) {
        if (qr.modules[r][c]) {
          paths.push(`M${c + margin},${r + margin}h1v1h-1z`);
        }
      }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${size}" height="${size}" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="${bg}"/><path d="${paths.join("")}" fill="${fg}"/></svg>`;
  }

  function toDataUrl(text, { size = 280, margin = 4, fg = "#2a1214", bg = "#ffffff" } = {}) {
    const qr = encodeMatrix(text);
    const total = qr.size + margin * 2;
    const scale = Math.max(2, Math.floor(size / total));
    const dim = total * scale;
    const canvas = document.createElement("canvas");
    canvas.width = dim;
    canvas.height = dim;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, dim, dim);
    ctx.fillStyle = fg;
    for (let r = 0; r < qr.size; r++) {
      for (let c = 0; c < qr.size; c++) {
        if (qr.modules[r][c]) {
          ctx.fillRect((c + margin) * scale, (r + margin) * scale, scale, scale);
        }
      }
    }
    return canvas.toDataURL("image/png");
  }

  const api = { encodeMatrix, toSvg, toDataUrl };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  global.TutorQR = api;
})(typeof window !== "undefined" ? window : globalThis);
