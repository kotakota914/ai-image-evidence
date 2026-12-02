// テスト用の画像データを、プログラムで1バイトずつ組み立てるための道具。
// 本物の画像ファイルをリポジトリに置かずに、いろいろな埋め込み情報の組み合わせを試せる。
import zlib from 'node:zlib';

const encoder = new TextEncoder();

// 文字列・数値の配列・バイト列を、1本のバイト列につなげる
export function bytesOf(...parts) {
  const arrays = parts.map((part) => {
    if (typeof part === 'string') return Uint8Array.from(part, (ch) => ch.charCodeAt(0) & 0xff);
    return part instanceof Uint8Array ? part : Uint8Array.from(part);
  });
  const joined = new Uint8Array(arrays.reduce((sum, a) => sum + a.length, 0));
  let offset = 0;
  for (const a of arrays) {
    joined.set(a, offset);
    offset += a.length;
  }
  return joined;
}

export const utf8Bytes = (text) => encoder.encode(text);
const u16be = (n) => [(n >> 8) & 0xff, n & 0xff];
const u32be = (n) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const u16le = (n) => u16be(n).reverse();
const u32le = (n) => u32be(n).reverse();

// ---- PNG ------------------------------------------------------------------
export function pngChunk(type, data = []) {
  const body = bytesOf(type, data);
  return bytesOf(u32be(body.length - 4), body, u32be(zlib.crc32(body)));
}

// 1x1 ピクセルの、実際に表示できる PNG。chunks に渡した区画が絵のデータの前に入る
export function png(...chunks) {
  const header = pngChunk('IHDR', [...u32be(1), ...u32be(1), 8, 6, 0, 0, 0]);
  const pixels = pngChunk('IDAT', zlib.deflateSync(Buffer.from([0, 40, 90, 200, 255])));
  return bytesOf('\x89PNG\r\n\x1a\n', header, ...chunks, pixels, pngChunk('IEND'));
}

export const tEXt = (key, text) => pngChunk('tEXt', bytesOf(key, [0], text));
export const zTXt = (key, text) =>
  pngChunk('zTXt', bytesOf(key, [0, 0], zlib.deflateSync(Buffer.from(text, 'latin1'))));
export const iTXt = (key, text, { compressed = false } = {}) =>
  pngChunk(
    'iTXt',
    bytesOf(key, [0, compressed ? 1 : 0, 0, 0, 0], compressed ? zlib.deflateSync(Buffer.from(text, 'utf8')) : utf8Bytes(text))
  );

// ---- JPEG -----------------------------------------------------------------
export const jpegSegment = (marker, data) => bytesOf([0xff, marker], u16be(data.length + 2), data);

// 付加情報のあとに「絵のデータの開始(SOS)」と「終わり(EOI)」だけを置いた、最小限の JPEG
export const jpeg = (...segments) => bytesOf([0xff, 0xd8], ...segments, [0xff, 0xda, 0x00, 0x02, 0xff, 0xd9]);

export const app1Exif = (tiffBytes) => jpegSegment(0xe1, bytesOf('Exif\0\0', tiffBytes));
export const app1Xmp = (xml) => jpegSegment(0xe1, bytesOf('http://ns.adobe.com/xap/1.0/\0', utf8Bytes(xml)));

// 来歴データを APP11 セグメントに分割して入れる。maxPayload を小さくすると分割を試せる
export function app11Jumbf(jumbfBytes, { maxPayload = 60000, boxInstance = 1 } = {}) {
  const header = jumbfBytes.subarray(0, 8); // 箱の長さ + 種類。全セグメントで繰り返す
  const payload = jumbfBytes.subarray(8);
  const segments = [];
  for (let offset = 0, sequence = 1; offset < payload.length || sequence === 1; offset += maxPayload, sequence++) {
    const piece = payload.subarray(offset, offset + maxPayload);
    segments.push(jpegSegment(0xeb, bytesOf('JP', u16be(boxInstance), u32be(sequence), header, piece)));
  }
  return segments;
}

// ---- WebP -----------------------------------------------------------------
export const riffChunk = (type, data) => bytesOf(type, u32le(data.length), data, data.length % 2 ? [0] : []);
export function webp(...chunks) {
  const body = bytesOf('WEBP', ...chunks);
  return bytesOf('RIFF', u32le(body.length), body);
}

