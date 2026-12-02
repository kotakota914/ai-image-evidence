// 本物の Chrome に拡張機能を読み込み、実際に動かして確かめるテスト(E2E テスト)。
//
// 使い方:   node e2e/run.mjs [--screenshots docs] [--extension <フォルダ>] [--expect-locale en]
// 必要なもの: Google Chrome(場所が違うときは環境変数 CHROME_PATH で指定)
//
//   --extension      : 読み込む拡張のフォルダ(省略時はこのリポジトリ)。設定を変えたコピーを試すのに使う
//   --expect-locale  : 表示されるはずの言語。Chrome の表示言語はパソコンの設定で決まるため、
//                      英語表示を試すときは日本語の文言を抜いたコピーを作り、これに en を指定する
//
// 仕組み: Chrome を画面なし(ヘッドレス)で起動し、DevTools プロトコル(Chrome を外から
// 操作するための通信路)で「拡張を読み込む」「ページを開く」「画面の状態を読む」を行う。
// 追加のライブラリは使わない。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { png, pngChunk, tEXt, jpeg, app1Xmp, c2paStore, SOURCE_URL, bytesOf } from '../tests/helpers.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const screenshotDir = option('--screenshots');
const extensionDir = path.resolve(option('--extension') || root);
const expectLocale = option('--expect-locale');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

// ---------------------------------------------------------------------------
// テスト用の画像と、それを配る小さな Web サーバー
// ---------------------------------------------------------------------------
const SD_PARAMETERS = 'a lighthouse at sunset, oil painting\nNegative prompt: blurry, low quality\nSteps: 28, Sampler: DPM++ 2M, CFG scale: 6.5, Seed: 123456789, Size: 1024x1024, Model: example-model-v1';
const aiManifest = {
  claim: { claim_generator_info: [{ name: 'Example Image Generator', version: '2.0' }] },
  actions: { actions: [{ action: 'c2pa.created', softwareAgent: { name: 'Example Image Model' }, digitalSourceType: `${SOURCE_URL}trainedAlgorithmicMedia` }] },
};

// 見本用に、夕焼けのようなグラデーションの画像を作る(スクリーンショットの見栄えのため)
function gradientPng(size, ...chunks) {
  const rows = [];
  for (let y = 0; y < size; y++) {
    const row = [0];
    for (let x = 0; x < size; x++) {
      const t = y / size;
      const sun = Math.max(0, 1 - Math.hypot(x - size * 0.5, y - size * 0.62) / (size * 0.28));
      row.push(Math.min(255, 40 + 200 * t + 120 * sun), Math.min(255, 50 + 90 * t + 110 * sun), Math.min(255, 120 - 60 * t + 40 * sun), 255);
    }
    rows.push(...row);
  }
  const u32 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  return bytesOf(
    '\x89PNG\r\n\x1a\n',
    pngChunk('IHDR', [...u32(size), ...u32(size), 8, 6, 0, 0, 0]),
    ...chunks,
    pngChunk('IDAT', zlib.deflateSync(Buffer.from(rows))),
    pngChunk('IEND')
  );
}

