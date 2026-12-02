// 画像ファイル(PNG / JPEG / WebP)を「区画」に分け、
// その中の埋め込み情報(テキスト、EXIF、XMP、来歴データ)を取り出す部品。
// 画素(絵そのもの)は一切見ない。見るのはファイルに書き込まれた付加情報だけ。

const latin1Decoder = new TextDecoder('latin1');
const utf8Decoder = new TextDecoder('utf-8');

const MAX_TEXT_BYTES = 2 * 1024 * 1024; // 1つのテキストとして読む上限
const MAX_INFLATED_BYTES = 8 * 1024 * 1024; // 圧縮を解いたあとの上限(解凍爆弾よけ)

export const latin1 = (bytes) => latin1Decoder.decode(bytes);
export const utf8 = (bytes) => utf8Decoder.decode(bytes);

function startsWith(bytes, text, offset = 0) {
  if (offset + text.length > bytes.length) return false;
  for (let i = 0; i < text.length; i++) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

const viewOf = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

// ---------------------------------------------------------------------------
// ファイルの種類を、先頭の決まったバイト列(マジックナンバー)から判定する
// ---------------------------------------------------------------------------
export function detectFormat(bytes) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && startsWith(bytes, 'PNG\r\n\x1a\n', 1)) return 'png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (bytes.length >= 12 && startsWith(bytes, 'RIFF') && startsWith(bytes, 'WEBP', 8)) return 'webp';
  if (startsWith(bytes, 'GIF8')) return 'gif';
  if (bytes.length >= 12 && startsWith(bytes, 'ftyp', 4)) return 'bmff'; // AVIF / HEIC など
  return 'unknown';
}

// ---------------------------------------------------------------------------
// PNG: 「長さ(4) + 種類(4) + 中身 + 検査値(4)」という区画(チャンク)の並び
// ---------------------------------------------------------------------------
export function readPngChunks(bytes) {
  const view = viewOf(bytes);
  const chunks = [];
  let pos = 8;
  while (pos + 12 <= bytes.length) {
    const length = view.getUint32(pos);
    const type = latin1(bytes.subarray(pos + 4, pos + 8));
    const end = pos + 8 + length;
    if (end + 4 > bytes.length) break; // 途中で切れている
    chunks.push({ type, data: bytes.subarray(pos + 8, end) });
    if (type === 'IEND') break;
    pos = end + 4;
  }
  return chunks;
}

// PNG のテキスト区画(tEXt / zTXt / iTXt)を { key, text } に直す。読めなければ null。
export async function readPngText(chunk) {
  const data = chunk.data;
  const keyEnd = data.indexOf(0);
  if (keyEnd <= 0) return null;
  const key = latin1(data.subarray(0, keyEnd));

  if (chunk.type === 'tEXt') {
    return { key, text: decodeText(data.subarray(keyEnd + 1), latin1) };
  }
  if (chunk.type === 'zTXt') {
    // key \0 圧縮方式(1) 圧縮されたテキスト
    const inflated = await inflate(data.subarray(keyEnd + 2));
    return { key, text: decodeText(inflated, latin1) };
  }
  if (chunk.type === 'iTXt') {
    // key \0 圧縮フラグ(1) 圧縮方式(1) 言語 \0 翻訳されたkey \0 テキスト(UTF-8)
    const compressed = data[keyEnd + 1] === 1;
    const languageEnd = data.indexOf(0, keyEnd + 3);
    if (languageEnd < 0) return null;
    const translatedEnd = data.indexOf(0, languageEnd + 1);
    if (translatedEnd < 0) return null;
    let body = data.subarray(translatedEnd + 1);
    if (compressed) body = await inflate(body);
    return { key, text: decodeText(body, utf8) };
  }
  return null;
}

function decodeText(bytes, decode) {
  return decode(bytes.length > MAX_TEXT_BYTES ? bytes.subarray(0, MAX_TEXT_BYTES) : bytes);
}

// zlib 形式の圧縮を解く。ブラウザにも Node.js にも最初から入っている機能を使う。
export async function inflate(data, maxBytes = MAX_INFLATED_BYTES) {
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate'));
  const reader = stream.getReader();
  const parts = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error('decompressed data is too large');
    }
    parts.push(value);
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
}

