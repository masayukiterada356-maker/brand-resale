import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scan, salePlan, unsalePlan, serial, rowValues } from '../src/sheet.js';

test('管理表：見出しの下の、最後に何か入っている行を探す（計算式だけの列J以降は見ない）', () => {
  const v = [[], ['', '', '', '', '', '', '', '合計在庫数'], [], ['プラットフォーム', '仕入れ日', '', '', '', '管理番号'], ['メルカリ', 1, '', '', '', 'A1', 'x'], ['', '', '', '', '', '', '']];
  const r = scan(v);
  assert.equal(r.head, 4); assert.equal(r.last, 5); assert.ok(r.mgmt.has('A1'));
});

test('管理表：計算式と間違えられる商品名には印を付ける', () => {
  assert.equal(rowValues({ mgmt_no: 'A', name: '=SUM(1)', cost: 1, purchase_date: '2026-12-27' }).fi[1], "'=SUM(1)");
});

test('売れた時：空いている所だけ書き、手で入れた所は変えない。メルカリ以外ならプラットフォームを書き換える', () => {
  const sale = { platform: 'ヤフーフリマ', sold_date: '2026-12-28', price: 10000, shipping: 750 };
  let p = salePlan(['メルカリ', '', '', ''], sale);
  assert.deepEqual(Object.keys(p.set).sort(), ['A', 'N', 'O', 'P']); assert.equal(p.set.A, 'ペイペイフリマ');
  p = salePlan(['セカスト', '', 9000, ''], sale);
  assert.equal(p.set.A, undefined); assert.deepEqual(p.kept, ['O']);
  p = salePlan(['メルカリ', '', '', ''], { ...sale, platform: 'メルカリ' });
  assert.equal(p.set.A, undefined);
  // 送料が変わった：前にアプリが書いた送料なら書き直す
  p = salePlan(['ペイペイフリマ', serial('2026-12-28'), 10000, 750], { ...sale, shipping: 1050 }, { N: serial('2026-12-28'), O: 10000, P: 750, A: 'ペイペイフリマ', prevA: 'メルカリ' });
  assert.deepEqual(p.set, { P: 1050 });
});

test('取り消し：アプリが書いた値のままの所だけ消して、プラットフォームを戻す', () => {
  const prev = { N: 46384, O: 10000, P: 750, A: 'ラクマ', prevA: 'メルカリ' };
  assert.deepEqual(unsalePlan(['ラクマ', 46384, 12000, 750], prev), { N: '', P: '', A: 'メルカリ' });
});