const XSS_TEXT = '<img src=x onerror="document.body.dataset.pwned=1"><script>document.body.dataset.pwned=1</script>';
const xmpAi = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description Iptc4xmpExt:DigitalSourceType="${SOURCE_URL}trainedAlgorithmicMedia"/></rdf:RDF></x:xmpmeta>`;
const aiPng = gradientPng(96, tEXt('parameters', SD_PARAMETERS), pngChunk('caBX', c2paStore(aiManifest)));
const fixtures = {
  '/cors/ai.png': aiPng,
  '/nocors/ai.png': aiPng,
  '/cors/plain.png': gradientPng(96),
  '/cors/camera.png': gradientPng(96, tEXt('Software', 'Example Photo Editor 4.2'), tEXt('Comment', 'Edited by hand')),
  '/cors/xss.png': png(tEXt('Comment', XSS_TEXT), tEXt('Title', XSS_TEXT)),
  '/cors/not-an-image.png': bytesOf('this is plain text, not an image'),
};

function startServer() {
  const server = http.createServer((request, response) => {
    const pathname = new URL(request.url, 'http://x').pathname;
    // /cors/ 以下だけ「ほかのサイトから読んでよい」という印(CORS ヘッダー)を付ける
    const headers = pathname.startsWith('/cors/') ? { 'Access-Control-Allow-Origin': '*' } : {};
    const body = fixtures[pathname];
    if (!body) {
      response.writeHead(404, headers).end('not found');
      return;
    }
    response.writeHead(200, { ...headers, 'Content-Type': 'image/png' }).end(Buffer.from(body));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

// ---------------------------------------------------------------------------
// Chrome との通信(JSON を 0 のバイトで区切ってやり取りする)
// ---------------------------------------------------------------------------
function connect(child) {
  const [writer, reader] = [child.stdio[3], child.stdio[4]];
  const pending = new Map();
  const handlers = new Set();
  let nextId = 1;
  let buffer = Buffer.alloc(0);
  reader.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (let end = buffer.indexOf(0); end !== -1; end = buffer.indexOf(0)) {
      const message = JSON.parse(buffer.subarray(0, end).toString('utf8'));
      buffer = buffer.subarray(end + 1);
      const waiting = pending.get(message.id);
      if (waiting) {
        pending.delete(message.id);
        if (message.error) waiting.reject(new Error(`${waiting.method}: ${message.error.message}`));
        else waiting.resolve(message.result);
      } else {
        for (const handler of handlers) handler(message);
      }
    }
  });
  return {
    send(method, params = {}, sessionId) {
      const id = nextId++;
      writer.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
      return new Promise((resolve, reject) => {
        // 返事が来ないまま固まらないよう、20秒で打ち切る
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`${method}: 返事がありません`));
        }, 20000);
        const settle = (finish) => (value) => {
          clearTimeout(timer);
          finish(value);
        };
        pending.set(id, { resolve: settle(resolve), reject: settle(reject), method });
      });
    },
    onEvent: (handler) => handlers.add(handler),
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(check, what, timeout = 10000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`時間切れ: ${what}`);
    await sleep(100);
  }
}

// ---------------------------------------------------------------------------
// テスト本体
// ---------------------------------------------------------------------------
const results = [];
function check(name, condition, detail = '') {
  results.push({ name, ok: Boolean(condition) });
  console.log(`${condition ? '✔' : '✖'} ${name}${condition || !detail ? '' : `\n    ${detail}`}`);
}

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-image-evidence-e2e-'));
const server = await startServer();
const base = `http://127.0.0.1:${server.address().port}`;
const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    '--remote-debugging-pipe',
    '--enable-unsafe-extension-debugging', // 自動操作から拡張を読み込めるようにする(テスト用の設定)
    `--user-data-dir=${profile}`, // ふだん使っている Chrome の設定とは完全に別の、使い捨ての場所
    '--no-first-run',
    '--no-default-browser-check',
    'about:blank',
  ],
  { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] }
);
// Chrome が途中で終了したら、返事を待ち続けずにすぐ失敗させる
chrome.on('exit', (code) => {
  if (!finished) {
    console.error(`Chrome が途中で終了しました(終了コード ${code})`);
    process.exit(1);
  }
});
let finished = false;
const cdp = connect(chrome);
const pageErrors = [];
cdp.onEvent((message) => {
  if (message.method === 'Runtime.exceptionThrown') pageErrors.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);
});

async function attach(targetId) {
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Runtime.enable', {}, sessionId);
  return sessionId;
}

async function evaluate(sessionId, expression) {
  const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
  return result.value;
}

// 結果ページの状態を、まとめて1つのオブジェクトとして読み出す
const READ_STATE = `(() => {
  const $ = (id) => document.getElementById(id);
  return {
    ready: $('tip').textContent.length > 0,
    status: $('status').hidden ? null : $('status').textContent,
    statusIsError: $('status').classList.contains('error'),
    permission: $('permission').hidden ? null : $('permissionText').textContent,
    grantLabel: $('grant').textContent,
    result: $('result').hidden ? null : {
      verdict: $('verdict').className.split(' ').find((name) => name.startsWith('verdict-')),
      title: $('verdictTitle').textContent,
      fileInfo: $('fileInfo').textContent,
      thumbShown: !$('thumb').hidden,
      findingsHidden: $('findingsCard').hidden,
      findings: [...document.querySelectorAll('#findings .finding')].map((row) => ({
        level: row.className,
        title: row.querySelector('strong').textContent,
        source: row.querySelector('.source').textContent,
        value: row.querySelector('pre') ? row.querySelector('pre').textContent : '',
      })),
    },
    pwned: document.body.dataset.pwned || null,
    injectedElements: document.querySelectorAll('#findings img, #findings script').length,
    uiLanguage: chrome.i18n.getUILanguage(),
    heading: document.querySelector('h1').textContent,
    tip: $('tip').textContent,
    title: document.title,
  };
})()`;

