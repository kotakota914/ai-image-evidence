// CBOR を読む最小限のデコーダー。
// CBOR は「JSON と同じようなデータを、文字ではなく小さなバイト列で表す形式」で、
// 画像の来歴データ(C2PA)の中身はこの形式で書かれている。
//
// 画像ファイルは信用できない入力なので、壊れたデータや意地悪なデータでも
// 無限に深く潜ったり巨大な配列を作ったりしないよう、上限を設けている。

const MAX_DEPTH = 64;
const BREAK = Symbol('break'); // 「長さ不定」のデータの終わりを示す目印
const utf8 = new TextDecoder('utf-8');

export function decodeCbor(bytes) {
  const state = {
    bytes,
    view: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    pos: 0,
    depth: 0,
  };
  const value = readItem(state);
  if (value === BREAK) throw new Error('CBOR: unexpected break');
  return value;
}

// あと n バイト読めるかを確かめる。足りなければ途中で切れたデータとして扱う。
function need(s, n) {
  if (n < 0 || s.pos + n > s.bytes.length) throw new Error('CBOR: truncated');
}

// 先頭バイトの下位5ビット(info)から、続く「数」を読む。長さや整数の値に使われる。
function readArgument(s, info) {
  if (info < 24) return info;
  if (info === 24) {
    need(s, 1);
    return s.bytes[s.pos++];
  }
  if (info === 25) {
    need(s, 2);
    const v = s.view.getUint16(s.pos);
    s.pos += 2;
    return v;
  }
  if (info === 26) {
    need(s, 4);
    const v = s.view.getUint32(s.pos);
    s.pos += 4;
    return v;
  }
  if (info === 27) {
    need(s, 8);
    const v = Number(s.view.getBigUint64(s.pos));
    s.pos += 8;
    return v;
  }
  if (info === 31) return -1; // 長さ不定
  throw new Error('CBOR: bad additional info');
}

function readItem(s) {
  if (++s.depth > MAX_DEPTH) throw new Error('CBOR: nested too deep');
  try {
    need(s, 1);
    const first = s.bytes[s.pos++];
    const major = first >> 5; // 上位3ビット = データの種類
    const info = first & 31;
    if (major === 7) return readSimple(s, info);

    const arg = readArgument(s, info);
    switch (major) {
      case 0: // 0 以上の整数
        if (arg < 0) throw new Error('CBOR: bad integer');
        return arg;
      case 1: // 負の整数
        if (arg < 0) throw new Error('CBOR: bad integer');
        return -1 - arg;
      case 2: // バイト列
        return readString(s, arg, false);
      case 3: // 文字列
        return readString(s, arg, true);
      case 4: // 配列
        return readArray(s, arg);
      case 5: // マップ(キーと値の組)
        return readMap(s, arg);
      default: // 6 = タグ(「次の値は日時」などの注釈)。注釈は捨てて中身だけ返す
        if (arg < 0) throw new Error('CBOR: bad tag');
        return readValue(s);
    }
  } finally {
    s.depth--;
  }
}

// BREAK ではない、ふつうの値を1つ読む。
function readValue(s) {
  const value = readItem(s);
  if (value === BREAK) throw new Error('CBOR: unexpected break');
  return value;
}

function readString(s, length, asText) {
  if (length >= 0) {
    need(s, length);
    const part = s.bytes.subarray(s.pos, s.pos + length);
    s.pos += length;
    return asText ? utf8.decode(part) : part;
  }
  // 長さ不定: BREAK が来るまで小分けの文字列/バイト列が続く
  const parts = [];
  for (;;) {
    const item = readItem(s);
    if (item === BREAK) break;
    parts.push(item);
  }
  if (asText) return parts.join('');
  const chunks = parts.filter((p) => p instanceof Uint8Array);
  const joined = new Uint8Array(chunks.reduce((sum, p) => sum + p.length, 0));
  let offset = 0;
  for (const p of chunks) {
    joined.set(p, offset);
    offset += p.length;
  }
  return joined;
}

function readArray(s, length) {
  const items = [];
  if (length < 0) {
    for (;;) {
      const item = readItem(s);
      if (item === BREAK) return items;
      items.push(item);
    }
  }
  // 1要素は最低1バイト使うので、残りバイト数より多い要素数はあり得ない
  if (length > s.bytes.length - s.pos) throw new Error('CBOR: array too long');
  for (let i = 0; i < length; i++) items.push(readValue(s));
  return items;
}

function readMap(s, length) {
  // Object.create(null) で作ると、"__proto__" のようなキーが来ても安全に普通の項目として入る
  const map = Object.create(null);
  const put = (key, value) => {
    map[typeof key === 'string' ? key : String(key)] = value;
  };
  if (length < 0) {
    for (;;) {
      const key = readItem(s);
      if (key === BREAK) return map;
      put(key, readValue(s));
    }
  }
  if (length * 2 > s.bytes.length - s.pos) throw new Error('CBOR: map too long');
  for (let i = 0; i < length; i++) {
    const key = readValue(s);
    put(key, readValue(s));
  }
  return map;
}

// 種類7: true / false / null / 小数 など
function readSimple(s, info) {
  if (info === 20) return false;
  if (info === 21) return true;
  if (info === 22) return null;
  if (info === 23) return undefined;
  if (info === 24) {
    need(s, 1);
    s.pos++;
    return undefined;
  }
  if (info === 25) {
    need(s, 2);
    const v = halfToNumber(s.view.getUint16(s.pos));
    s.pos += 2;
    return v;
  }
  if (info === 26) {
    need(s, 4);
    const v = s.view.getFloat32(s.pos);
    s.pos += 4;
    return v;
  }
  if (info === 27) {
    need(s, 8);
    const v = s.view.getFloat64(s.pos);
    s.pos += 8;
    return v;
  }
  if (info === 31) return BREAK;
  if (info < 20) return undefined; // 未割り当ての単純値
  throw new Error('CBOR: bad simple value');
}

// 16ビットの小数(半精度)を普通の数に直す
function halfToNumber(half) {
  const sign = half & 0x8000 ? -1 : 1;
  const exponent = (half >> 10) & 0x1f;
  const fraction = half & 0x3ff;
  if (exponent === 0) return sign * fraction * 2 ** -24;
  if (exponent === 31) return fraction ? NaN : sign * Infinity;
  return sign * (1 + fraction / 1024) * 2 ** (exponent - 15);
}
