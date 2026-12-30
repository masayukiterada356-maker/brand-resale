// メルカリ：jp.mercari.com/sell/create に下書きを作る

import {
  ensureLoggedIn, fillField, chooseSelect, walkTree, clickDraftButton,
  pause, firstVisible, byText, bestMatch, StepError,
} from './common.mjs';
import { bestBrand } from '../lib/util.mjs';

export const name = 'メルカリ';
const ID = /\/item\/(m\d{6,})/;
export const URL = 'https://jp.mercari.com/sell/create';

const CONDITION_NO = {
  '新品、未使用': 1, '未使用に近い': 2, '目立った傷や汚れなし': 3, 'やや傷や汚れあり': 4, '傷や汚れあり': 5, '全体的に状態が悪い': 6,
};
const onCreate = (page) => /\/sell\/create/.test(page.url());

// 出品画面の「〜を選択する」を押す（押すと別の画面に切り替わる）
// まず行き先（href）でリンクを探す。なければ文字で探し、一番内側の要素を押す。画面が切り替わったかも確かめる
async function openPicker(page, text, hrefPart) {
  let el = null;
  if (hrefPart) {
    for (const a of await page.locator(`a[href*="${hrefPart}"]`).all()) {
      if (await a.isVisible().catch(() => false)) { el = a; break; }
    }
  }
  if (!el && text) {
    const loc = page.locator('a, button, [role="button"]').filter({ hasText: text });
    for (let i = (await loc.count()) - 1; i >= 0; i--) {
      if (await loc.nth(i).isVisible().catch(() => false)) { el = loc.nth(i); break; }
    }
  }
  if (!el) return false;
  await el.scrollIntoViewIfNeeded().catch(() => {});
  await el.click();
  await page.waitForURL((u) => !/\/sell\/create/.test(String(u)), { timeout: 8000 }).catch(() => {});
  await pause(1500, 2500);
  if (onCreate(page)) throw new StepError(text || 'ブランド', '押しても選ぶ画面に切り替わりませんでした');
  return true;
}

async function backToCreate(page) {
  if (onCreate(page)) return;
  await page.goBack().catch(() => {});
  await pause(1500, 2500);
  if (!onCreate(page)) { await page.goto(URL, { waitUntil: 'domcontentloaded' }); await pause(2500, 3500); }
}

