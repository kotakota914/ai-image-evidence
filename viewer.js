// 結果を表示するページの動き。画像を受け取り、解析して、見つかった証拠を一覧にする。
// 画像はこのページの中(利用者のブラウザの中)だけで読み、外部には送らない。
import { analyzeImage } from './lib/analyze.js';

const t = (key, values) => chrome.i18n.getMessage(key, values);
const $ = (id) => document.getElementById(id);

const MAX_FILE_BYTES = 40 * 1024 * 1024;
const MIME_TYPES = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };
// ?error=... で受け付けるエラーの種類。決めたもの以外は無視する
const KNOWN_URL_ERRORS = new Set(['errUrlTooLong']);

// 解析結果のコード → 文言のキー(_locales の名前には記号が使えないので対応表を持つ)
const VERDICT_KEYS = { ai: 'verdictAi', 'ai-edited': 'verdictAiEdited', info: 'verdictInfo', none: 'verdictNone', unsupported: 'verdictUnsupported' };
const LEVEL_KEYS = { ai: 'levelAi', 'ai-edit': 'levelAiEdit', info: 'levelInfo' };
const SOURCE_KEYS = { c2pa: 'srcC2pa', xmp: 'srcXmp', exif: 'srcExif', 'png-text': 'srcPngText' };

let thumbnailUrl = null;

// ---------------------------------------------------------------------------
// 画面の切り替え
// ---------------------------------------------------------------------------
function resetView() {
  $('status').hidden = true;
  $('permission').hidden = true;
  $('result').hidden = true;
  if (thumbnailUrl) URL.revokeObjectURL(thumbnailUrl); // 前の画像のメモリを解放する
  thumbnailUrl = null;
}

function showStatus(key, isError = false) {
  resetView();
  $('status').textContent = t(key);
  $('status').classList.toggle('error', isError);
  $('status').hidden = false;
}

const showError = (key) => showStatus(key, true);

// ---------------------------------------------------------------------------
// 解析して結果を表示する
// ---------------------------------------------------------------------------
async function showBytes(bytes, name) {
  if (bytes.length > MAX_FILE_BYTES) return showError('errTooLarge');
  showStatus('statusLoading');
  const result = await analyzeImage(bytes);
  resetView();

  const key = VERDICT_KEYS[result.verdict];
  $('verdict').className = `card verdict verdict-${result.verdict}`;
  $('verdictTitle').textContent = t(`${key}Title`);
  $('verdictText').textContent = t(`${key}Text`);
  $('fileInfo').textContent = [name, result.supported ? result.format.toUpperCase() : '', formatSize(bytes.length)]
    .filter(Boolean)
    .join(' · ');

  // 縮小表示。ファイルが壊れていて表示できないときは、画像の枠ごと隠す
  const thumb = $('thumb');
  thumb.hidden = true;
  if (MIME_TYPES[result.format]) {
    thumbnailUrl = URL.createObjectURL(new Blob([bytes], { type: MIME_TYPES[result.format] }));
    thumb.onload = () => (thumb.hidden = false);
    thumb.onerror = () => (thumb.hidden = true);
    thumb.src = thumbnailUrl;
  }

  $('findings').replaceChildren(...result.findings.map(createFindingRow));
  $('findingsCard').hidden = result.findings.length === 0;
  $('result').hidden = false;
  document.title = `${t(`${key}Title`)} - ${t('extName')}`;
}

// 証拠1件分の行を作る。
// 画像に書かれていた文字列は信用できないので、innerHTML ではなく textContent で入れる
// (HTML として解釈させなければ、仕込まれたタグやスクリプトは動かない)。
function createFindingRow(finding) {
  const row = document.createElement('li');
  row.className = `finding level-${finding.level}`;

  const head = document.createElement('div');
  head.className = 'finding-head';
  const level = document.createElement('span');
  level.className = 'badge';
  level.textContent = t(LEVEL_KEYS[finding.level]);
  const title = document.createElement('strong');
  title.textContent = t(`f_${finding.code}`);
  const source = document.createElement('span');
  source.className = 'source';
  source.textContent = t(SOURCE_KEYS[finding.source]);
  head.append(level, title, source);
  row.append(head);

  if (finding.value) {
    const value = document.createElement('pre');
    value.textContent = prettify(finding.value);
    value.tabIndex = 0; // 長い内容をキーボードでもスクロールできるようにする
    row.append(value);
  }
  return row;
}

