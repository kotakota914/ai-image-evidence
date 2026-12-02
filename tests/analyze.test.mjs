// 画像の解析(analyzeImage)のテスト。実行方法: リポジトリの一番上で `node --test`
import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeImage } from '../lib/analyze.js';
import { detectFormat } from '../lib/formats.js';
import {
  bytesOf, utf8Bytes, png, pngChunk, tEXt, zTXt, iTXt, jpeg, jpegSegment, app1Exif, app1Xmp, app11Jumbf,
  webp, riffChunk, tiff, userComment, asciiValue, ASCII, UNDEFINED, c2paStore, superbox, cborBox, SOURCE_URL,
} from './helpers.mjs';

const SD_PARAMETERS =
  'a cat sitting on a chair\nNegative prompt: blurry\nSteps: 20, Sampler: Euler a, CFG scale: 7, Seed: 1234, Size: 512x512, Model hash: abcdef';
const COMFY_PROMPT = JSON.stringify({ 3: { class_type: 'KSampler', inputs: { seed: 1 } }, 4: { class_type: 'CheckpointLoaderSimple' } });
const COMFY_WORKFLOW = JSON.stringify({ nodes: [{ id: 3, type: 'KSampler' }], links: [] });

const xmpPacket = (inner) =>
  `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">${inner}</rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;
const XMP_AI_ATTRIBUTE = xmpPacket(
  `<rdf:Description rdf:about="" xmlns:Iptc4xmpExt="http://iptc.org/std/Iptc4xmpExt/2008-02-29/" Iptc4xmpExt:DigitalSourceType="${SOURCE_URL}trainedAlgorithmicMedia" xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/" photoshop:Credit="Made with Google AI"/>`
);

const aiManifest = {
  claim: { claim_generator: 'ExampleGen/1.0', 'dc:title': 'image.png' },
  actions: { actions: [{ action: 'c2pa.created', softwareAgent: 'Example Image Model', digitalSourceType: `${SOURCE_URL}trainedAlgorithmicMedia` }] },
};
const cameraManifest = {
  claim: { claim_generator: 'ExampleCam/2.1' },
  actions: { actions: [{ action: 'c2pa.created', digitalSourceType: `${SOURCE_URL}digitalCapture` }] },
};

const codes = (result) => result.findings.map((f) => f.code);
const find = (result, code) => result.findings.find((f) => f.code === code);

// ---------------------------------------------------------------------------
test('ファイルの種類を先頭のバイト列から判定する', () => {
  assert.equal(detectFormat(png()), 'png');
  assert.equal(detectFormat(jpeg()), 'jpeg');
  assert.equal(detectFormat(webp()), 'webp');
  assert.equal(detectFormat(bytesOf('GIF89a', [0, 0])), 'gif');
  assert.equal(detectFormat(bytesOf([0, 0, 0, 28], 'ftypavif', [0, 0, 0, 0])), 'bmff');
  assert.equal(detectFormat(bytesOf('hello world, this is text')), 'unknown');
  assert.equal(detectFormat(new Uint8Array(0)), 'unknown');
});

test('付加情報のない画像は none(証拠なし)になる', async () => {
  for (const image of [png(), jpeg(), webp(riffChunk('VP8 ', [1, 2, 3]))]) {
    const result = await analyzeImage(image);
    assert.equal(result.verdict, 'none');
    assert.equal(result.findings.length, 0);
    assert.equal(result.supported, true);
  }
});

test('対応していない形式は unsupported になる', async () => {
  for (const image of [bytesOf('GIF89a', [0, 0]), bytesOf('plain text'), new Uint8Array(0)]) {
    const result = await analyzeImage(image);
    assert.equal(result.verdict, 'unsupported');
    assert.equal(result.supported, false);
  }
});

// ---- PNG のテキスト ---------------------------------------------------------
test('PNG: Stable Diffusion WebUI の生成設定(parameters)を AI 生成の証拠にする', async () => {
  const result = await analyzeImage(png(tEXt('parameters', SD_PARAMETERS)));
  assert.equal(result.verdict, 'ai');
  assert.equal(find(result, 'sd_parameters').source, 'png-text');
  assert.match(find(result, 'sd_parameters').value, /Steps: 20/);
});

test('PNG: 圧縮されたテキスト(zTXt・圧縮 iTXt)も読める', async () => {
  for (const chunk of [zTXt('parameters', SD_PARAMETERS), iTXt('parameters', SD_PARAMETERS, { compressed: true }), iTXt('parameters', SD_PARAMETERS)]) {
    const result = await analyzeImage(png(chunk));
    assert.equal(result.verdict, 'ai');
    assert.match(find(result, 'sd_parameters').value, /Sampler: Euler a/);
  }
});