export async function createDraft(page, item, p, files, notes) {
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await pause(3000, 4500);
  await ensureLoggedIn(page, /login|signin/, name);

  // 「AI出品サポート（自動入力）」を切る。青い吹き出しも閉じる（ほかのボタンの上にかぶるため）
  await turnOffAi(page, notes);

  // 選ぶ画面（カテゴリ・状態・配送）は別の画面に切り替わるので、写真や文字より先に済ませる
  // カテゴリ（失敗しても下書きは作り、手で直してもらう）
  try {
    if (!(await openPicker(page, 'カテゴリー', '/sell/categories'))) {
      throw new StepError('カテゴリ', '選ぶボタンが見つかりません');
    }
    const r = await walkTree(page, item.category,
      async () => {
        const all = await page.locator('main a[href*="/sell/categories"], main a[href*="/sell/create"]').all();
        const vis = [];
        for (const a of all) {
          const t = (await a.innerText().catch(() => '')).trim();
          if (t && (await a.isVisible().catch(() => false))) vis.push(a);
        }
        return vis;
      },
      async () => onCreate(page), { maxDepth: 6 });
    if (!r.ok || !r.chosen.length) throw new StepError('カテゴリ', `最後まで選べませんでした（${r.chosen.join(' > ')}／最後に出ていた選択肢：${(r.seen || []).join('、')}）`);
    notes.push(`カテゴリ：${r.chosen.join(' > ')}`);
  } catch (e) {
    notes.push(`要確認 ${e.message}`);
  }
  await backToCreate(page);
  await closePopups(page);

  // ブランド（カテゴリによっては出てこない）
  try {
    if (!(await openPicker(page, null, '/sell/brands'))) notes.push('要確認 ブランドの欄が見つかりませんでした');
    else {
      const box = await firstVisible(page, ['input[type="search"]', 'input[placeholder*="ブランド"]', 'main input[type="text"]', 'input[type="text"]'], 5000);
      if (!box) throw new StepError('ブランド', '検索欄が見つかりません');
      await box.fill(item.brand);
      await pause(2000, 3000);
      const opts = [];
      for (const o of await page.locator('main a, main li, main button').all()) {
        if (await o.isVisible().catch(() => false)) opts.push(o);
      }
      const texts = await Promise.all(opts.map((o) => o.innerText().catch(() => '')));
      const i = bestBrand(item.brand, texts);
      if (i < 0) throw new StepError('ブランド', `「${item.brand}」が候補にありません`);
      await opts[i].click();
      await pause(1800, 2800);
    }
  } catch (e) {
    notes.push(`要確認 ${e.message}`);
  }
  await backToCreate(page);

  // 商品の状態：「商品の状態を選択する」→ 状態の画面で選ぶ
  try {
    if (!(await openPicker(page, '商品の状態', '/sell/conditions'))) {
      throw new StepError('商品の状態', '選ぶ場所が見つかりません');
    }
    const no = CONDITION_NO[item.condition] ?? 3;
    let opt = page.locator(`a#condition-${no}-row`).first();
    if (!(await opt.isVisible().catch(() => false))) opt = await byText(page, 'a, li', item.condition, { exact: false });
    if (!opt) throw new StepError('商品の状態', `「${item.condition}」が見つかりません`);
    await opt.click();
    await pause(1800, 2800);
  } catch (e) {
    notes.push(`要確認 ${e.message}`);
  }
  await backToCreate(page);

  // 写真：画面に見えない入れ口（data-testid="photo-upload"）へ直接入れる
  {
    const input = page.locator('input[type="file"][data-testid="photo-upload"], input[type="file"]').first();
    await input.waitFor({ state: 'attached', timeout: 15000 }).catch(() => {});
    if (!(await input.count())) throw new StepError('写真', '写真を入れる場所が見つかりません');
    await input.setInputFiles(files.slice(0, p.max_photos));
    await pause(4000 + Math.min(files.length, p.max_photos) * 1500, 6000 + Math.min(files.length, p.max_photos) * 1500);
    const next = await byText(page, '[role="dialog"] button', '次へ');
    if (next && await next.isEnabled().catch(() => false)) { await next.click().catch(() => {}); await pause(2000, 3000); }
    await closePopups(page);
  }

  await fillField(page, '商品名', ['input[name="name"]', page.getByLabel('商品名', { exact: true })], item.title);
  await fillField(page, '商品の説明', ['textarea[name="description"]', page.getByLabel('商品の説明')], item.description);

  // 配送料の負担・発送までの日数・発送元の地域
  //   配送料の負担を変えると、配送の方法が消えてしまうので、すでに「送料込み」なら触らない。配送の方法はこの後で選ぶ
  try {
    if ((await page.locator('select[name="shippingPayer"]').inputValue().catch(() => '')) !== '2') {
      await chooseSelect(page, '配送料の負担', ['select[name="shippingPayer"]'], { value: 2 });
    }
  } catch (e) { notes.push(`要確認 ${e.message}`); }
  try { await chooseSelect(page, '発送までの日数', ['select[name="shippingDuration"]'], { label: p.shipping.days }); } catch (e) { notes.push(`要確認 ${e.message}`); }
  try { await chooseSelect(page, '発送元の地域', ['select[name="shippingFromArea"]'], { label: p.shipping.from }); } catch (e) { notes.push(`要確認 ${e.message}`); }

  // 販売形式：「販売価格を決めて出品」（オークションではない）
  const fixed = page.locator('input[name="listingType"][value="setPrice"]');
  if (await fixed.count() && !(await fixed.isChecked().catch(() => true))) await fixed.check({ force: true }).catch(() => {});

  // 配送の方法：らくらくメルカリ便 →「更新する」。戻った後、選べたかを確かめる
  try {
    if (!(await openPicker(page, '配送の方法', '/sell/shipping_methods'))) throw new StepError('配送の方法', '選ぶ場所が見つかりません');
    {
      const want = page.getByText(p.shipping.method, { exact: false }).first();
      if (await want.isVisible().catch(() => false)) { await want.click(); await pause(800, 1500); }
      const radio = page.locator('input[name="selectedShippingMethod"]:checked');
      if (!(await radio.count())) {
        const first = page.locator('input[name="selectedShippingMethod"]').first();
        await first.check({ force: true }).catch(() => {});
      }
      const up = await byText(page, 'button', '更新する');
      if (!up) throw new StepError('配送の方法', '「更新する」ボタンが見つかりません');
      await up.click({ timeout: 10000 }).catch(() => up.dispatchEvent('click'));
      await page.waitForURL((u) => /\/sell\/create/.test(String(u)), { timeout: 10000 }).catch(() => {});
      await pause(1800, 2800);
    }
    await backToCreate(page);
    const err = await page.getByText('配送の方法を選択してください').first().isVisible().catch(() => false);
    const box = (await page.locator('a[href*="/sell/shipping_methods"]').last().locator('xpath=..').innerText().catch(() => '')).trim().replace(/\s+/g, ' ');
    if (err || /配送の方法を選択する/.test(box)) throw new StepError('配送の方法', `選べていません（画面：${box.slice(0, 40) || 'なし'}）`);
    notes.push(`配送：${box.slice(0, 40)}`);
  } catch (e) {
    notes.push(`要確認 ${e.message}`);
  }
  await backToCreate(page);
  await closePopups(page);

  await fillField(page, '販売価格', ['input[name="price"]', '[data-testid="price-text-input"]', page.getByLabel('販売価格')], p.price);

  // 再出品の時だけ「出品する」を押す（MASAさんの許可）。それ以外は下書き保存だけ
  // ブランドによって出る「画像は自分で撮影・作成しました」のチェック（MASAさんが撮った写真なので入れる）
  try {
    const consent = page.locator('input[data-testid="listing-alert-consent"]');
    if (await consent.count() && !(await consent.first().isChecked().catch(() => false))) {
      await consent.first().scrollIntoViewIfNeeded().catch(() => {});
      await consent.first().check({ force: true });
      await pause(400, 800);
      if (!(await consent.first().isChecked().catch(() => false))) throw new StepError('画像の確認', 'チェックが入りませんでした');
      notes.push('「画像は自分で撮影・作成しました」にチェック');
    }
  } catch (e) { notes.push(`要確認 ${e.message}`); }
  if (p.publish) return publishForm(page, notes, { formUrl: /\/sell\/create/, texts: ['出品する'], idPattern: ID, oldId: p.old_id });
  await clickDraftButton(page, '下書き保存');
  await page.waitForURL((u) => !/\/sell\/create/.test(String(u)), { timeout: 30000 }).catch(async () => {
    const err = await errorTexts(page);
    throw new StepError('下書き保存', `保存できたか確認できませんでした（画面が変わりません${err ? '：' + err : ''}）`);
  });
}