// ---------------------------------------------------------------------------
// JPEG: 「FF + 種類(1) + 長さ(2) + 中身」という区画(セグメント)の並び。
// 付加情報は絵のデータ(SOS)より前にあるので、SOS に着いたら読むのをやめる。
// ---------------------------------------------------------------------------
export function readJpegSegments(bytes) {
  const view = viewOf(bytes);
  const segments = [];
  let pos = 2;
  while (pos + 4 <= bytes.length) {
    if (bytes[pos] !== 0xff) break;
    const marker = bytes[pos + 1];
    if (marker === 0xff) {
      pos++; // 詰め物の FF
      continue;
    }
    if (marker === 0xda || marker === 0xd9) break; // 絵のデータの開始 / ファイルの終わり
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      pos += 2; // 長さを持たない種類
      continue;
    }
    const length = view.getUint16(pos + 2);
    if (length < 2 || pos + 2 + length > bytes.length) break;
    segments.push({ marker, data: bytes.subarray(pos + 4, pos + 2 + length) });
    pos += 2 + length;
  }
  return segments;
}

export const JPEG_APP1 = 0xe1;
export const JPEG_APP11 = 0xeb;
const EXIF_HEADER = 'Exif\0\0';
const XMP_HEADER = 'http://ns.adobe.com/xap/1.0/\0';

// APP1 セグメントが EXIF なら、その中身(TIFF 形式)を返す
export function exifFromApp1(data) {
  return startsWith(data, EXIF_HEADER) ? data.subarray(EXIF_HEADER.length) : null;
}

// APP1 セグメントが XMP なら、その中身(XML の文字列)を返す
export function xmpFromApp1(data) {
  return startsWith(data, XMP_HEADER) ? decodeText(data.subarray(XMP_HEADER.length), utf8) : null;
}

// JPEG では、来歴データ(JUMBF)が APP11 セグメントに入る。1セグメントは 64KB までなので、
// 大きいデータは複数のセグメントに分割されている。番号順につなぎ直して元の1本に戻す。
//   各セグメント: "JP"(2) 箱の番号(2) 連番(4) 箱の長さ(4) 箱の種類(4) 中身...
//   2つ目以降のセグメントにも「箱の長さ + 種類」が繰り返し入るので、そこは読み飛ばす。
export function jumbfFromJpegSegments(segments) {
  const groups = new Map();
  for (const { marker, data } of segments) {
    if (marker !== JPEG_APP11 || data.length < 16 || !startsWith(data, 'JP')) continue;
    const view = viewOf(data);
    const boxInstance = view.getUint16(2);
    const sequence = view.getUint32(4);
    const headerLength = view.getUint32(8) === 1 ? 16 : 8; // 長さ欄が 1 のときは 64ビットの長さが続く
    if (latin1(data.subarray(12, 16)) !== 'jumb') continue;
    if (!groups.has(boxInstance)) groups.set(boxInstance, []);
    groups.get(boxInstance).push({ sequence, data, headerLength });
  }

  const results = [];
  for (const parts of groups.values()) {
    parts.sort((a, b) => a.sequence - b.sequence);
    const pieces = parts.map((part, index) =>
      part.data.subarray(index === 0 ? 8 : 8 + part.headerLength)
    );
    const joined = new Uint8Array(pieces.reduce((sum, p) => sum + p.length, 0));
    let offset = 0;
    for (const piece of pieces) {
      joined.set(piece, offset);
      offset += piece.length;
    }
    results.push(joined);
  }
  return results;
}

// ---------------------------------------------------------------------------
// WebP: 「種類(4) + 長さ(4, リトルエンディアン) + 中身」という区画の並び(RIFF 形式)
// ---------------------------------------------------------------------------
export function readRiffChunks(bytes) {
  const view = viewOf(bytes);
  const chunks = [];
  let pos = 12;
  while (pos + 8 <= bytes.length) {
    const type = latin1(bytes.subarray(pos, pos + 4));
    const length = view.getUint32(pos + 4, true);
    const end = pos + 8 + length;
    if (end > bytes.length) break;
    chunks.push({ type, data: bytes.subarray(pos + 8, end) });
    pos = end + (length % 2); // 長さが奇数のときは1バイトの詰め物が入る
  }
  return chunks;
}

// ---------------------------------------------------------------------------
// EXIF(TIFF 形式): カメラや編集ソフトが書き込む情報。必要な項目だけ読む。
// ---------------------------------------------------------------------------
const TAG_IMAGE_DESCRIPTION = 0x010e;
const TAG_MAKE = 0x010f;
const TAG_MODEL = 0x0110;
const TAG_SOFTWARE = 0x0131;
const TAG_EXIF_IFD = 0x8769; // 追加情報の表への案内
const TAG_USER_COMMENT = 0x9286;
const MAX_IFD_ENTRIES = 512;

