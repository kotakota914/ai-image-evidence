// 拡張機能としての設定(manifest・文言・裏方)のテスト。実行方法: リポジトリの一番上で `node --test`
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const readJson = (file) => JSON.parse(read(file));

test('manifest: 参照しているファイルが存在し、権限は必要最小限', () => {
  const manifest = readJson('manifest.json');
  const files = [...Object.values(manifest.icons), ...Object.values(manifest.action.default_icon), manifest.background.service_worker];
  for (const file of files) assert.ok(fs.existsSync(path.join(root, file)), `ありません: ${file}`);
  assert.deepEqual(manifest.permissions, ['contextMenus']);
  assert.equal(manifest.host_permissions, undefined, 'サイトへの常時アクセス権限は持たない');
  assert.deepEqual(manifest.optional_host_permissions, ['http://*/*', 'https://*/*']);
});

test('文言: 英語と日本語でキーがそろい、説明文はストアの上限(132文字)以内', () => {
  const en = readJson('_locales/en/messages.json');
  const ja = readJson('_locales/ja/messages.json');
  assert.deepEqual(Object.keys(ja).sort(), Object.keys(en).sort());
  for (const [locale, messages] of [['en', en], ['ja', ja]]) {
    assert.ok(messages.extDescription.message.length <= 132, `${locale} の説明文が長すぎます`);
    assert.ok(messages.extName.message.length <= 45, `${locale} の名前が長すぎます`);
    for (const [key, { message }] of Object.entries(messages)) assert.ok(message.trim(), `空の文言: ${locale}/${key}`);
  }
});

test('文言: コードと HTML が使うキーはすべて定義され、使われていないキーはない', async () => {
  const en = readJson('_locales/en/messages.json');
  const used = new Set();
  for (const file of ['viewer.js', 'viewer.html', 'background.js', 'manifest.json']) {
    for (const m of read(file).matchAll(/\bt\('(\w+)'|getMessage\('(\w+)'\)|data-i18n="(\w+)"|__MSG_(\w+)__|show(?:Error|Status)\('(\w+)'|: '((?:verdict|level|src)\w+)'/g)) {
      used.add(m.slice(1).find(Boolean));
    }
  }
  // 解析結果のコードから組み立てるキー(f_〜、verdict〜Title / Text)
  for (const verdict of ['verdictAi', 'verdictAiEdited', 'verdictInfo', 'verdictNone', 'verdictUnsupported']) {
    used.delete(verdict);
    used.add(`${verdict}Title`).add(`${verdict}Text`);
  }
  const analyze = read('lib/analyze.js');
  for (const m of analyze.matchAll(/findings\.add\('(\w+)'/g)) used.add(`f_${m[1]}`);
  used.add('errUrlTooLong'); // background.js から ?error= で渡される

  for (const key of used) assert.ok(en[key], `文言がありません: ${key}`);
  for (const key of Object.keys(en)) assert.ok(used.has(key), `使われていない文言です: ${key}`);
});

// background.js を、偽物の chrome を置いた「箱」の中で動かす
function loadBackground() {
  const listeners = {};
  const calls = { menus: [], tabs: [], removed: 0 };
  const event = (name) => ({ addListener: (fn) => (listeners[name] = fn) });
  const chrome = {
    runtime: { onInstalled: event('installed'), getURL: (file) => `chrome-extension://test-id/${file}` },
    i18n: { getMessage: (key) => `[${key}]` },
    contextMenus: {
      onClicked: event('menuClicked'),
      removeAll: (done) => {
        calls.removed++;
        done();
      },
      create: (options) => calls.menus.push(options),
    },
    action: { onClicked: event('actionClicked') },
    tabs: { create: (options) => calls.tabs.push(options) },
  };
  vm.runInContext(read('background.js'), vm.createContext({ chrome }));
  return { listeners, calls };
}

test('裏方: インストール時に、画像の右クリックメニューを1つだけ作る', () => {
  const { listeners, calls } = loadBackground();
  listeners.installed();
  assert.equal(calls.removed, 1);
  assert.equal(calls.menus.length, 1);
  assert.equal(calls.menus[0].id, 'check-image');
  assert.equal(calls.menus[0].title, '[menuCheck]');
  assert.equal(calls.menus[0].contexts.join(), 'image');
});

test('裏方: メニューを押すと、画像のアドレスを付けて結果ページを隣のタブに開く', () => {
  const { listeners, calls } = loadBackground();
  const srcUrl = 'https://example.com/a b.png?x=1&y=2#frag';
  listeners.menuClicked({ menuItemId: 'check-image', srcUrl }, { index: 4 });
  assert.equal(calls.tabs.length, 1);
  assert.equal(calls.tabs[0].index, 5);
  const [page, query] = calls.tabs[0].url.split('?');
  assert.equal(page, 'chrome-extension://test-id/viewer.html');
  assert.equal(new URLSearchParams(query).get('src'), srcUrl, '記号を含むアドレスも壊れずに渡る');
});

test('裏方: 別のメニューやアドレスのないクリックでは何もしない', () => {
  const { listeners, calls } = loadBackground();
  listeners.menuClicked({ menuItemId: 'other', srcUrl: 'https://example.com/a.png' }, { index: 0 });
  listeners.menuClicked({ menuItemId: 'check-image' }, { index: 0 });
  assert.equal(calls.tabs.length, 0);
});

test('裏方: 長すぎるアドレスは渡さず、案内のエラーを表示させる', () => {
  const { listeners, calls } = loadBackground();
  listeners.menuClicked({ menuItemId: 'check-image', srcUrl: 'data:image/png;base64,' + 'A'.repeat(2_000_000) }, undefined);
  assert.equal(calls.tabs[0].url, 'chrome-extension://test-id/viewer.html?error=errUrlTooLong');
  assert.equal('index' in calls.tabs[0], false);
});

test('裏方: ツールバーのアイコンを押すと、結果ページを開く', () => {
  const { listeners, calls } = loadBackground();
  listeners.actionClicked({ index: 2 });
  assert.equal(calls.tabs[0].url, 'chrome-extension://test-id/viewer.html');
  assert.equal(calls.tabs[0].index, 3);
});

test('画面: 画像由来の文字列を HTML として解釈する書き方を使っていない', () => {
  // 説明のコメントに出てくる単語は対象外にするため、「実際に使う形」(.innerHTML = など)で探す
  const viewer = read('viewer.js');
  for (const risky of [/\.innerHTML\b/, /\.outerHTML\b/, /insertAdjacentHTML\(/, /document\.write\(/, /\beval\(/, /new Function\(/]) {
    assert.equal(risky.test(viewer), false, `viewer.js に ${risky} があります`);
  }
});