test('PNG: parameters という名前でも、生成設定の形でなければ参考情報にとどめる', async () => {
  const result = await analyzeImage(png(tEXt('parameters', 'width=100;height=200')));
  assert.equal(result.verdict, 'info');
  assert.deepEqual(codes(result), ['text_other']);
});

test('PNG: ComfyUI のワークフローを AI 生成の証拠にする', async () => {
  for (const chunks of [[tEXt('prompt', COMFY_PROMPT)], [tEXt('workflow', COMFY_WORKFLOW)], [tEXt('prompt', COMFY_PROMPT), tEXt('workflow', COMFY_WORKFLOW)]]) {
    const result = await analyzeImage(png(...chunks));
    assert.equal(result.verdict, 'ai');
    assert.deepEqual(codes(result), ['comfyui']);
  }
});

test('PNG: prompt という名前でも、ComfyUI の形でなければ証拠にしない', async () => {
  for (const text of ['just a note', '{"hello": "world"}', '[1, 2, 3]', '{"a": {"class_type": 5}}']) {
    const result = await analyzeImage(png(tEXt('prompt', text)));
    assert.equal(result.verdict, 'info');
  }
});

test('PNG: NovelAI と InvokeAI の情報を AI 生成の証拠にする', async () => {
  const novel = await analyzeImage(png(tEXt('Software', 'NovelAI'), tEXt('Source', 'Stable Diffusion XL'), tEXt('Comment', '{"steps": 28}')));
  assert.equal(novel.verdict, 'ai');
  assert.deepEqual(codes(novel), ['novelai']);
  assert.equal(find(novel, 'novelai').value, '{"steps": 28}');

  const invoke = await analyzeImage(png(tEXt('invokeai_metadata', '{"model": "x"}')));
  assert.equal(invoke.verdict, 'ai');
  assert.deepEqual(codes(invoke), ['invokeai']);
});

test('PNG: ふつうのソフト名やコメントは参考情報(info)になる', async () => {
  const result = await analyzeImage(png(tEXt('Software', 'Adobe ImageReady'), tEXt('Comment', 'holiday photo')));
  assert.equal(result.verdict, 'info');
  assert.deepEqual(codes(result).sort(), ['software', 'text_other']);
  assert.equal(find(result, 'software').value, 'Adobe ImageReady');
});

test('PNG: 画像変換ソフトが書き出す大量の細目は一覧に出さない', async () => {
  const result = await analyzeImage(png(tEXt('date:create', '2024-01-20'), tEXt('exif:ColorSpace', '1'), tEXt('Raw profile type exif', 'abcd'), tEXt('Title', 'Sunset')));
  assert.deepEqual(result.findings.map((f) => f.value), ['Title: Sunset']);
});

test('C2PA: 作成ソフト名は新しい欄を優先し、同じ内容を重ねて出さない', async () => {
  const claim = { claim_generator: 'example_tool/1.2 helper-lib/3.4', claim_generator_info: [{ name: 'example_tool', version: '1.2' }, { name: 'helper-lib', version: '3.4' }] };
  const result = await analyzeImage(png(pngChunk('caBX', c2paStore({ claim }))));
  assert.equal(find(result, 'c2pa_present').value, 'example_tool 1.2, helper-lib 3.4');
});

test('PNG: Software 欄が生成 AI の名前なら証拠にする', async () => {
  const result = await analyzeImage(png(tEXt('Software', 'Stable Diffusion web UI')));
  assert.equal(result.verdict, 'ai');
  assert.deepEqual(codes(result), ['software_ai']);
});

// ---- XMP --------------------------------------------------------------------
test('XMP: AI 生成を示す値を、PNG・JPEG・WebP のどれからでも読める', async () => {
  const images = [png(iTXt('XML:com.adobe.xmp', XMP_AI_ATTRIBUTE)), jpeg(app1Xmp(XMP_AI_ATTRIBUTE)), webp(riffChunk('XMP ', utf8Bytes(XMP_AI_ATTRIBUTE)))];
  for (const image of images) {
    const result = await analyzeImage(image);
    assert.equal(result.verdict, 'ai');
    assert.deepEqual(codes(result).sort(), ['credit_ai', 'source_ai']);
    assert.equal(find(result, 'source_ai').source, 'xmp');
    assert.equal(find(result, 'source_ai').value, 'trainedAlgorithmicMedia');
    assert.equal(find(result, 'credit_ai').value, 'Made with Google AI');
  }
});