// 画面に出ている赤いエラーの文字をまとめる（原因を知らせるため）
async function errorTexts(page) {
  return page.evaluate(() => [...document.querySelectorAll('[role="alert"], [class*="rror"], [class*="aution"]')]
    .map((e) => (e.innerText || '').trim()).filter((t) => t && t.length < 80).slice(0, 4).join('／')).catch(() => '');
}

async function closePopups(page) {
  for (let i = 0; i < 3; i++) {
    const x = page.locator('[role="dialog"] button[aria-label*="閉じる"], [role="tooltip"] button, button[aria-label="close"], button[aria-label="閉じる"]').first();
    if (await x.isVisible().catch(() => false)) { await x.click().catch(() => {}); await pause(500, 900); } else break;
  }
  await page.keyboard.press('Escape').catch(() => {});
}

// AI自動入力のスイッチ（input[role=switch]）を切る
async function turnOffAi(page, notes) {
  try {
    const sw = page.locator('input[role="switch"]').first();
    await sw.waitFor({ state: 'attached', timeout: 8000 }).catch(() => {});
    if (!(await sw.count())) { notes.push('AI自動入力のスイッチは見つかりませんでした'); return; }
    const isOn = () => sw.evaluate((e) => e.getAttribute('aria-checked') === 'true' || e.checked === true);
    if (await isOn()) {
      // 見えない入れ物なので、まわりの見える部分を押す。だめなら直接切り替える
      await sw.evaluate((e) => (e.closest('label') || e.parentElement || e).click()).catch(() => {});
      await pause(800, 1500);
      if (await isOn()) { await sw.evaluate((e) => e.click()).catch(() => {}); await pause(800, 1500); }
      notes.push((await isOn()) ? '要確認 AI自動入力を切れませんでした' : 'AI自動入力を切りました');
    }
  } catch (e) { notes.push(`要確認 AI自動入力：${e.message}`); }
  await closePopups(page);
}

