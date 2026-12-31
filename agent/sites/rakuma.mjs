// ラクマ：fril.jp/item/new に下書きを作る
// 入力欄の名前と状態の番号は、これまでのスキル（flea-market-sheet-listing）で確かめたもの

import {
  ensureLoggedIn, fillField, chooseSelect, walkTree, clickDraftButton,
  pause, firstVisible, byText, bestMatch, StepError,
} from './common.mjs';
import { bestBrand } from '../lib/util.mjs';

export const name = 'ラクマ';
export const URL = 'https://fril.jp/item/new';

const STATUS = {
  '新品、未使用': 5, '未使用に近い': 4, '目立った傷や汚れなし': 6, 'やや傷や汚れあり': 3, '傷や汚れあり': 2, '全体的に状態が悪い': 1,
};

// 「カテゴリ」「ブランド」の見出しのすぐ後ろのボタン（最初は「指定なし」と書いてある）
const pickerButton = (page, label) => page.locator(`xpath=//label[normalize-space()="${label}"]/following::button[1]`).first();

async function dialogButtons(page) {
  const dlg = page.locator('[role="dialog"], [aria-modal="true"], .chakra-modal__content').last();
  const scope = (await dlg.count()) ? dlg : page;
  const vis = [];
  for (const a of await scope.locator('button, [role="button"], [role="option"]').all()) {
    const t = (await a.innerText().catch(() => '')).trim();
    if (!t || /^(指定なし|閉じる|戻る|キャンセル|×)$/.test(t)) continue;
    if (await a.isVisible().catch(() => false)) vis.push(a);
  }
  return vis;
}

// カテゴリの一覧は、押すと下に開いていく折りたたみ式（レディース ▼ → バッグ ▼ → トートバッグ）
// いま一番深く開いている段の、すぐ下の項目を返す。下にさらに段がある項目は「開くボタン」、最後の段は行そのもの
async function categoryOptions(page) {
  const dlg = page.locator('[role="dialog"]').last();
  const open = dlg.locator('[data-part="item"][data-state="open"]');
  const root = (await open.count())
    ? open.last().locator('xpath=./*[@data-part="item-content"]//*[@data-part="root"]').first()
    : dlg.locator('[data-part="root"]').first();
  const vis = [];
  for (const it of await root.locator('xpath=./*[@data-part="item"]').all()) {
    const trig = it.locator('xpath=./button[@data-part="item-trigger"]');
    const el = (await trig.count()) ? trig.first() : it;
    if (await el.isVisible().catch(() => false)) vis.push(el);
  }
  return vis;
}

const dialogOpen = (page) => page.locator('[role="dialog"], [aria-modal="true"]').first().isVisible().catch(() => false);