export function readExif(tiff) {
  // 画像編集ライブラリによっては先頭に "Exif\0\0" を付けたまま保存するので、あれば外す
  if (startsWith(tiff, EXIF_HEADER)) tiff = tiff.subarray(EXIF_HEADER.length);
  const result = {};
  if (tiff.length < 8) return result;

  const littleEndian = startsWith(tiff, 'II');
  if (!littleEndian && !startsWith(tiff, 'MM')) return result;
  const view = viewOf(tiff);
  if (view.getUint16(2, littleEndian) !== 42) return result;

  const readTable = (offset, handlers) => {
    if (offset < 8 || offset + 2 > tiff.length) return;
    const count = Math.min(view.getUint16(offset, littleEndian), MAX_IFD_ENTRIES);
    for (let i = 0; i < count; i++) {
      const entry = offset + 2 + i * 12;
      if (entry + 12 > tiff.length) return;
      const tag = view.getUint16(entry, littleEndian);
      const handler = handlers[tag];
      if (!handler) continue;
      const type = view.getUint16(entry + 2, littleEndian);
      const valueCount = view.getUint32(entry + 4, littleEndian);
      // 値が4バイト以内ならその場に、収まらなければ別の場所にあり、その位置が書かれている
      const unit = type === 3 ? 2 : type === 4 ? 4 : 1;
      const size = valueCount * unit;
      const start = size <= 4 ? entry + 8 : view.getUint32(entry + 8, littleEndian);
      if (start + size > tiff.length || size > MAX_TEXT_BYTES) continue;
      handler({ type, start, size, bytes: tiff.subarray(start, start + size) });
    }
  };

  const text = (value) => latin1(value.bytes).replace(/\0+$/, '').trim();
  let exifTable = 0;
  readTable(view.getUint32(4, littleEndian), {
    [TAG_IMAGE_DESCRIPTION]: (v) => (result.imageDescription = text(v)),
    [TAG_MAKE]: (v) => (result.make = text(v)),
    [TAG_MODEL]: (v) => (result.model = text(v)),
    [TAG_SOFTWARE]: (v) => (result.software = text(v)),
    [TAG_EXIF_IFD]: (v) => (exifTable = view.getUint32(v.start, littleEndian)),
  });
  if (exifTable) {
    readTable(exifTable, {
      [TAG_USER_COMMENT]: (v) => (result.userComment = decodeUserComment(v.bytes, littleEndian)),
    });
  }
  for (const key of Object.keys(result)) if (!result[key]) delete result[key];
  return result;
}

// UserComment は、先頭8バイトに文字の種類("ASCII" / "UNICODE" など)が書かれている
function decodeUserComment(bytes, littleEndian) {
  if (bytes.length <= 8) return '';
  const body = bytes.subarray(8);
  let text;
  if (startsWith(bytes, 'UNICODE')) {
    // 規格上は TIFF と同じ並び順だが、逆順で書くソフトもある。両方試して読めるほうを採る
    const a = new TextDecoder(littleEndian ? 'utf-16le' : 'utf-16be').decode(body);
    const b = new TextDecoder(littleEndian ? 'utf-16be' : 'utf-16le').decode(body);
    text = readableScore(a) >= readableScore(b) ? a : b;
  } else {
    text = utf8(body);
  }
  return text.replace(/\0+$/, '').trim();
}

// 英数字や空白など「普通に読める文字」の数。文字化けしていないほうを選ぶのに使う
function readableScore(text) {
  let score = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 10 || (code >= 32 && code < 127)) score++;
  }
  return score;
}

// ---------------------------------------------------------------------------
// XMP: XML で書かれた付加情報。必要な3項目だけを取り出す。
// ---------------------------------------------------------------------------
export function readXmp(xml) {
  const result = {
    digitalSourceType: xmpValue(xml, 'DigitalSourceType'),
    creatorTool: xmpValue(xml, 'CreatorTool'),
    credit: xmpValue(xml, 'Credit'),
  };
  for (const key of Object.keys(result)) if (!result[key]) delete result[key];
  return result;
}

// XMP では同じ項目が3通りの書き方をされるので、順に試す
//   1. 属性      ns:Name="値"
//   2. 参照      <ns:Name rdf:resource="値"/>
//   3. 要素      <ns:Name>値</ns:Name>
function xmpValue(xml, name) {
  const patterns = [
    new RegExp(`[\\w-]+:${name}\\s*=\\s*(["'])([^"']*)\\1`),
    new RegExp(`<[\\w-]+:${name}\\b[^>]*?rdf:resource\\s*=\\s*(["'])([^"']*)\\1`),
    new RegExp(`<[\\w-]+:${name}\\b[^>]*>()\\s*([^<]+?)\\s*</`),
  ];
  for (const pattern of patterns) {
    const match = xml.match(pattern);
    if (match && match[2]) return decodeXmlEntities(match[2]).trim();
  }
  return '';
}

function decodeXmlEntities(text) {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}