test('XMP: 要素・参照の書き方でも読める。値の種類で強さが変わる', async () => {
  const element = xmpPacket(`<rdf:Description><Iptc4xmpExt:DigitalSourceType>${SOURCE_URL}compositeWithTrainedAlgorithmicMedia</Iptc4xmpExt:DigitalSourceType></rdf:Description>`);
  const edited = await analyzeImage(jpeg(app1Xmp(element)));
  assert.equal(edited.verdict, 'ai-edited');
  assert.deepEqual(codes(edited), ['source_ai_composite']);

  const resource = xmpPacket(`<rdf:Description><Iptc4xmpExt:DigitalSourceType rdf:resource='${SOURCE_URL}digitalCapture'/><xmp:CreatorTool>Adobe Photoshop 25.0 &amp; Camera Raw</xmp:CreatorTool></rdf:Description>`);
  const camera = await analyzeImage(jpeg(app1Xmp(resource)));
  assert.equal(camera.verdict, 'info');
  assert.equal(find(camera, 'source_other').value, 'digitalCapture');
  assert.equal(find(camera, 'software').value, 'Adobe Photoshop 25.0 & Camera Raw');
});

test('XMP: Credit 欄は「AI で作った」と読める場合だけ証拠にする', async () => {
  const credit = (text) => xmpPacket(`<rdf:Description photoshop:Credit="${text}"/>`);
  assert.equal((await analyzeImage(jpeg(app1Xmp(credit('Generated with AI'))))).verdict, 'ai');
  assert.equal((await analyzeImage(jpeg(app1Xmp(credit('Example News Agency'))))).verdict, 'none');
  assert.equal((await analyzeImage(jpeg(app1Xmp(credit('Ai Yamada Photography'))))).verdict, 'none');
});

// ---- EXIF -------------------------------------------------------------------
test('EXIF: カメラ名と編集ソフトは参考情報になる(並び順が逆のファイルも読める)', async () => {
  for (const bigEndian of [false, true]) {
    const exif = tiff({ bigEndian, ifd0: [[0x010f, ASCII, asciiValue('ExampleCam')], [0x0110, ASCII, asciiValue('X-100')], [0x0131, ASCII, asciiValue('GIMP 2.10')]] });
    for (const image of [jpeg(app1Exif(exif)), png(pngChunk('eXIf', exif)), webp(riffChunk('EXIF', exif))]) {
      const result = await analyzeImage(image);
      assert.equal(result.verdict, 'info');
      assert.equal(find(result, 'camera').value, 'ExampleCam X-100');
      assert.equal(find(result, 'software').value, 'GIMP 2.10');
    }
  }
});

test('EXIF: UserComment に入った Stable Diffusion の生成設定を証拠にする', async () => {
  const comments = [
    userComment(SD_PARAMETERS, { charset: 'UNICODE', bigEndian: true }),
    userComment(SD_PARAMETERS, { charset: 'UNICODE', bigEndian: false }),
    userComment(SD_PARAMETERS, { charset: 'ASCII' }),
  ];
  for (const comment of comments) {
    const exif = tiff({ exif: [[0x9286, UNDEFINED, comment]] });
    for (const image of [jpeg(app1Exif(exif)), webp(riffChunk('EXIF', bytesOf('Exif\0\0', exif)))]) {
      const result = await analyzeImage(image);
      assert.equal(result.verdict, 'ai');
      assert.equal(find(result, 'sd_parameters').source, 'exif');
      assert.match(find(result, 'sd_parameters').value, /^a cat sitting on a chair\nNegative prompt: blurry\nSteps: 20/);
    }
  }
});

test('EXIF: Software 欄が生成 AI の名前なら証拠にする', async () => {
  const exif = tiff({ ifd0: [[0x0131, ASCII, asciiValue('DALL·E 3'.replace('·', '-'))]] });
  const result = await analyzeImage(jpeg(app1Exif(exif)));
  assert.equal(result.verdict, 'ai');
  assert.equal(find(result, 'software_ai').value, 'DALL-E 3');
});