/* ---------- 値下げ ---------- */
import { scrapeListings, changePrice } from './price-common.mjs';
export const PLATFORM = 'メルカリ';
// 要確認：出品中の一覧のURL
export const LISTINGS_URL = 'https://jp.mercari.com/mypage/listings';
export function listListings(page) {
  return scrapeListings(page, {
    url: LISTINGS_URL,
    linkPattern: /jp\.mercari\.com\/(item|sell\/edit)\/m\d+/,
    idFrom: (h) => (/(m\d{6,})/.exec(h) || [])[1],
    toUrl: (id) => `https://jp.mercari.com/item/${id}`,
  });
}
export function dropPrice(page, item) {
  return changePrice(page, {
    editUrl: `https://jp.mercari.com/sell/edit/${item.external_id}`,
    priceSelectors: ['input[name="price"]', page.getByLabel('販売価格')],
    saveTexts: ['変更する', '更新する'],
  }, item);
}

// 要確認：編集画面の「出品を一時停止する」
import { stopListing } from './price-common.mjs';
export function stop(page, item) {
  return stopListing(page, { editUrl: `https://jp.mercari.com/sell/edit/${item.external_id}`, stopTexts: ['出品を一時停止する', '出品を一時停止'] }, item);
}

/* ---------- 再出品 ---------- */
import { readLabels, readImageUrls, readValue, publishForm, deleteListing } from './relist-common.mjs';
const itemUrl = (id) => `https://jp.mercari.com/item/${id}`;
const editUrl = (id) => `https://jp.mercari.com/sell/edit/${id}`;

// 古い出品の中身を読む（編集画面：商品名・説明文・価格／商品ページ：カテゴリ・ブランド・状態・写真）
export async function readListing(page, old) {
  await page.goto(editUrl(old.external_id), { waitUntil: 'domcontentloaded' });
  await pause(3000, 4500);
  await ensureLoggedIn(page, /login|signin/, name);
  await page.locator('input[name="name"]').first().waitFor({ timeout: 20000 }).catch(() => {});
  const title = await readValue(page, ['input[name="name"]']);
  const description = await readValue(page, ['textarea[name="description"]']);
  const price = Number((await readValue(page, ['input[name="price"]', '[data-testid="price-text-input"]'])).replace(/\D/g, '')) || null;
  await page.goto(itemUrl(old.external_id), { waitUntil: 'domcontentloaded' });
  await pause(3500, 5000);
  const lab = await readLabels(page);
  const images = await readImageUrls(page, {
    pattern: new RegExp(`photos/(${old.external_id})_(\\d+)`),
    toFull: (m) => `https://static.mercdn.net/item/detail/orig/photos/${m[1]}_${m[2]}.jpg`,
    oldId: old.external_id,
    order: (m) => Number(m[2]), // 写真の番号（_1, _2, …）の順に並べる
  });
  return { title, description, price, ...lab, images, referer: itemUrl(old.external_id) };
}

export function deleteOld(page, old) {
  return deleteListing(page, {
    openEdit: (p, o) => p.goto(editUrl(o.external_id), { waitUntil: 'domcontentloaded' }),
    itemUrl,
  }, old);
}
