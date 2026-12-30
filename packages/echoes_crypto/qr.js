/**
 * Minimal zero-dependency QR Code generator (Byte mode, ECC Level L, Versions 1..14)
 * for scannable NIP-46 `nostrconnect://` connection QR codes.
 * Renders directly to an SVG DOM element (no innerHTML).
 */

// GF(256) tables with primitive polynomial 0x11d
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}

function gfMul(a, b) {
  return a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], EXP[i]);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const res = new Uint8Array(ecLen);
  for (const b of data) {
    const factor = b ^ res[0];
    res.copyWithin(0, 1);
    res[ecLen - 1] = 0;
    for (let i = 0; i < ecLen; i++) {
      res[i] ^= gfMul(gen[i + 1], factor);
    }
  }
  return res;
}

// Level L parameters for Versions 1..14:
// [totalCodewords, ecPerBlock, [[numBlocks, dataPerBlock], ...], alignmentPositions]
const VERSION_SPEC_L = [
  null,
  [26, 7, [[1, 19]], []],
  [44, 10, [[1, 34]], [6, 18]],
  [70, 15, [[1, 55]], [6, 22]],
  [100, 20, [[1, 80]], [6, 26]],
  [134, 26, [[1, 108]], [6, 30]],
  [172, 18, [[2, 68]], [6, 34]],
  [196, 20, [[2, 78]], [6, 22, 38]],
  [242, 24, [[2, 97]], [6, 24, 42]],
  [292, 30, [[2, 116]], [6, 26, 46]],
  [346, 18, [[2, 68], [2, 69]], [6, 28, 50]],
  [404, 20, [[4, 81]], [6, 30, 54]],
  [466, 24, [[2, 92], [2, 93]], [6, 32, 58]],
  [532, 26, [[4, 107]], [6, 34, 62]],
  [581, 30, [[3, 115], [1, 116]], [6, 26, 46, 66]],
];

function dataCapacityBytes(version) {
  const [, , groups] = VERSION_SPEC_L[version];
  return groups.reduce((acc, [count, data]) => acc + count * data, 0);
}

function chooseVersion(byteLen) {
  for (let v = 1; v < VERSION_SPEC_L.length; v++) {
    const countBits = v <= 9 ? 8 : 16;
    const neededBits = 4 + countBits + byteLen * 8;
    if (neededBits <= dataCapacityBytes(v) * 8) return v;
  }
  throw new Error('QR payload exceeds supported length');
}

function buildCodewords(bytes, version) {
  const [, ecPerBlock, groups] = VERSION_SPEC_L[version];
  const totalData = dataCapacityBytes(version);
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };

  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);

  const maxBits = totalData * 8;
  const term = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < term; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const data = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    data.push(b);
  }
  const padBytes = [0xec, 0x11];
  let pi = 0;
  while (data.length < totalData) {
    data.push(padBytes[pi++ & 1]);
  }

  // Split into blocks & compute Reed-Solomon EC
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (const [count, size] of groups) {
    for (let b = 0; b < count; b++) {
      const slice = data.slice(offset, offset + size);
      offset += size;
      dataBlocks.push(slice);
      ecBlocks.push(rsRemainder(slice, ecPerBlock));
    }
  }

  const out = [];
  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) if (i < blk.length) out.push(blk[i]);
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const blk of ecBlocks) out.push(blk[i]);
  }
  return out;
}

function formatBitsL(mask) {
  // ECC level L = 01
  const data = (0b01 << 3) | mask;
  let rem = data << 10;
  for (let i = 4; i >= 0; i--) {
    if ((rem >>> (i + 10)) & 1) rem ^= 0x537 << i;
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function versionBits(version) {
  let rem = version << 12;
  for (let i = 5; i >= 0; i--) {
    if ((rem >>> (i + 12)) & 1) rem ^= 0x1f25 << i;
  }
  return (version << 12) | rem;
}

export function generateQrMatrix(text) {
  const bytes = new TextEncoder().encode(String(text));
  const version = chooseVersion(bytes.length);
  const size = version * 4 + 17;
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

  const setFunc = (r, c, dark) => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      modules[r][c] = dark ? 1 : 0;
      isFunc[r][c] = 1;
    }
  };

  // Finder patterns + separators
  const drawFinder = (r0, c0) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr;
        const c = c0 + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        const dark = dist !== 2 && dist !== 4;
        setFunc(r, c, dark);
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
  const alignPos = VERSION_SPEC_L[version][3];
  const last = alignPos[alignPos.length - 1];
  for (const r of alignPos) {
    for (const c of alignPos) {
      // Only the three finder corners are left out. From version 7 on, some patterns lie on
      // the timing lines and must still be drawn, or no reader can decode the code.
      if ((r === 6 && (c === 6 || c === last)) || (r === last && c === 6)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunc(r + dr, c + dc, dist !== 1);
        }
      }
    }
  }

  // Reserve format & version info
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, size - 1 - i, false);
    if (i < 7) setFunc(size - 1 - i, 8, false);
  }
  setFunc(size - 8, 8, true); // Dark module

  if (version >= 7) {
    const vb = versionBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = ((vb >>> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  // Place data bits in zigzag
  const codewords = buildCodewords(bytes, version);
  let bitIdx = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (isFunc[r][c]) continue;
        let dark = false;
        if (bitIdx < codewords.length * 8) {
          dark = ((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) === 1;
        }
        bitIdx++;
        // Apply mask 0: (r + c) % 2 === 0
        if ((r + c) % 2 === 0) dark = !dark;
        modules[r][c] = dark ? 1 : 0;
      }
    }
    upward = !upward;
  }

  // Write format info for mask 0
  const fb = formatBitsL(0);
  const fbit = (i) => ((fb >>> i) & 1) === 1;
  for (let i = 0; i <= 5; i++) modules[8][i] = fbit(14 - i) ? 1 : 0;
  modules[8][7] = fbit(8) ? 1 : 0;
  modules[8][8] = fbit(7) ? 1 : 0;
  modules[7][8] = fbit(6) ? 1 : 0;
  for (let i = 9; i < 15; i++) modules[14 - i][8] = fbit(14 - i) ? 1 : 0;
  for (let i = 0; i < 8; i++) modules[8][size - 1 - i] = fbit(i) ? 1 : 0;
  for (let i = 0; i < 7; i++) modules[size - 1 - i][8] = fbit(14 - i) ? 1 : 0;

  return modules;
}

export function createQrSvgElement(text, { sizePx = 220, darkColor = '#1C1233', lightColor = '#FCF8F0', quietZone = 3 } = {}) {
  const matrix = generateQrMatrix(text);
  const n = matrix.length;
  const total = n + quietZone * 2;
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${total} ${total}`);
  svg.setAttribute('width', String(sizePx));
  svg.setAttribute('height', String(sizePx));
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'NIP-46 connection QR code');

  const bg = document.createElementNS(ns, 'rect');
  bg.setAttribute('width', String(total));
  bg.setAttribute('height', String(total));
  bg.setAttribute('fill', lightColor);
  bg.setAttribute('rx', '1');
  svg.appendChild(bg);

  const parts = [];
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (matrix[r][c]) {
        parts.push(`M${c + quietZone},${r + quietZone}h1v1h-1z`);
      }
    }
  }
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', parts.join(''));
  path.setAttribute('fill', darkColor);
  svg.appendChild(path);
  return svg;
}