// ---- C2PA -------------------------------------------------------------------
test('C2PA: AI 生成の記録を、PNG・JPEG・WebP のどれからでも読める', async () => {
  const store = c2paStore(aiManifest);
  const images = [png(pngChunk('caBX', store)), jpeg(...app11Jumbf(store)), webp(riffChunk('VP8 ', [0]), riffChunk('C2PA', store))];
  for (const image of images) {
    const result = await analyzeImage(image);
    assert.equal(result.verdict, 'ai');
    assert.deepEqual(codes(result), ['source_ai', 'c2pa_present']);
    assert.equal(find(result, 'source_ai').source, 'c2pa');
    assert.equal(find(result, 'source_ai').value, 'trainedAlgorithmicMedia (Example Image Model)');
    assert.equal(find(result, 'c2pa_present').value, 'ExampleGen/1.0');
  }
});

test('C2PA: 複数の JPEG セグメントに分割されたデータをつなぎ直せる', async () => {
  const store = c2paStore(aiManifest);
  const segments = app11Jumbf(store, { maxPayload: 37 });
  assert.ok(segments.length > 5, 'テストの前提: 実際に分割されていること');
  const result = await analyzeImage(jpeg(...segments));
  assert.equal(result.verdict, 'ai');

  // セグメントの順番が入れ替わっていても、連番で並べ直す
  const shuffled = await analyzeImage(jpeg(...[...segments].reverse()));
  assert.equal(shuffled.verdict, 'ai');
});

test('C2PA: カメラ撮影の記録は参考情報になり、AI の証拠にはしない', async () => {
  const result = await analyzeImage(png(pngChunk('caBX', c2paStore(cameraManifest))));
  assert.equal(result.verdict, 'info');
  assert.equal(find(result, 'source_other').value, 'digitalCapture');
  assert.equal(find(result, 'c2pa_present').value, 'ExampleCam/2.1');
});

test('C2PA: 新しい版の書き方(claim.v2・名前とバージョンの組・templates)を読める', async () => {
  const manifest = {
    claimLabel: 'c2pa.claim.v2',
    actionsLabel: 'c2pa.actions.v2',
    claim: { claim_generator_info: { name: 'ExampleGen', version: '3.2' } },
    actions: {
      actions: [{ action: 'c2pa.created', softwareAgent: { name: 'Example Model', version: '9' } }, { action: 'c2pa.converted' }],
      templates: [{ action: 'c2pa.created', digitalSourceType: `${SOURCE_URL}trainedAlgorithmicMedia` }],
    },
  };
  const result = await analyzeImage(png(pngChunk('caBX', c2paStore(manifest))));
  assert.equal(result.verdict, 'ai');
  assert.equal(find(result, 'c2pa_present').value, 'ExampleGen 3.2');
  assert.equal(find(result, 'source_ai').value, 'trainedAlgorithmicMedia');
});

test('C2PA: 素材の画像が AI 生成で、最新の記録が編集だけの場合も証拠が出る', async () => {
  const editManifest = { label: 'urn:uuid:edit', claim: { claim_generator: 'ExampleEditor/5' }, actions: { actions: [{ action: 'c2pa.resized' }] } };
  const result = await analyzeImage(png(pngChunk('caBX', c2paStore({ ...aiManifest, label: 'urn:uuid:original' }, editManifest))));
  assert.equal(result.verdict, 'ai');
  assert.equal(find(result, 'c2pa_present').value, 'ExampleEditor/5', '最新の記録(最後のマニフェスト)の名前を表示する');
});

test('C2PA: 生成 AI を含む編集(composite)は ai-edited になる', async () => {
  const manifest = { claim: { claim_generator: 'ExampleEditor/5' }, actions: { actions: [{ action: 'c2pa.edited', digitalSourceType: `${SOURCE_URL}compositeWithTrainedAlgorithmicMedia` }] } };
  const result = await analyzeImage(png(pngChunk('caBX', c2paStore(manifest))));
  assert.equal(result.verdict, 'ai-edited');
});

test('C2PA: 作成ソフトの名前が生成 AI なら、作られ方の記載がなくても証拠にする', async () => {
  const result = await analyzeImage(png(pngChunk('caBX', c2paStore({ claim: { claim_generator: 'Adobe Firefly' } }))));
  assert.equal(result.verdict, 'ai');
  assert.equal(find(result, 'software_ai').value, 'Adobe Firefly');
});

