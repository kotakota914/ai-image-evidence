// CBOR デコーダーのテスト。実行方法: リポジトリの一番上で `node --test`
import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeCbor } from '../lib/cbor.js';
import { cbor } from './helpers.mjs';

const hex = (text) => Uint8Array.from(text.match(/../g) ?? [], (h) => parseInt(h, 16));
// デコード結果は「原型なし」のオブジェクトなので、比べる前に普通のオブジェクトへ直す
const plain = (value) => JSON.parse(JSON.stringify(value));

test('整数・負の整数・文字列・真偽値・null を読める', () => {
  assert.equal(decodeCbor(hex('00')), 0);
  assert.equal(decodeCbor(hex('17')), 23);
  assert.equal(decodeCbor(hex('1818')), 24);
  assert.equal(decodeCbor(hex('1903e8')), 1000);
  assert.equal(decodeCbor(hex('1a000f4240')), 1000000);
  assert.equal(decodeCbor(hex('1b000000e8d4a51000')), 1000000000000);
  assert.equal(decodeCbor(hex('20')), -1);
  assert.equal(decodeCbor(hex('3863')), -100);
  assert.equal(decodeCbor(hex('6449455446')), 'IETF');
  assert.equal(decodeCbor(hex('63e6b0b4')), '水');
  assert.equal(decodeCbor(hex('f5')), true);
  assert.equal(decodeCbor(hex('f4')), false);
  assert.equal(decodeCbor(hex('f6')), null);
});

test('小数(16・32・64ビット)を読める', () => {
  assert.equal(decodeCbor(hex('f93c00')), 1);
  assert.equal(decodeCbor(hex('f93e00')), 1.5);
  assert.equal(decodeCbor(hex('f97c00')), Infinity);
  assert.equal(decodeCbor(hex('fa47c35000')), 100000);
  assert.equal(decodeCbor(hex('fb3ff199999999999a')), 1.1);
});

test('配列・マップ・入れ子を読める', () => {
  assert.deepEqual(plain(decodeCbor(hex('83010203'))), [1, 2, 3]);
  assert.deepEqual(plain(decodeCbor(hex('a26161016162820203'))), { a: 1, b: [2, 3] });
  const value = { actions: [{ action: 'c2pa.created', when: 'now', n: -5 }], ok: true, none: null };
  assert.deepEqual(plain(decodeCbor(cbor(value))), value);
});

test('バイト列は Uint8Array で返る', () => {
  const result = decodeCbor(hex('4401020304'));
  assert.ok(result instanceof Uint8Array);
  assert.deepEqual([...result], [1, 2, 3, 4]);
});

test('長さ不定の文字列・配列・マップを読める', () => {
  assert.equal(decodeCbor(hex('7f657374726561646d696e67ff')), 'streaming');
  assert.deepEqual(plain(decodeCbor(hex('9f018202039f0405ffff'))), [1, [2, 3], [4, 5]]);
  assert.deepEqual(plain(decodeCbor(hex('bf61610161629f0203ffff'))), { a: 1, b: [2, 3] });
  assert.deepEqual([...decodeCbor(hex('5f42010243030405ff'))], [1, 2, 3, 4, 5]);
});

test('タグ(注釈)は読み飛ばして中身を返す', () => {
  // 0("2023-02-11T09:00:00Z") = 「日時」という注釈が付いた文字列
  assert.equal(decodeCbor(hex('c074323032332d30322d31315430393a30303a30305a')), '2023-02-11T09:00:00Z');
});

test('"__proto__" というキーが来ても、普通の項目として安全に入る', () => {
  const result = decodeCbor(cbor({ ['__proto__']: 'x', a: 1 }));
  assert.equal(Object.getPrototypeOf(result), null);
  assert.equal(result.a, 1);
  assert.equal({}.polluted, undefined);
});

test('途中で切れたデータ・不正なデータはエラーになる(固まらない)', () => {
  assert.throws(() => decodeCbor(hex('')), /truncated/);
  assert.throws(() => decodeCbor(hex('6449')), /truncated/);
  assert.throws(() => decodeCbor(hex('1903')), /truncated/);
  assert.throws(() => decodeCbor(hex('ff')), /break/);
  assert.throws(() => decodeCbor(hex('9affffffff')), /too long/); // 要素数 約43億の配列
  assert.throws(() => decodeCbor(hex('baffffffff')), /too long/);
  assert.throws(() => decodeCbor(hex('1c')), /additional info/);
});

test('深すぎる入れ子はエラーになる', () => {
  const deep = new Uint8Array(1000).fill(0x81); // 「要素1つの配列」が1000段
  assert.throws(() => decodeCbor(deep), /too deep/);
});