// JSON なら字下げして読みやすくする。JSON でなければそのまま返す
function prettify(text) {
  if (!/^\s*[{[]/.test(text)) return text;
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// ---------------------------------------------------------------------------
// 画像の受け取り方 1: 手元のファイル(選ぶ / 落とす)
// ---------------------------------------------------------------------------
async function loadFile(file) {
  if (file.size > MAX_FILE_BYTES) return showError('errTooLarge');
  showStatus('statusLoading');
  try {
    await showBytes(new Uint8Array(await file.arrayBuffer()), file.name);
  } catch (error) {
    console.error(error);
    showError('errRead');
  }
}

// ---------------------------------------------------------------------------
// 画像の受け取り方 2: Web 上の画像(右クリックメニューから渡されたアドレス)
// ---------------------------------------------------------------------------
class HttpError extends Error {}
class TooLargeError extends Error {}

async function fetchBytes(url) {
  // credentials: 'omit' = ログイン情報(Cookie)を送らない。referrer も送らない。
  const response = await fetch(url.href, { credentials: 'omit', referrerPolicy: 'no-referrer' });
  if (!response.ok) throw new HttpError(String(response.status));
  if (Number(response.headers.get('content-length')) > MAX_FILE_BYTES) throw new TooLargeError();
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > MAX_FILE_BYTES) throw new TooLargeError();
  return bytes;
}

function nameFromUrl(url) {
  if (url.protocol === 'data:') return '';
  try {
    return decodeURIComponent(url.pathname.split('/').pop());
  } catch {
    return url.pathname.split('/').pop();
  }
}

async function loadFromUrl(src) {
  let url;
  try {
    url = new URL(src);
  } catch {
    return showError('errBadUrl');
  }
  // blob: はそのページの中だけで通じるアドレスなので、拡張からは読めない
  if (url.protocol === 'blob:') return showError('errBlob');
  if (!['http:', 'https:', 'data:'].includes(url.protocol)) return showError('errBadUrl');

  showStatus('statusLoading');
  let bytes;
  try {
    bytes = await fetchBytes(url);
  } catch (error) {
    if (error instanceof TooLargeError) return showError('errTooLarge');
    if (error instanceof HttpError || url.protocol === 'data:') return showError('errRefused');
    // ここに来るのは、ブラウザが「別サイトの画像は読ませない」と止めた場合がほとんど。
    // そのサイトへのアクセス許可をまだもらっていなければ、利用者に許可を求める
    const origins = [`${url.origin}/*`];
    if (await chrome.permissions.contains({ origins })) return showError('errRefused');
    return askPermission(url, origins);
  }
  await showBytes(bytes, nameFromUrl(url));
}

function askPermission(url, origins) {
  resetView();
  $('permissionText').textContent = t('permissionText', [url.host]);
  $('grant').textContent = t('permissionButton', [url.host]);
  // 許可の確認は、ボタンを押した直後(利用者の操作の中)でないとブラウザが出してくれない
  $('grant').onclick = async () => {
    const granted = await chrome.permissions.request({ origins });
    if (!granted) return;
    showStatus('statusLoading');
    let bytes;
    try {
      bytes = await fetchBytes(url);
    } catch (error) {
      return showError(error instanceof TooLargeError ? 'errTooLarge' : 'errRefused');
    }
    await showBytes(bytes, nameFromUrl(url));
  };
  $('permission').hidden = false;
}

// ---------------------------------------------------------------------------
// 起動時の準備
// ---------------------------------------------------------------------------
// HTML 側で data-i18n="キー" と書いた要素に、対応する文言を流し込む
for (const element of document.querySelectorAll('[data-i18n]')) {
  element.textContent = t(element.dataset.i18n);
}
$('tip').textContent = t('tipSave', [t('menuCheck')]);
document.documentElement.lang = chrome.i18n.getUILanguage();

$('file').addEventListener('change', (event) => {
  const file = event.target.files[0];
  if (file) loadFile(file);
  event.target.value = ''; // 同じファイルをもう一度選べるようにする
});

// ページのどこに落としても受け取る。dragover を止めないと、ブラウザが画像を開いてしまう
window.addEventListener('dragover', (event) => {
  event.preventDefault();
  $('drop').classList.add('dragging');
});
window.addEventListener('dragleave', () => $('drop').classList.remove('dragging'));
window.addEventListener('drop', (event) => {
  event.preventDefault();
  $('drop').classList.remove('dragging');
  const file = event.dataTransfer.files[0];
  if (file) return loadFile(file);
  // 別のタブの画像を引っぱってきた場合は、ファイルではなくアドレスが届く
  const link = event.dataTransfer.getData('text/uri-list').split('\n').find((line) => line && !line.startsWith('#'));
  if (link) loadFromUrl(link.trim());
});

const params = new URLSearchParams(location.search);
if (KNOWN_URL_ERRORS.has(params.get('error'))) showError(params.get('error'));
else if (params.get('src')) loadFromUrl(params.get('src'));