export async function createDraft(page, item, p, files, notes) {
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await pause(3000, 4500);
  await ensureLoggedIn(page, /login|signin|accounts\.rakuten/, name);

  // 写真：見えない入れ口（aria-label="画像を選択する"）へ直接入れる
  {
    const input = page.locator('input[type="file"][aria-label="画像を選択する"], input[type="file"]').first();
    await input.waitFor({ state: 'attached', timeout: 15000 }).catch(() => {});
    if (!(await input.count())) throw new StepError('写真', '写真を入れる場所が見つかりません');
    await input.setInputFiles(files.slice(0, p.max_photos));
    await pause(4000 + Math.min(files.length, p.max_photos) * 1200, 6000 + Math.min(files.length, p.max_photos) * 1200);
  }

  await fillField(page, '商品名', ['input[name="itemName"]'], [...item.title].slice(0, 65).join(''));
  await fillField(page, '説明文', ['textarea[name="detail"]'], item.description);

  // カテゴリ：見出し「カテゴリ」の横の「指定なし」を押すと一覧が開く
  try {
    const btn = pickerButton(page, 'カテゴリ');
    if (!(await btn.isVisible().catch(() => false))) throw new StepError('カテゴリ', '選ぶボタンが見つかりません');
    await btn.scrollIntoViewIfNeeded().catch(() => {});
    await btn.click();
    await pause(1500, 2500);
    if (!(await dialogOpen(page))) throw new StepError('カテゴリ', '一覧が開きませんでした');
    const r = await walkTree(page, item.category, () => categoryOptions(page),
      async () => !(await dialogOpen(page)), { maxDepth: 6 });
    if (!r.ok) throw new StepError('カテゴリ', `最後まで選べませんでした（${r.chosen.join(' > ')}／最後に出ていた選択肢：${(r.seen || []).join('、')}）`);
    const shown = (await btn.innerText().catch(() => '')).trim();
    if (!shown || shown === '指定なし') throw new StepError('カテゴリ', '選んだのに「指定なし」のままです');
    notes.push(`カテゴリ：${r.chosen.join(' > ')}`);
  } catch (e) {
    notes.push(`要確認 ${e.message}`);
    await page.keyboard.press('Escape').catch(() => {});
    await pause(500, 900);
  }

  // ブランド：見出し「ブランド」の横 → 検索して選ぶ
  try {
    const btn = pickerButton(page, 'ブランド');
    if (!(await btn.isVisible().catch(() => false))) throw new StepError('ブランド', '選ぶボタンが見つかりません');
    await btn.scrollIntoViewIfNeeded().catch(() => {});
    await btn.click();
    await pause(1200, 2000);
    const box = await firstVisible(page, ['input[placeholder="ブランド名で検索"]', '[role="dialog"] input'], 5000);
    if (!box) throw new StepError('ブランド', '検索欄が見つかりません');
    await box.fill(item.brand);
    await pause(2000, 3000);
    const opts = await dialogButtons(page);
    const texts = await Promise.all(opts.map((o) => o.innerText().catch(() => '')));
    const i = bestBrand(item.brand, texts);
    if (i < 0) throw new StepError('ブランド', `「${item.brand}」が候補にありません`);
    await opts[i].click();
    await pause(1000, 1800);
  } catch (e) {
    notes.push(`要確認 ${e.message}`);
    await page.keyboard.press('Escape').catch(() => {});
    await pause(500, 900);
  }

  await chooseSelect(page, '商品の状態', ['select[name="status"]'], { value: STATUS[item.condition] ?? 6 });
  // 配送料の負担：すでに「送料込み」なら触らない（選び直すと配送方法が「未定」に戻るため）
  if ((await page.locator('select[name="carriage"]').inputValue().catch(() => '')) !== '1') {
    await chooseSelect(page, '配送料の負担', ['select[name="carriage"]'], { value: 1 });       // 送料込み
  }
  // 配送方法：最初から「かんたんラクマパック」になっているかを確かめるだけ
  const method = await byText(page, 'button', p.shipping.method, { exact: false });
  if (!method) notes.push(`要確認 配送方法が「${p.shipping.method}」になっていません`);
  await chooseSelect(page, '発送日の目安', ['select[name="deliveryDate"]'], { value: 1 });   // 1〜2日
  await chooseSelect(page, '発送元の地域', ['select[name="deliveryArea"]'], { value: 23 });  // 愛知県
  try { await chooseSelect(page, '購入申請', ['select[name="requestRequired"]'], { value: 0 }); } catch { /* ない時はそのまま */ }

  await fillField(page, '販売価格', ['input[name="sellPrice"]'], p.price);

  // 再出品の時だけ「出品する」を押す（MASAさんの許可）。ラクマは「確認する」→ 確認の画面で「出品する」のこともある
  if (p.publish) {
    return publishForm(page, notes, { formUrl: /\/item\/new/, texts: ['出品する', '確認する'], confirmTexts: ['出品する', 'この内容で出品する'],
      confirmChecks: ['お届け前鑑定', '後から鑑定'], idPattern: /item\.fril\.jp\/([0-9a-f]{16,})/, oldId: p.old_id });
  }
  await clickDraftButton(page, '下書き保存');
  await page.waitForURL((u) => !/\/item\/new/.test(String(u)), { timeout: 30000 }).catch(async () => {
    const err = await page.evaluate(() => [...document.querySelectorAll('[role="alert"], [class*="rror"]')]
      .map((e) => (e.innerText || '').trim()).filter((t) => t && t.length < 80).slice(0, 4).join('／')).catch(() => '');
    throw new StepError('下書き保存', `保存できたか確認できませんでした（画面が変わりません${err ? '：' + err : ''}）`);
  });
}

