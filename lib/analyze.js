// 画像1枚分のバイト列を受け取り、「AI 生成に関する埋め込み情報」を一覧にして返す。
//
// 大事な前提:
//   - ここで分かるのは「ファイルに何と書いてあるか」だけ。画素を見て AI かどうかを推測はしない。
//   - 書いてある内容は消すことも偽ることもできる。だから結果は「証拠」であって「判定」ではない。
//   - 何も見つからなくても「AI ではない」とは言えない(多くの SNS は投稿時に情報を消す)。

import {
  detectFormat,
  readPngChunks,
  readPngText,
  readJpegSegments,
  readRiffChunks,
  readExif,
  readXmp,
  exifFromApp1,
  xmpFromApp1,
  jumbfFromJpegSegments,
  utf8,
  JPEG_APP1,
} from './formats.js';
import { readC2pa } from './c2pa.js';

const MAX_VALUE_LENGTH = 20000; // 画面に出す文字数の上限
const MAX_OTHER_TEXTS = 8;

// 見つけた証拠の強さ
export const LEVEL = { AI: 'ai', AI_EDIT: 'ai-edit', INFO: 'info' };

// IPTC(報道写真の業界団体)が決めた「画像の作られ方」を表す値
const SOURCE_AI = 'trainedAlgorithmicMedia'; // 生成 AI が作った
const SOURCE_AI_COMPOSITE = 'compositeWithTrainedAlgorithmicMedia'; // 生成 AI の要素を含む編集

// ソフト名の欄に書かれていたら生成 AI だと分かる名前
const AI_TOOL_NAME =
  /\b(stable[\s-]?diffusion|sdxl|midjourney|dall[\s·.-]?e|firefly|novelai|comfyui|invokeai|automatic1111|fooocus|chatgpt|gpt-image|gpt-4o|openai|ideogram|recraft|bing image creator|imagen|google ai|grok)\b/i;

// Stable Diffusion WebUI が書き込む生成設定の形(例: "Steps: 20, Sampler: Euler a, CFG scale: 7")
const looksLikeSdParameters = (text) =>
  /Steps:\s*\d+/.test(text) && /(Sampler|CFG scale|Seed|Model hash|Model):/.test(text);

export async function analyzeImage(bytes) {
  const format = detectFormat(bytes);
  const result = { format, supported: true, verdict: 'none', findings: [] };
  const raw = { texts: [], exif: null, xmp: '', jumbf: [] };

  try {
    if (format === 'png') await collectPng(bytes, raw);
    else if (format === 'jpeg') collectJpeg(bytes, raw);
    else if (format === 'webp') collectWebp(bytes, raw);
    else {
      result.supported = false;
      result.verdict = 'unsupported';
      return result;
    }
  } catch {
    // 壊れたファイルでも、そこまでに読めた分で結果を出す
  }

  const findings = new Findings();
  evaluateC2pa(raw.jumbf, findings);
  evaluateXmp(raw.xmp, findings);
  evaluateExif(raw.exif, findings);
  evaluateTexts(raw.texts, findings);

  result.findings = findings.sorted();
  result.verdict = verdictOf(result.findings);
  return result;
}

// ---------------------------------------------------------------------------
// 1. ファイルの種類ごとに、埋め込み情報を集める
// ---------------------------------------------------------------------------
async function collectPng(bytes, raw) {
  for (const chunk of readPngChunks(bytes)) {
    if (chunk.type === 'tEXt' || chunk.type === 'zTXt' || chunk.type === 'iTXt') {
      let entry = null;
      try {
        entry = await readPngText(chunk);
      } catch {
        // 圧縮が壊れているテキストは読み飛ばす
      }
      if (!entry) continue;
      if (entry.key === 'XML:com.adobe.xmp') raw.xmp = entry.text;
      else raw.texts.push(entry);
    } else if (chunk.type === 'eXIf') {
      raw.exif = chunk.data;
    } else if (chunk.type === 'caBX') {
      raw.jumbf.push(chunk.data);
    }
  }
}

function collectJpeg(bytes, raw) {
  const segments = readJpegSegments(bytes);
  for (const segment of segments) {
    if (segment.marker !== JPEG_APP1) continue;
    raw.exif ??= exifFromApp1(segment.data);
    raw.xmp ||= xmpFromApp1(segment.data) ?? '';
  }
  raw.jumbf.push(...jumbfFromJpegSegments(segments));
}