// ページを開き、「読み込み中」が終わって表示が落ち着くまで待ってから状態を返す
async function openViewer(extensionId, query = '') {
  const { targetId } = await cdp.send('Target.createTarget', { url: `chrome-extension://${extensionId}/viewer.html${query}` });
  const sessionId = await attach(targetId);
  const settled = (state) => state.ready && (state.result || state.permission || state.statusIsError || (!state.status && !query));
  const state = await waitFor(async () => {
    const current = await evaluate(sessionId, READ_STATE).catch(() => null);
    return current && settled(current) ? current : null;
  }, `ページの表示 ${query.slice(0, 60)}`);
  return { targetId, sessionId, state };
}

let exitCode = 1;
try {
  // 1. 拡張を読み込む ---------------------------------------------------------
  const { id: extensionId } = await cdp.send('Extensions.loadUnpacked', { path: extensionDir });
  check('拡張機能として Chrome に読み込める', /^[a-p]{32}$/.test(extensionId), extensionId);

  // 2. 裏方(サービスワーカー)-------------------------------------------------
  const worker = await waitFor(async () => {
    const { targetInfos } = await cdp.send('Target.getTargets');
    return targetInfos.find((info) => info.type === 'service_worker' && info.url.startsWith(`chrome-extension://${extensionId}/`));
  }, 'サービスワーカーの起動');
  const workerSession = await attach(worker.targetId);
  const uiLanguage = await evaluate(workerSession, 'chrome.i18n.getUILanguage()');
  const locale = expectLocale || (uiLanguage.startsWith('ja') ? 'ja' : 'en');
  const messages = JSON.parse(fs.readFileSync(path.join(root, `_locales/${locale}/messages.json`), 'utf8'));
  const text = (key, value = '') => messages[key].message.replace('$1', value);
  console.log(`  (Chrome の表示言語: ${uiLanguage} → ${locale} の文言で照合)`);
  // このテスト用サーバーへのアクセスが、最初から許可されているか(許可済みのコピーを試す場合)
  const hasSiteAccess = await evaluate(workerSession, `chrome.permissions.contains({ origins: [${JSON.stringify(`${base}/*`)}] })`);

  // 存在しないメニューを更新しようとするとエラーになる性質を使って、メニューが作られたかを確かめる
  const menuExists = () =>
    evaluate(workerSession, `new Promise((done) => chrome.contextMenus.update('check-image', {}, () => done(chrome.runtime.lastError ? chrome.runtime.lastError.message : 'ok')))`);
  check('画像の右クリックメニューが登録される', (await waitFor(async () => ((await menuExists()) === 'ok' ? 'ok' : null), 'メニューの登録')) === 'ok');
  check('拡張の名前が言語に合わせて表示される', (await evaluate(workerSession, 'chrome.runtime.getManifest().name')) === text('extName'));

  // 右クリックメニューそのものは OS の部品で自動操作できないので、
  // 「メニューが押された」という合図を拡張の中で直接発生させて、その後の動きを確かめる
  const canDispatch = await evaluate(workerSession, `typeof chrome.contextMenus.onClicked.dispatch === 'function'`);
  if (canDispatch) {
    const menuSrc = `${base}/cors/ai.png?from=menu&x=1`;
    await evaluate(workerSession, `chrome.contextMenus.onClicked.dispatch({ menuItemId: 'check-image', srcUrl: ${JSON.stringify(menuSrc)} }, { index: 0 }); true`);
    const opened = await waitFor(async () => {
      const { targetInfos } = await cdp.send('Target.getTargets');
      return targetInfos.find((info) => info.url.includes('viewer.html?src='));
    }, 'メニューから結果ページが開く');
    check('メニューを押すと、画像のアドレス付きで結果ページが開く', new URL(opened.url).searchParams.get('src') === menuSrc, opened.url);
    const openedSession = await attach(opened.targetId);
    const openedState = await waitFor(async () => {
      const current = await evaluate(openedSession, READ_STATE).catch(() => null);
      return current && current.result ? current : null;
    }, 'メニューから開いたページの解析');
    check('メニューから開いたページで、解析結果まで表示される', openedState.result.verdict === 'verdict-ai');
    await cdp.send('Target.closeTarget', { targetId: opened.targetId });

    await evaluate(workerSession, `chrome.action.onClicked.dispatch({ index: 0 }); true`);
    const fromIcon = await waitFor(async () => {
      const { targetInfos } = await cdp.send('Target.getTargets');
      return targetInfos.find((info) => info.url === `chrome-extension://${extensionId}/viewer.html`);
    }, 'アイコンから結果ページが開く');
    check('ツールバーのアイコンを押すと、結果ページが開く', Boolean(fromIcon));
    await cdp.send('Target.closeTarget', { targetId: fromIcon.targetId });
  } else {
    check('メニューを押した合図を発生させられる(この Chrome では未対応のため省略)', true);
  }

  // 3. 結果ページ: 何も渡していない最初の状態 -----------------------------------
  const empty = await openViewer(extensionId);
  check('最初の画面: 見出しとヒントが表示され、結果やエラーは出ていない',
    empty.state.heading === text('extName') && empty.state.tip === text('tipSave', text('menuCheck')) && !empty.state.result && !empty.state.status && !empty.state.permission,
    JSON.stringify(empty.state));

  // 4. Web 上の画像(読み取りを許可しているサイト)--------------------------------
  const ai = await openViewer(extensionId, `?src=${encodeURIComponent(`${base}/cors/ai.png`)}`);
  const aiResult = ai.state.result;
  check('AI 生成の画像: 「AI 生成の証拠が見つかりました」と表示される', aiResult && aiResult.verdict === 'verdict-ai' && aiResult.title === text('verdictAiTitle'), JSON.stringify(ai.state));
  check('AI 生成の画像: 縮小画像・ファイル名・形式が表示される', aiResult && aiResult.thumbShown && aiResult.fileInfo.startsWith('ai.png · PNG · '), aiResult && aiResult.fileInfo);
  const titles = aiResult ? aiResult.findings.map((f) => f.title) : [];
  check('AI 生成の画像: 来歴データと生成設定の両方が、強い証拠から順に並ぶ',
    JSON.stringify(titles) === JSON.stringify([text('f_source_ai'), text('f_sd_parameters'), text('f_c2pa_present')]), JSON.stringify(titles));
  check('AI 生成の画像: 書かれていた内容がそのまま読める',
    aiResult && aiResult.findings[0].value === 'trainedAlgorithmicMedia (Example Image Model)' && aiResult.findings[1].value === SD_PARAMETERS && aiResult.findings[2].value === 'Example Image Generator 2.0');
  check('AI 生成の画像: 出どころの種類が表示される', aiResult && aiResult.findings[0].source === text('srcC2pa') && aiResult.findings[1].source === text('srcPngText'));
  check('タブの題名に結果が入る', ai.state.title === `${text('verdictAiTitle')} - ${text('extName')}`, ai.state.title);

  if (screenshotDir) {
    fs.mkdirSync(path.resolve(screenshotDir), { recursive: true });
    for (const scheme of ['light', 'dark']) {
      await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] }, ai.sessionId);
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 820, height: 900, deviceScaleFactor: 2, mobile: false }, ai.sessionId);
      const height = await evaluate(ai.sessionId, 'document.documentElement.scrollHeight');
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width: 820, height, scale: 1 } }, ai.sessionId);
      const file = path.resolve(screenshotDir, `viewer-${scheme}-${locale}.png`);
      fs.writeFileSync(file, Buffer.from(data, 'base64'));
      console.log(`  スクリーンショットを保存: ${path.relative(process.cwd(), file)}`);
    }
  }

  const plain = await openViewer(extensionId, `?src=${encodeURIComponent(`${base}/cors/plain.png`)}`);
  check('情報のない画像: 「埋め込み情報がありません」と表示され、一覧は出ない',
    plain.state.result && plain.state.result.verdict === 'verdict-none' && plain.state.result.title === text('verdictNoneTitle') && plain.state.result.findingsHidden, JSON.stringify(plain.state.result));

  const camera = await openViewer(extensionId, `?src=${encodeURIComponent(`${base}/cors/camera.png`)}`);
  check('編集ソフトの情報だけの画像: AI の証拠なしとして参考情報を表示する',
    camera.state.result && camera.state.result.verdict === 'verdict-info' && camera.state.result.findings.length === 2, JSON.stringify(camera.state.result));

  const notImage = await openViewer(extensionId, `?src=${encodeURIComponent(`${base}/cors/not-an-image.png`)}`);
  check('画像ではないファイル: 「対応していません」と表示される', notImage.state.result && notImage.state.result.verdict === 'verdict-unsupported' && !notImage.state.result.thumbShown, JSON.stringify(notImage.state.result));

  // 5. 悪意のある文字列が入った画像 ---------------------------------------------
  const xss = await openViewer(extensionId, `?src=${encodeURIComponent(`${base}/cors/xss.png`)}`);
  await sleep(300);
  const xssState = await evaluate(xss.sessionId, READ_STATE);
  check('画像に仕込まれた HTML やスクリプトは実行されず、文字として表示される',
    xssState.pwned === null && xssState.injectedElements === 0 && xssState.result.findings.some((f) => f.value.includes(XSS_TEXT)), JSON.stringify(xssState.result));

  // 6. 読み取れない場合の案内 ---------------------------------------------------
  const blocked = await openViewer(extensionId, `?src=${encodeURIComponent(`${base}/nocors/ai.png`)}`);
  const host = new URL(base).host;
  if (hasSiteAccess) {
    check('アクセスを許可済みのサイトの画像: サイト側の許可がなくても読み取って解析できる',
      blocked.state.result && blocked.state.result.verdict === 'verdict-ai' && !blocked.state.permission, JSON.stringify(blocked.state));
  } else {
    check('読み取りが許可されていないサイトの画像: 勝手に読まず、そのサイトへの許可を求める',
      blocked.state.permission === text('permissionText', host) && blocked.state.grantLabel === text('permissionButton', host) && !blocked.state.result, JSON.stringify(blocked.state));
  }

  const cases = [
    ['存在しない画像(404)', `${base}/cors/missing.png`, 'errRefused'],
    ['ページ内部だけのアドレス(blob:)', 'blob:https://example.com/1234', 'errBlob'],
    ['スクリプトのアドレス(javascript:)', 'javascript:alert(1)', 'errBadUrl'],
    ['手元のファイルのアドレス(file:)', 'file:///etc/hosts', 'errBadUrl'],
    ['アドレスではない文字列', 'not a url', 'errBadUrl'],
  ];
  for (const [name, src, expected] of cases) {
    const page = await openViewer(extensionId, `?src=${encodeURIComponent(src)}`);
    check(`${name}: 落ちずに案内を表示する`, page.state.status === text(expected) && page.state.statusIsError && !page.state.result, JSON.stringify(page.state.status));
    await cdp.send('Target.closeTarget', { targetId: page.targetId });
  }

  const tooLong = await openViewer(extensionId, '?error=errUrlTooLong');
  check('長すぎるアドレスの案内が表示される', tooLong.state.status === text('errUrlTooLong'));
  const unknownError = await openViewer(extensionId, '');
  await cdp.send('Page.navigate', { url: `chrome-extension://${extensionId}/viewer.html?error=${encodeURIComponent('<b>injected</b>')}` }, unknownError.sessionId);
  await sleep(500);
  const afterUnknown = await evaluate(unknownError.sessionId, READ_STATE);
  check('決められた種類以外のエラー指定は無視する', afterUnknown.status === null && !afterUnknown.result);

  // 7. 手元のファイルを選ぶ -----------------------------------------------------
  const localFile = path.join(profile, 'local sample.jpg');
  fs.writeFileSync(localFile, jpeg(app1Xmp(xmpAi)));
  const { root: documentNode } = await cdp.send('DOM.getDocument', {}, empty.sessionId);
  const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: documentNode.nodeId, selector: '#file' }, empty.sessionId);
  await cdp.send('DOM.setFileInputFiles', { files: [localFile], nodeId }, empty.sessionId);
  const fileState = await waitFor(async () => {
    const current = await evaluate(empty.sessionId, READ_STATE);
    return current.result ? current : null;
  }, '選んだファイルの解析');
  check('ファイルを選ぶ: JPEG の XMP に書かれた AI 生成の表示を読める',
    fileState.result.verdict === 'verdict-ai' && fileState.result.fileInfo.startsWith('local sample.jpg · JPEG · ') && fileState.result.findings[0].source === text('srcXmp'), JSON.stringify(fileState.result));

  // 8. 画面のスクリプトでエラーが出ていないこと ----------------------------------
  check('どのページでもスクリプトのエラーが起きていない', pageErrors.length === 0, pageErrors.join('\n    '));

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length} 件中 ${results.length - failed.length} 件成功`);
  exitCode = failed.length ? 1 : 0;
} catch (error) {
  console.error('\n途中で止まりました:', error.message);
} finally {
  finished = true;
  chrome.kill();
  server.close();
  await sleep(300);
  fs.rmSync(profile, { recursive: true, force: true });
}
process.exit(exitCode);