/* ---------- 値下げ ---------- */
import { scrapeListings, changePrice } from './price-common.mjs';
export const PLATFORM = 'ラクマ';
// 要確認：出品中の一覧のURL
export const LISTINGS_URL = 'https://fril.jp/sell';
export function listListings(page) {
  return scrapeListings(page, {
    url: LISTINGS_URL,
    linkPattern: /(item\.fril\.jp\/[0-9a-f]{16,}|fril\.jp\/item\/[0-9a-z]{8,}\/edit)/,
    idFrom: (h) => (/item\.fril\.jp\/([0-9a-f]{16,})/.exec(h) || /fril\.jp\/item\/([0-9a-z]{8,})\/edit/.exec(h) || [])[1],
    toUrl: (id) => `https://item.fril.jp/${id}`,
    waitPriceMs: 25000, // ラクマは価格が出るまで時間がかかる
  });
}
export function dropPrice(page, item) {
  return changePrice(page, {
    editUrl: `https://fril.jp/item/${item.external_id}/edit`,
    priceSelectors: ['input[name="sellPrice"]'],
    // 編集画面の一番下は「下書きに保存する」「確認する」。確認する → 確認の画面で最後のボタン
    saveTexts: ['確認する'],
    confirmTexts: ['変更する', '更新する', 'この内容で変更する', 'この内容で更新する', '変更を保存する', '保存する'],
    // ブランド品の確認の画面：「お届け前鑑定」「後から鑑定」の対象であると確認済み にチェックを入れないと「更新する」が押せない
    confirmChecks: ['お届け前鑑定', '後から鑑定'],
  }, item);
}

// 要確認：編集画面の「下書きに戻す」
import { stopListing } from './price-common.mjs';
export function stop(page, item) {
  return stopListing(page, { editUrl: `https://fril.jp/item/${item.external_id}/edit`, stopTexts: ['下書きに戻す'] }, item);
}

/* ---------- 再出品 ---------- */
import { readLabels, readImageUrls, readPhotoCount, readValue, publishForm, deleteListing } from './relist-common.mjs';
const itemUrl = (id) => `https://item.fril.jp/${id}`;
const editUrl = (id) => `https://fril.jp/item/${id}/edit`;
const STATUS_NAME = Object.fromEntries(Object.entries(STATUS).map(([k, v]) => [String(v), k]));