function collectWebp(bytes, raw) {
  for (const chunk of readRiffChunks(bytes)) {
    if (chunk.type === 'EXIF') raw.exif = chunk.data;
    else if (chunk.type === 'XMP ') raw.xmp = utf8(chunk.data);
    else if (chunk.type === 'C2PA') raw.jumbf.push(chunk.data);
  }
}

// ---------------------------------------------------------------------------
// 2. 集めた情報を「証拠」に直す
// ---------------------------------------------------------------------------
// 証拠1件 = { code: 種類, level: 強さ, source: 出どころ, value: 実際に書かれていた内容 }
class Findings {
  #items = [];
  #seen = new Set();

  add(code, level, source, value = '') {
    const text = String(value).slice(0, MAX_VALUE_LENGTH);
    const key = `${code}|${source}|${text}`;
    if (this.#seen.has(key)) return; // 同じ内容を二重に出さない
    this.#seen.add(key);
    this.#items.push({ code, level, source, value: text });
  }

  sorted() {
    const order = [LEVEL.AI, LEVEL.AI_EDIT, LEVEL.INFO];
    return [...this.#items].sort((a, b) => order.indexOf(a.level) - order.indexOf(b.level));
  }
}

// 「画像の作られ方」の値を証拠にする。URL の最後の部分が種類を表す。
function addSourceType(findings, source, value, detail = '') {
  if (!value) return;
  const token = value.split('/').pop();
  const text = detail ? `${token} (${detail})` : token;
  if (token === SOURCE_AI) findings.add('source_ai', LEVEL.AI, source, text);
  else if (token === SOURCE_AI_COMPOSITE) findings.add('source_ai_composite', LEVEL.AI_EDIT, source, text);
  else findings.add('source_other', LEVEL.INFO, source, text);
}

// ソフト名を証拠にする。生成 AI の名前なら強い証拠、それ以外は参考情報。
function addSoftware(findings, source, name) {
  if (!name) return;
  if (AI_TOOL_NAME.test(name)) findings.add('software_ai', LEVEL.AI, source, name);
  else findings.add('software', LEVEL.INFO, source, name);
}

function evaluateC2pa(jumbfList, findings) {
  for (const jumbf of jumbfList) {
    let store = null;
    try {
      store = readC2pa(jumbf);
    } catch {
      // 下で「読めなかった」として扱う
    }
    if (!store || store.manifests.length === 0) {
      findings.add('c2pa_unreadable', LEVEL.INFO, 'c2pa');
      continue;
    }
    // 最後のマニフェストが、いまの画像についての最新の記録
    const active = store.manifests[store.manifests.length - 1];
    findings.add('c2pa_present', LEVEL.INFO, 'c2pa', active.generators.join(', '));
    for (const name of active.generators) {
      if (AI_TOOL_NAME.test(name)) findings.add('software_ai', LEVEL.AI, 'c2pa', name);
    }
    // 素材になった画像の記録(古いマニフェスト)に AI 生成の印があることもあるので、全部を見る
    for (const manifest of store.manifests) {
      for (const action of manifest.actions) {
        addSourceType(findings, 'c2pa', action.digitalSourceType, action.softwareAgent);
      }
    }
  }
}

function evaluateXmp(xml, findings) {
  if (!xml) return;
  const xmp = readXmp(xml);
  addSourceType(findings, 'xmp', xmp.digitalSourceType);
  addSoftware(findings, 'xmp', xmp.creatorTool);
  // 例: Google の画像生成は Credit 欄に "Made with Google AI" と書く
  const saysMadeWithAi = /\b(made|generated|created)\b.*\bAI\b/i;
  if (xmp.credit && (AI_TOOL_NAME.test(xmp.credit) || saysMadeWithAi.test(xmp.credit))) {
    findings.add('credit_ai', LEVEL.AI, 'xmp', xmp.credit);
  }
}

function evaluateExif(tiff, findings) {
  if (!tiff) return;
  let exif;
  try {
    exif = readExif(tiff);
  } catch {
    return;
  }
  addSoftware(findings, 'exif', exif.software);
  const camera = [exif.make, exif.model].filter(Boolean).join(' ');
  if (camera) findings.add('camera', LEVEL.INFO, 'exif', camera);
  // JPEG や WebP で保存したとき、Stable Diffusion WebUI は生成設定をここに書く
  for (const text of [exif.userComment, exif.imageDescription]) {
    if (text && looksLikeSdParameters(text)) findings.add('sd_parameters', LEVEL.AI, 'exif', text);
  }
}

const INVOKEAI_KEYS = new Set(['invokeai_metadata', 'invokeai_graph', 'invokeai_workflow', 'sd-metadata', 'Dream']);

function evaluateTexts(texts, findings) {
  const byKey = new Map(texts.map((entry) => [entry.key, entry.text]));
  const used = new Set();
  const use = (key) => {
    used.add(key);
    return byKey.get(key);
  };

  // Stable Diffusion WebUI(AUTOMATIC1111 / Forge)と Fooocus
  const parameters = byKey.get('parameters');
  if (parameters && (looksLikeSdParameters(parameters) || byKey.has('fooocus_scheme'))) {
    findings.add('sd_parameters', LEVEL.AI, 'png-text', use('parameters'));
    used.add('fooocus_scheme');
  }

  // ComfyUI: 作業の流れ(ワークフロー)を JSON で保存する
  const comfy = [];
  if (isComfyPrompt(byKey.get('prompt'))) comfy.push(use('prompt'));
  if (isComfyWorkflow(byKey.get('workflow'))) comfy.push(use('workflow'));
  if (comfy.length) findings.add('comfyui', LEVEL.AI, 'png-text', comfy[0]);

  // NovelAI
  if ((byKey.get('Software') || '').trim() === 'NovelAI') {
    used.add('Software');
    used.add('Source');
    findings.add('novelai', LEVEL.AI, 'png-text', use('Comment') || byKey.get('Source') || 'NovelAI');
  }

  // InvokeAI
  for (const key of byKey.keys()) {
    if (INVOKEAI_KEYS.has(key)) findings.add('invokeai', LEVEL.AI, 'png-text', use(key));
  }

  // それ以外のテキストは参考情報として、最初のいくつかだけ見せる。
  // 画像変換ソフト(ImageMagick など)が機械的に書き出す細目("exif:..." "date:..." など)は
  // 数十件になって一覧を埋めてしまうので省く
  const isBulkProperty = (key) => /^(date|exif|icc|png|tiff|xmp|jpeg|unknown):/i.test(key) || /^Raw profile type/i.test(key);
  let shown = 0;
  for (const [key, text] of byKey) {
    if (used.has(key) || !text.trim() || isBulkProperty(key)) continue;
    if (key === 'Software') {
      addSoftware(findings, 'png-text', text.trim());
      continue;
    }
    if (shown++ < MAX_OTHER_TEXTS) findings.add('text_other', LEVEL.INFO, 'png-text', `${key}: ${text}`);
  }
}

function parseJson(text) {
  if (typeof text !== 'string') return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// ComfyUI の "prompt" は { "3": { "class_type": "KSampler", ... }, ... } という形
function isComfyPrompt(text) {
  const data = parseJson(text);
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  return Object.values(data).some((node) => node && typeof node === 'object' && typeof node.class_type === 'string');
}

// ComfyUI の "workflow" は { "nodes": [ ... ], "links": [ ... ] } という形
function isComfyWorkflow(text) {
  const data = parseJson(text);
  return Boolean(data) && typeof data === 'object' && Array.isArray(data.nodes);
}

// ---------------------------------------------------------------------------
// 3. 全体のまとめ
// ---------------------------------------------------------------------------
//   ai        : 「生成 AI が作った」と書かれた情報がある
//   ai-edited : 「生成 AI を使った編集を含む」と書かれた情報がある
//   info      : 付加情報はあるが、AI 生成を示すものはない
//   none      : 付加情報が何もない
function verdictOf(findings) {
  if (findings.some((f) => f.level === LEVEL.AI)) return 'ai';
  if (findings.some((f) => f.level === LEVEL.AI_EDIT)) return 'ai-edited';
  return findings.length ? 'info' : 'none';
}