test('C2PA: 中身が壊れていても落ちずに「読めなかった」と報告する', async () => {
  const cases = [
    bytesOf([0, 0, 0, 12], 'jumb', [1, 2, 3, 4]), // 説明のない箱
    superbox('not-c2pa', cborBox({ a: 1 })), // 別の種類の JUMBF
    superbox('c2pa'), // マニフェストが空
    bytesOf('garbage that is not a box at all'),
  ];
  for (const data of cases) {
    const result = await analyzeImage(png(pngChunk('caBX', data)));
    assert.equal(result.verdict, 'info');
    assert.deepEqual(codes(result), ['c2pa_unreadable']);
  }
  // 記録はあるが CBOR が壊れている → 存在だけを報告する
  const broken = superbox('c2pa', superbox('urn:uuid:x', superbox('c2pa.claim', bytesOf([0, 0, 0, 11], 'cbor', [0xa1, 0x61, 0x61]))));
  const result = await analyzeImage(png(pngChunk('caBX', broken)));
  assert.deepEqual(codes(result), ['c2pa_present']);
});

// ---- 壊れたファイル・意地悪なファイル ---------------------------------------------
test('途中で切れたファイルでも落ちずに、読めた分で結果を出す', async () => {
  const full = png(tEXt('parameters', SD_PARAMETERS), pngChunk('caBX', c2paStore(aiManifest)));
  for (let length = 0; length < full.length; length += 7) {
    const result = await analyzeImage(full.subarray(0, length));
    assert.ok(['none', 'ai', 'info', 'unsupported'].includes(result.verdict));
  }
  const fullJpeg = jpeg(app1Xmp(XMP_AI_ATTRIBUTE), ...app11Jumbf(c2paStore(aiManifest), { maxPayload: 50 }));
  for (let length = 0; length < fullJpeg.length; length += 5) {
    await analyzeImage(fullJpeg.subarray(0, length));
  }
});

test('でたらめなバイト列を入れても例外を出さない', async () => {
  let seed = 12345;
  const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) & 0xff;
  const headers = [bytesOf('\x89PNG\r\n\x1a\n'), bytesOf([0xff, 0xd8, 0xff]), bytesOf('RIFF', [50, 0, 0, 0], 'WEBP')];
  for (let i = 0; i < 300; i++) {
    const body = Uint8Array.from({ length: 80 + (i % 200) }, random);
    const result = await analyzeImage(bytesOf(headers[i % 3], body));
    assert.ok(Array.isArray(result.findings));
  }
});

test('壊れた圧縮テキスト・巨大な長さ指定があっても処理を続ける', async () => {
  const badZtxt = pngChunk('zTXt', bytesOf('parameters', [0, 0], [1, 2, 3, 4, 5]));
  const result = await analyzeImage(png(badZtxt, tEXt('Comment', 'still readable')));
  assert.deepEqual(codes(result), ['text_other']);

  const hugeLength = bytesOf('\x89PNG\r\n\x1a\n', [0xff, 0xff, 0xff, 0xff], 'tEXt', 'abc');
  assert.equal((await analyzeImage(hugeLength)).verdict, 'none');

  const exifWithBadOffsets = bytesOf('II', [42, 0], [8, 0, 0, 0], [1, 0], [0x31, 0x01, 2, 0], [0xff, 0xff, 0xff, 0x7f], [0xff, 0xff, 0xff, 0x7f], [0, 0, 0, 0]);
  assert.equal((await analyzeImage(jpeg(app1Exif(exifWithBadOffsets)))).verdict, 'none');
});

test('同じ内容の証拠は1件にまとめ、強い証拠から順に並べる', async () => {
  const store = c2paStore(aiManifest, { ...aiManifest, label: 'urn:uuid:second' });
  const result = await analyzeImage(png(tEXt('Comment', 'note'), pngChunk('caBX', store), tEXt('parameters', SD_PARAMETERS)));
  assert.deepEqual(codes(result), ['source_ai', 'sd_parameters', 'c2pa_present', 'text_other']);
});

test('長すぎる値は切り詰める', async () => {
  const result = await analyzeImage(png(tEXt('parameters', SD_PARAMETERS + 'x'.repeat(50000))));
  assert.equal(find(result, 'sd_parameters').value.length, 20000);
});

test('JPEG: XMP と EXIF が別々のセグメントにあっても両方読める', async () => {
  const exif = tiff({ ifd0: [[0x0131, ASCII, asciiValue('ExampleEditor 1.0')]] });
  const result = await analyzeImage(jpeg(jpegSegment(0xe0, bytesOf('JFIF\0', [1, 1, 0, 0, 1, 0, 1, 0, 0])), app1Exif(exif), app1Xmp(XMP_AI_ATTRIBUTE)));
  assert.equal(result.verdict, 'ai');
  assert.deepEqual(codes(result).sort(), ['credit_ai', 'software', 'source_ai']);
});