// ---- EXIF (TIFF) ----------------------------------------------------------
export const ASCII = 2;
export const LONG = 4;
export const UNDEFINED = 7;
export const asciiValue = (text) => bytesOf(text, [0]);

// entries は [タグ番号, 型, 値のバイト列] の配列。exif を渡すと追加情報の表も作る
export function tiff({ ifd0 = [], exif = null, bigEndian = false } = {}) {
  const u16 = bigEndian ? u16be : u16le;
  const u32 = bigEndian ? u32be : u32le;
  const blockLength = (entries) =>
    2 + entries.length * 12 + 4 + entries.reduce((sum, [, , value]) => sum + (value.length > 4 ? value.length : 0), 0);

  const buildTable = (entries, base) => {
    let dataOffset = base + 2 + entries.length * 12 + 4;
    const table = [...u16(entries.length)];
    const extra = [];
    for (const [tag, type, value] of entries) {
      const count = type === LONG ? value.length / 4 : value.length;
      table.push(...u16(tag), ...u16(type), ...u32(count));
      if (value.length <= 4) {
        table.push(...value, ...new Array(4 - value.length).fill(0));
      } else {
        table.push(...u32(dataOffset));
        extra.push(...value);
        dataOffset += value.length;
      }
    }
    table.push(...u32(0));
    return bytesOf(table, extra);
  };

  const first = [...ifd0];
  if (exif) first.push([0x8769, LONG, bytesOf(u32(0))]);
  const exifOffset = 8 + blockLength(first);
  if (exif) first[first.length - 1][2] = bytesOf(u32(exifOffset));
  return bytesOf(
    bigEndian ? 'MM' : 'II',
    u16(42),
    u32(8),
    buildTable(first, 8),
    exif ? buildTable(exif, exifOffset) : []
  );
}

// UserComment: 先頭8バイトが文字の種類、そのあとが本文
export function userComment(text, { charset = 'UNICODE', bigEndian = true } = {}) {
  if (charset === 'ASCII') return bytesOf('ASCII\0\0\0', text);
  const units = [];
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    units.push(...(bigEndian ? u16be(code) : u16le(code)));
  }
  return bytesOf('UNICODE\0', units);
}

// ---- CBOR -----------------------------------------------------------------
function cborHead(major, n) {
  if (n < 24) return [(major << 5) | n];
  if (n < 0x100) return [(major << 5) | 24, n];
  if (n < 0x10000) return [(major << 5) | 25, ...u16be(n)];
  return [(major << 5) | 26, ...u32be(n)];
}

export function cbor(value) {
  if (value === null) return Uint8Array.of(0xf6);
  if (value === true) return Uint8Array.of(0xf5);
  if (value === false) return Uint8Array.of(0xf4);
  if (typeof value === 'number') return bytesOf(value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value));
  if (typeof value === 'string') {
    const data = utf8Bytes(value);
    return bytesOf(cborHead(3, data.length), data);
  }
  if (value instanceof Uint8Array) return bytesOf(cborHead(2, value.length), value);
  if (Array.isArray(value)) return bytesOf(cborHead(4, value.length), ...value.map(cbor));
  const entries = Object.entries(value);
  return bytesOf(cborHead(5, entries.length), ...entries.flatMap(([k, v]) => [cbor(k), cbor(v)]));
}

// ---- JUMBF / C2PA ---------------------------------------------------------
export const box = (type, data) => bytesOf(u32be(data.length + 8), type, data);
const description = (label) => box('jumd', bytesOf(new Array(16).fill(0x11), [0x03], utf8Bytes(label), [0]));
export const superbox = (label, ...children) => box('jumb', bytesOf(description(label), ...children));
export const cborBox = (value) => box('cbor', cbor(value));

export const SOURCE_URL = 'http://cv.iptc.org/newscodes/digitalsourcetype/';

// manifests は { claim, actions, label } の配列。最後の要素が「最新の記録」になる
export function c2paStore(...manifests) {
  return superbox(
    'c2pa',
    ...manifests.map(({ claim = {}, actions = null, label = 'urn:uuid:00000000-test', claimLabel = 'c2pa.claim', actionsLabel = 'c2pa.actions' }) =>
      superbox(
        label,
        superbox('c2pa.assertions', ...(actions ? [superbox(actionsLabel, cborBox(actions))] : [])),
        superbox(claimLabel, cborBox(claim)),
        superbox('c2pa.signature', cborBox({ note: 'not a real signature' }))
      )
    )
  );
}