export async function readListing(page, old) {
  await page.goto(editUrl(old.external_id), { waitUntil: 'domcontentloaded' });
  await pause(3000, 4500);
  await ensureLoggedIn(page, /login|signin|sign_in/, name);
  await page.locator('input[name="itemName"]').first().waitFor({ timeout: 20000 }).catch(() => {});
  const title = await readValue(page, ['input[name="itemName"]']);
  const description = await readValue(page, ['textarea[name="detail"]']);
  const price = Number((await readValue(page, ['input[name="sellPrice"]'])).replace(/\D/g, '')) || null;
  const condEdit = STATUS_NAME[await page.locator('select[name="status"]').inputValue().catch(() => '')] || '';
  // 写真は編集画面から読む（出品した時の順番で、その商品の写真だけが並ぶ）
  //   商品ページは写真がめくる形で順番がずれ、下に「おすすめ」のほかの商品の写真も出るので使わない
  const photoOpts = {
    pattern: /img\.fril\.jp\/img\/(\d+)\/[a-z]+\/([^?#]+)/,
    toFull: (m) => `https://img.fril.jp/img/${m[1]}/l/${m[2]}`,
    oldId: old.external_id, skipLinked: true, sameGroup: (m) => m[1],
  };
  const editImages = await readImageUrls(page, photoOpts);
  await page.goto(itemUrl(old.external_id), { waitUntil: 'domcontentloaded' });
  await pause(3500, 5000);
  const lab = await readLabels(page);
  const shown = await readPhotoCount(page);
  if (!editImages.length) throw new StepError('写真', '編集画面で写真が見つかりませんでした。順番がずれるので、商品ページの写真は使わず出品しません');
  const images = editImages;
  // 商品ページの「1 / 14」の枚数と合わなければ、ほかの写真が混ざっているかもしれないので出品しない
  if (shown && images.length !== shown) throw new StepError('写真', `写真の枚数が合いません（読めた写真 ${images.length}枚・商品ページの表示 ${shown}枚）。出品しません`);
  return { title, description, price, ...lab, condition: condEdit || lab.condition, images, referer: itemUrl(old.external_id) };
}

export function deleteOld(page, old) {
  return deleteListing(page, {
    // 削除は、編集画面ではなく商品の画面にある
    openEdit: (p, o) => p.goto(itemUrl(o.external_id), { waitUntil: 'domcontentloaded' }),
    deleteTexts: ['削除する'],
    itemUrl,
  }, old);
}

// 下書き「出品していた」から、商品名が同じ下書きを探して、文字・カテゴリ・ブランド・状態・値段を読む（何も保存しない）
const normTitle = (t) => String(t || '').replace(/[\s\u3000]+/g, '').slice(0, 30);
export async function readDraft(page, title) {
  await page.goto('https://fril.jp/draft', { waitUntil: 'domcontentloaded' });
  await pause(3000, 4500);
  await ensureLoggedIn(page, /login|signin|sign_in/, name);
  await page.locator('a[href="#after-selling-tab"]').first().click().catch(() => {});
  await pause(2500, 3500);
  for (let i = 0; i < 15; i++) {
    const more = page.locator('#after-selling-tab').getByText('続きを見る').first();
    if (!(await more.isVisible().catch(() => false))) break;
    await more.click().catch(() => {});
    await pause(2000, 3000);
  }
  const want = normTitle(title);
  const hits = await page.evaluate((want) => {
    const pane = document.querySelector('#after-selling-tab') || document;
    const norm = (t) => String(t || '').replace(/[\s\u3000]+/g, '').replace(/編集|削除/g, '');
    return [...pane.querySelectorAll('a[href*="/drafts/"][href$="/edit"]')].map((a) => {
      let row = a; for (let i = 0; i < 6 && row.parentElement; i++) { row = row.parentElement; if ((row.innerText || '').length > 15) break; }
      return { href: a.getAttribute('href'), text: norm(row.innerText) };
    }).filter((r) => r.text.includes(want)).map((r) => r.href);
  }, want);
  const uniq = [...new Set(hits)];
  if (!uniq.length) throw new StepError('下書き', `下書き「出品していた」に「${title}」が見つかりません`);
  if (uniq.length > 1) throw new StepError('下書き', `下書きに「${title}」が${uniq.length}件あります。どれか分からないので止めます`);
  const editUrl = new globalThis.URL(uniq[0], 'https://fril.jp').href;
  await page.goto(editUrl, { waitUntil: 'domcontentloaded' });
  await pause(3500, 5000);
  await page.locator('input[name="itemName"]').first().waitFor({ timeout: 20000 }).catch(() => {});
  const t = await readValue(page, ['input[name="itemName"]']);
  const description = await readValue(page, ['textarea[name="detail"]']);
  const price = Number((await readValue(page, ['input[name="sellPrice"]'])).replace(/\D/g, '')) || null;
  const condition = STATUS_NAME[await page.locator('select[name="status"]').inputValue().catch(() => '')] || '';
  const btnText = async (label) => ((await pickerButton(page, label).innerText().catch(() => '')) || '').trim().replace(/\s*>\s*/g, ' > ');
  const category = await btnText('カテゴリ');
  const brand = await btnText('ブランド');
  return { draft_url: editUrl, title: t, description, price, condition,
    category: category && category !== '指定なし' ? category : '', brand: brand && brand !== '指定なし' ? brand : '' };
}

// 出品中の商品のカテゴリだけを直す（編集画面 → カテゴリを選び直す → 確認する → 更新する）
import { saveEditForm } from './price-common.mjs';
export async function fixCategory(page, id, path) {
  const parts = String(path).split('>').map((x) => x.trim()).filter(Boolean);
  await page.goto(editUrl(id), { waitUntil: 'domcontentloaded' });
  await pause(3500, 5000);
  await ensureLoggedIn(page, /login|signin|sign_in/, name);
  const btn = pickerButton(page, 'カテゴリ');
  await btn.waitFor({ timeout: 20000 });
  const before = (await btn.innerText()).trim();
  await btn.scrollIntoViewIfNeeded().catch(() => {});
  await btn.click();
  await pause(1500, 2500);
  if (!(await dialogOpen(page))) throw new StepError('カテゴリ', '一覧が開きませんでした');
  const r = await walkTree(page, parts, () => categoryOptions(page), async () => !(await dialogOpen(page)), { maxDepth: 6, fallbacks: [] });
  const shown = (await btn.innerText().catch(() => '')).trim();
  if (!r.ok || !shown.includes(parts[parts.length - 1])) throw new StepError('カテゴリ', `選べませんでした（${r.chosen.join(' > ')}／${shown}）。保存していません`);
  await saveEditForm(page, { saveTexts: ['確認する'], confirmTexts: ['変更する', '更新する', 'この内容で変更する', 'この内容で更新する', '変更を保存する', '保存する'], confirmChecks: ['お届け前鑑定', '後から鑑定'] });
  await page.goto(editUrl(id), { waitUntil: 'domcontentloaded' });
  await pause(3500, 5000);
  const after = ((await pickerButton(page, 'カテゴリ').innerText().catch(() => '')) || '').trim();
  return { before, after, ok: after.includes(parts[parts.length - 1]) };
}
