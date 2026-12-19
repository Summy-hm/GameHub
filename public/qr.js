/* 极简二维码生成器（byte 模式，ECC M，版本 1-10，固定掩码 0）
   用法：QRCode.make('https://…') -> { size, rows: [ '1010…', … ] }
   仅供本站扫码授权使用，不依赖任何外部库。 */
(function (global) {
  'use strict';

  const EXP = new Uint8Array(512);
  const LOG = new Uint8Array(256);
  (function () {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      EXP[i] = x;
      LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
  })();

  const mul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);

  function genPoly(n) {
    let p = [1];
    for (let i = 0; i < n; i++) {
      const q = p.concat([0]);
      for (let j = 0; j < p.length; j++) q[j + 1] ^= mul(p[j], EXP[i]);
      p = q;
    }
    return p;
  }

  /* 每个版本的 [每块纠错码字数, [块数, 每块数据码字数], [块数, 每块数据码字数]] —— ECC M */
  const BLOCKS_M = {
    1: [10, [1, 16], [0, 0]],
    2: [16, [1, 28], [0, 0]],
    3: [26, [1, 44], [0, 0]],
    4: [18, [2, 32], [0, 0]],
    5: [24, [2, 43], [0, 0]],
    6: [16, [4, 27], [0, 0]],
    7: [18, [4, 31], [0, 0]],
    8: [22, [2, 38], [2, 39]],
    9: [22, [3, 36], [2, 37]],
    10: [26, [4, 43], [1, 44]]
  };

  const ALIGN = {
    1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30],
    6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50]
  };

  function bchFormat(data) {
    let d = data << 10;
    for (let i = 4; i >= 0; i--) {
      if ((d >> (i + 10)) & 1) d ^= 0x537 << i;
    }
    return ((data << 10) | d) ^ 0x5412;
  }

  function bchVersion(v) {
    let d = v << 12;
    for (let i = 5; i >= 0; i--) {
      if ((d >> (i + 12)) & 1) d ^= 0x1f25 << i;
    }
    return (v << 12) | d;
  }

  function utf8Bytes(str) {
    if (typeof TextEncoder !== 'undefined') return Array.from(new TextEncoder().encode(str));
    const out = [];
    for (const ch of unescape(encodeURIComponent(str))) out.push(ch.charCodeAt(0));
    return out;
  }

  function pickVersion(len) {
    for (let v = 1; v <= 10; v++) {
      const b = BLOCKS_M[v];
      const cap = b[1][0] * b[1][1] + b[2][0] * b[2][1];
      if (len + 2 <= cap) return v; // mode(4bit) + 长度(8bit) = 2 字节
    }
    throw new Error('内容太长，超出二维码容量');
  }

  function buildData(bytes, version) {
    const b = BLOCKS_M[version];
    const totalData = b[1][0] * b[1][1] + b[2][0] * b[2][1];
    const bits = [];
    const push = (val, n) => { for (let i = n - 1; i >= 0; i--) bits.push((val >> i) & 1); };
    push(4, 4);              // byte 模式
    push(bytes.length, 8);   // 版本 1-9 的长度位数；v10 也用 8 位（容量仍够）
    for (const c of bytes) push(c, 8);
    const capBits = totalData * 8;
    for (let i = 0; i < 4 && bits.length < capBits; i++) bits.push(0);
    while (bits.length % 8) bits.push(0);
    const data = [];
    for (let i = 0; i < bits.length; i += 8) {
      let v = 0;
      for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
      data.push(v);
    }
    const pad = [0xec, 0x11];
    let k = 0;
    while (data.length < totalData) data.push(pad[k++ % 2]);
    return data;
  }

  function interleave(data, version) {
    const b = BLOCKS_M[version];
    const ecLen = b[0];
    const gen = genPoly(ecLen);
    const groups = [];
    let pos = 0;
    for (const [count, size] of [b[1], b[2]]) {
      for (let i = 0; i < count; i++) {
        const chunk = data.slice(pos, pos + size);
        pos += size;
        groups.push({ data: chunk, ec: rsEncode(chunk, gen, ecLen) });
      }
    }
    const out = [];
    const maxData = Math.max(...groups.map((g) => g.data.length));
    for (let i = 0; i < maxData; i++) for (const g of groups) if (i < g.data.length) out.push(g.data[i]);
    for (let i = 0; i < ecLen; i++) for (const g of groups) out.push(g.ec[i]);
    return out;
  }

  function rsEncode(data, gen, ecLen) {
    const res = new Array(ecLen).fill(0);
    for (const byte of data) {
      const factor = byte ^ res[0];
      res.shift();
      res.push(0);
      if (factor !== 0) for (let i = 0; i < ecLen; i++) res[i] ^= mul(gen[i + 1], factor);
    }
    return res;
  }

  function makeMatrix(version) {
    const size = version * 4 + 17;
    const m = [];
    const fn = [];
    for (let i = 0; i < size; i++) { m.push(new Array(size).fill(false)); fn.push(new Array(size).fill(false)); }
    const set = (r, c, v) => { m[r][c] = v; fn[r][c] = true; };

    // 定位图形 + 分隔符
    for (const [r0, c0] of [[0, 0], [0, size - 7], [size - 7, 0]]) {
      for (let r = -1; r <= 7; r++) {
        for (let c = -1; c <= 7; c++) {
          const rr = r0 + r, cc = c0 + c;
          if (rr < 0 || cc < 0 || rr >= size || cc >= size) continue;
          const inRing = (r >= 0 && r <= 6 && (c === 0 || c === 6)) || (c >= 0 && c <= 6 && (r === 0 || r === 6));
          const inCore = r >= 2 && r <= 4 && c >= 2 && c <= 4;
          set(rr, cc, inRing || inCore);
        }
      }
    }
    // 时序图形
    for (let i = 8; i < size - 8; i++) {
      set(6, i, i % 2 === 0);
      set(i, 6, i % 2 === 0);
    }
    // 校正图形
    const pos = ALIGN[version];
    for (const r of pos) {
      for (const c of pos) {
        if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue;
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) {
            set(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
          }
        }
      }
    }
    // 预留格式信息区
    for (let i = 0; i < 9; i++) {
      if (i !== 6) { fn[8][i] = true; fn[i][8] = true; }
    }
    fn[8][6] = true; fn[6][8] = true;
    for (let i = 0; i < 8; i++) { fn[8][size - 1 - i] = true; fn[size - 1 - i][8] = true; }
    fn[size - 8][8] = true;
    // 版本信息（v7+）
    if (version >= 7) {
      for (let i = 0; i < 18; i++) {
        const bit = ((bchVersion(version) >> i) & 1) === 1;
        m[Math.floor(i / 3)][size - 11 + (i % 3)] = bit;
        fn[Math.floor(i / 3)][size - 11 + (i % 3)] = true;
        m[size - 11 + (i % 3)][Math.floor(i / 3)] = bit;
        fn[size - 11 + (i % 3)][Math.floor(i / 3)] = true;
      }
    }
    return { size, m, fn };
  }

  function placeData(mat, codewords) {
    const { size, m, fn } = mat;
    const bits = [];
    for (const w of codewords) for (let i = 7; i >= 0; i--) bits.push((w >> i) & 1);
    let idx = 0;
    let upward = true;
    for (let col = size - 1; col > 0; col -= 2) {
      if (col === 6) col--;
      for (let n = 0; n < size; n++) {
        const row = upward ? size - 1 - n : n;
        for (const c of [col, col - 1]) {
          if (fn[row][c]) continue;
          let bit = idx < bits.length ? bits[idx] : 0;
          idx++;
          if ((row + c) % 2 === 0) bit ^= 1; // 掩码 0
          m[row][c] = bit === 1;
        }
      }
      upward = !upward;
    }
  }

  function writeFormat(mat, version) {
    const { size, m } = mat;
    const bits = bchFormat((0 << 3) | 0); // ECC M = 00，掩码 0
    for (let i = 0; i < 15; i++) {
      const mod = ((bits >> i) & 1) === 1;
      if (i < 6) m[i][8] = mod;
      else if (i < 8) m[i + 1][8] = mod;
      else m[size - 15 + i][8] = mod;

      if (i < 8) m[8][size - i - 1] = mod;
      else if (i < 9) m[8][15 - i] = mod;
      else m[8][15 - i - 1] = mod;
    }
    m[size - 8][8] = true;
  }

  function make(text) {
    const bytes = utf8Bytes(String(text));
    const version = pickVersion(bytes.length);
    const data = buildData(bytes, version);
    const codewords = interleave(data, version);
    const mat = makeMatrix(version);
    placeData(mat, codewords);
    writeFormat(mat, version);
    const rows = mat.m.map((r) => r.map((v) => (v ? '1' : '0')).join(''));
    return { version, size: mat.size, rows };
  }

  function svg(text, opts) {
    const o = opts || {};
    const quiet = o.quiet == null ? 4 : o.quiet;
    const { rows, size } = make(text);
    const dim = size + quiet * 2;
    let path = '';
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (rows[r][c] === '1') path += 'M' + (c + quiet) + ' ' + (r + quiet) + 'h1v1h-1z';
      }
    }
    return '<svg xmlns="http://www.w3.org/2000/svg" width="' + (o.width || dim * 4) + '" height="' + (o.width || dim * 4) +
      '" viewBox="0 0 ' + dim + ' ' + dim + '" shape-rendering="crispEdges">' +
      '<rect width="100%" height="100%" fill="' + (o.bg || '#fff') + '"/>' +
      '<path d="' + path + '" fill="' + (o.fg || '#000') + '"/></svg>';
  }

  const QR = { make, svg };
  if (typeof module !== 'undefined' && module.exports) module.exports = QR;
  global.QRCode = QR;
})(typeof window !== 'undefined' ? window : globalThis);
