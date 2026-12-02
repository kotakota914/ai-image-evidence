// 来歴データ(C2PA / Content Credentials)を読む部品。
//
// C2PA は「この画像を何のソフトがどう作ったか」を画像の中に記録する規格で、
// データは JUMBF という「箱の中に箱が入る」入れ子の形式で保存されている。
//
//   箱(c2pa: 保管庫)
//    └ 箱(マニフェスト: 1回分の記録。最後の1つが最新)
//        ├ 箱(c2pa.claim: 作ったソフトの名前など)
//        └ 箱(c2pa.assertions)
//            └ 箱(c2pa.actions: 「AI で生成した」などの操作の記録)
//
// 注意: ここでは中身を「読む」だけで、電子署名が本物かどうかの検証はしていない。

import { decodeCbor } from './cbor.js';
import { latin1, utf8 } from './formats.js';

const MAX_BOX_DEPTH = 16;
const MAX_ACTIONS = 200;

// バイト列を箱の木に直す。各箱は { type, data, label?, children? }。
export function parseJumbf(bytes) {
  return parseBoxes(bytes, 0, bytes.length, 0);
}

function parseBoxes(bytes, start, end, depth) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const boxes = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = view.getUint32(pos);
    const type = latin1(bytes.subarray(pos + 4, pos + 8));
    let header = 8;
    if (size === 1) {
      // 長さ欄が 1 のときは、続く8バイトに本当の長さが入っている
      if (pos + 16 > end) break;
      size = Number(view.getBigUint64(pos + 8));
      header = 16;
    } else if (size === 0) {
      size = end - pos; // 0 は「最後まで」
    }
    if (size < header || pos + size > end) break;

    const box = { type, data: bytes.subarray(pos + header, pos + size) };
    if (type === 'jumb' && depth < MAX_BOX_DEPTH) {
      box.children = parseBoxes(bytes, pos + header, pos + size, depth + 1);
      const description = box.children.find((child) => child.type === 'jumd');
      box.label = description ? readLabel(description.data) : '';
    }
    boxes.push(box);
    pos += size;
  }
  return boxes;
}

// 説明の箱(jumd): 種類ID(16) + フラグ(1) + 名前(\0 で終わる文字列)
function readLabel(data) {
  if (data.length < 18 || !(data[16] & 0x02)) return '';
  const end = data.indexOf(0, 17);
  return utf8(data.subarray(17, end < 0 ? data.length : end));
}

const isSuperbox = (box) => box.type === 'jumb' && Array.isArray(box.children);
const superboxes = (box) => box.children.filter(isSuperbox);

// 箱の中の CBOR データを読む。壊れていれば null。
function cborContent(box) {
  const content = box.children.find((child) => child.type === 'cbor');
  if (!content) return null;
  try {
    return decodeCbor(content.data);
  } catch {
    return null;
  }
}

const isRecord = (value) => value !== null && typeof value === 'object' && !ArrayBuffer.isView(value);
const asText = (value) => (typeof value === 'string' ? value : '');

// 保管庫を読み、マニフェストの一覧を返す。C2PA のデータでなければ null。
export function readC2pa(jumbfBytes) {
  const store = parseJumbf(jumbfBytes).find((box) => isSuperbox(box) && box.label === 'c2pa');
  if (!store) return null;
  return { manifests: superboxes(store).map(readManifest) };
}

function readManifest(box) {
  const manifest = { label: box.label, generators: [], title: '', actions: [], assertionLabels: [] };
  for (const child of superboxes(box)) {
    if (child.label === 'c2pa.claim' || child.label === 'c2pa.claim.v2') {
      readClaim(cborContent(child), manifest);
    } else if (child.label === 'c2pa.assertions') {
      for (const assertion of superboxes(child)) {
        manifest.assertionLabels.push(assertion.label);
        if (assertion.label.startsWith('c2pa.actions')) {
          readActions(cborContent(assertion), manifest);
        }
      }
    }
  }
  return manifest;
}

// 「名前 + バージョン」の形にそろえる。古い版は文字列、新しい版は { name, version }。
function agentName(value) {
  if (typeof value === 'string') return value;
  if (!isRecord(value)) return '';
  return [asText(value.name), asText(value.version)].filter(Boolean).join(' ');
}

function readClaim(claim, manifest) {
  if (!isRecord(claim)) return;
  // 新しい欄(claim_generator_info)があればそれを使い、なければ古い欄(claim_generator)を使う。
  // 両方に同じ内容が別の書式で入っていることが多いので、片方だけにして重複を避ける
  const info = claim.claim_generator_info;
  const names = (Array.isArray(info) ? info : [info]).map(agentName).filter(Boolean);
  if (names.length === 0) names.push(asText(claim.claim_generator));
  manifest.generators = [...new Set(names.filter(Boolean))];
  manifest.title = asText(claim['dc:title']);
}

function readActions(assertion, manifest) {
  if (!isRecord(assertion)) return;
  // templates は「以下の操作すべてに共通する情報」。ここにも AI 生成の印が入ることがある
  for (const list of [assertion.actions, assertion.templates]) {
    if (!Array.isArray(list)) continue;
    for (const item of list.slice(0, MAX_ACTIONS)) {
      if (!isRecord(item)) continue;
      manifest.actions.push({
        action: asText(item.action),
        digitalSourceType: asText(item.digitalSourceType),
        softwareAgent: agentName(item.softwareAgent),
      });
    }
  }
}
