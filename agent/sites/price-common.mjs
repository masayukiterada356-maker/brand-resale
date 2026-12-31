// 値下げで3つのフリマに共通の操作
// ※ 一覧・編集画面のURLと目印は、本物の画面で最初に確かめる必要がある（「要確認」と書いた所）

import { pause, sleep, firstVisible, byText, StepError } from './common.mjs';

const yenOf = (s) => {
  const m = /[¥￥]\s*([\d,]{3,})/.exec(s || '') || /([\d,]{3,})\s*円/.exec(s || '');
  return m ? Number(m[1].replace(/,/g, '')) : null;
};

// 出品中の一覧のページから、商品のリンク・タイトル・価格を集める（下までスクロールして全部読む）
// 1ページ分のカードを集める（商品のリンクから上にたどり、ほかの商品のリンクを含まない一番大きい枠の文字）
async function collectCards(page, linkPattern) {
  return page.$$eval('a[href]', (as, src) => {
    const re = new RegExp(src);
    return as.filter((a) => re.test(a.href)).map((a) => {
      let card = a;
      for (let k = 0; k < 8 && card.parentElement; k++) {
        const up = card.parentElement;
        const links = new Set([...up.querySelectorAll('a[href]')].filter((x) => re.test(x.href)).map((x) => x.href.split('?')[0]));
        if (links.size > 1) break;
        card = up;
      }
      return { href: a.href, text: (card.innerText || a.getAttribute('aria-label') || '').trim() };
    });
  }, linkPattern.source);
}

// 価格が後から出る画面（ラクマ）：価格が表示されるまで待つ
async function waitForPrices(page, linkPattern, maxMs) {
  const end = Date.now() + maxMs;
  while (Date.now() < end) {
    const cards = await collectCards(page, linkPattern);
    if (cards.length && cards.filter((c) => yenOf(c.text)).length >= Math.ceil(cards.length * 0.8)) return;
    await sleep(1000);
  }
}

// 出品中の一覧を全部読む：下までスクロール →「もっと見る」→ 次のページ、を繰り返す
export async function scrapeListings(page, { url, linkPattern, idFrom, toUrl, waitPriceMs = 0 }) {
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await pause(2500, 4000);
  const out = new Map();
  const add = (cards) => {
    for (const r of cards) {
      const id = idFrom(r.href);
      if (!id) continue;
      const lines = r.text.split('\n').map((x) => x.trim()).filter(Boolean);
      const title = lines.find((l) => !/^[¥￥\d,\s円]+$|いいね|コメント|公開停止|販売中|出品中|^\d+$|^編集$|^削除$/.test(l) && l.length > 3) || '';
      const prev = out.get(id);
      const paused = /公開停止|出品停止|一時停止中|非公開/.test(r.text) || prev?.paused || false;
      out.set(id, { external_id: id, title: title || prev?.title || '', price: yenOf(r.text) ?? prev?.price ?? null, url: toUrl(id), paused });
    }
  };

  for (let pageNo = 0; pageNo < 15; pageNo++) {
    // 下までスクロールし、「もっと見る」があれば押す
    for (let round = 0; round < 20; round++) {
      let lastCount = -1;
      for (let i = 0; i < 30; i++) {
        const n = await page.locator('a[href]').count();
        if (n === lastCount) break;
        lastCount = n;
        await page.mouse.wheel(0, 4000);
        await pause(800, 1400);
      }
      const more = await byText(page, 'button, a, div[role="button"]', 'もっと見る', { exact: false })
        || await byText(page, 'button, a, div[role="button"]', 'さらに表示', { exact: false });
      if (!more) break;
      await more.scrollIntoViewIfNeeded().catch(() => {});
      await more.click().catch(() => {});
      await pause(2000, 3000);
    }
    if (waitPriceMs) await waitForPrices(page, linkPattern, waitPriceMs);
    const before = out.size;
    add(await collectCards(page, linkPattern));

    // 次のページ（「»」「次へ」「次のページ」、または今のページ番号の次の数字）
    const next = await page.locator('a[rel="next"]').first().isVisible().catch(() => false) ? page.locator('a[rel="next"]').first()
      : await byText(page, 'a, button', '»') || await byText(page, 'a, button', '次へ', { exact: false })
        || await byText(page, 'a, button', '次のページ', { exact: false }) || await byText(page, 'a, button', String(pageNo + 2));
    if (!next || out.size === before) break; // 次がない、または新しい商品が増えなかった
    await next.scrollIntoViewIfNeeded().catch(() => {});
    await next.click().catch(() => {});
    await pause(2500, 4000);
  }
  return [...out.values()];
}

// 編集画面で価格を変える：今の価格が予定どおりか確かめてから、新しい価格を入れて保存
export async function changePrice(page, { editUrl, openEdit, priceSelectors, saveTexts, confirmTexts, confirmChecks = [], pickLast = false, waitLeave = false }, item) {
  if (editUrl) await page.goto(editUrl, { waitUntil: 'domcontentloaded' });
  else await openEdit(page, item);
  await pause(2000, 3500);
  const input = await firstVisible(page, priceSelectors, 10000);
  if (!input) throw new StepError('価格', '編集画面に価格の欄が見つかりません');
  const now = Number((await input.inputValue()).replace(/[^\d]/g, ''));
  if (item.current_price == null) {
    // 一覧で価格が読めないフリマ：編集画面の価格から100円下げる。損益分岐点を下回るなら下げない
    if (!now) throw new StepError('価格', '編集画面の価格が読めません');
    item.current_price = now;
    item.new_price = now - (item.step || 100);
    if (item.new_price < item.floor) return { status: 'floor', seen_price: now };
  } else if (now !== item.current_price) return { status: 'changed', seen_price: now };

  await input.scrollIntoViewIfNeeded();
  await input.click();
  await input.fill('');
  await input.fill(String(item.new_price));
  await pause(600, 1200);
  if (Number((await input.inputValue()).replace(/[^\d]/g, '')) !== item.new_price) throw new StepError('価格', '新しい価格が入りませんでした');

  // 保存のボタン →（確認の画面・ポップアップ）→ 最後のボタン
  const before = page.url();
  await clickStep(page, '保存', saveTexts, { last: pickLast });
  if (confirmTexts?.length) {
    await pause(2500, 3500);
    // 確認の画面で、決まったチェックボックスにチェックを入れる（例：ラクマの「お届け前鑑定」）
    for (const t of confirmChecks) await checkBox(page, t);
    await clickEnabled(page, '確認の画面', confirmTexts);
  } else if (waitLeave) {
    // 画面が切り替わるまで待つ（切り替わらなければ、もう一度だけ押す）
    if (!(await leftPage(page, before, 15000))) {
      await clickStep(page, '保存（2回目）', saveTexts, { last: true }).catch(() => {});
      if (!(await leftPage(page, before, 15000))) {
        const errs = await errorTexts(page);
        throw new StepError('保存', `「${saveTexts[0]}」を押しても画面が変わりません${errs.length ? `（画面の文：${errs.join('／')}）` : ''}`);
      }
    }
  }
  // ポップアップが出たら、その中の決定のボタンを押す
  await sleep(2500);
  const dlg = page.locator('[role="dialog"], [role="alertdialog"], .modal, [class*="Modal"], [class*="modal"]').filter({ hasText: /変更|更新|保存|OK|はい/ }).last();
  if (await dlg.isVisible().catch(() => false)) {
    const ok = dlg.locator('button, a').filter({ hasText: /^(\s*)(変更する|更新する|保存する|OK|はい|変更を保存する|この内容で変更する)(\s*)$/ }).last();
    if (await ok.isVisible().catch(() => false)) { await ok.click(); await sleep(3000); }
  }
  await sleep(2000);
  // 確かめる時：保存した直後の画面を記録し、編集画面を開き直して、新しい価格が保存されたかを見る
  if (item.verify) {
    if (item.afterSave) await item.afterSave(page).catch(() => {});
    if (editUrl) await page.goto(editUrl, { waitUntil: 'domcontentloaded' });
    else await openEdit(page, item);
    await pause(2500, 3500);
    const again = await firstVisible(page, priceSelectors, 10000);
    const saved = again ? Number((await again.inputValue()).replace(/[^\d]/g, '')) : null;
    if (saved !== item.new_price) throw new StepError('確認', `保存されていません（開き直した画面の価格：${saved ?? '読めない'}円）`);
  }
  return { status: 'done' };
}

// 出品を止める（メルカリ・ヤフーフリマは停止、ラクマは下書きに戻す）
// 「削除」は絶対に押さない。押す前にボタンの文字を確かめる
export async function stopListing(page, { editUrl, openEdit, stopTexts }, item) {
  if (editUrl) await page.goto(editUrl, { waitUntil: 'domcontentloaded' });
  else await openEdit(page, item);
  await pause(2000, 3500);
  let btn = null;
  for (const t of stopTexts) { btn = await byText(page, 'button, a, input[type=submit]', t, { exact: false }); if (btn) break; }
  if (!btn) throw new StepError('停止', `「${stopTexts.join('」「')}」のボタンが見つかりません（もう止まっている可能性があります）`);
  const label = ((await btn.innerText().catch(() => '')) || (await btn.getAttribute('value')) || '').trim();
  if (/削除/.test(label)) throw new StepError('停止', `押そうとしたボタンが削除です（${label}）。押しません`);
  await btn.scrollIntoViewIfNeeded();
  await pause(500, 1000);
  await btn.click();
  await sleep(2500);
  // 確認の画面（「停止する」「OK」など）
  for (const t of ['停止する', '下書きに戻す', 'OK', 'はい']) {
    const ok = await byText(page, '[role="dialog"] button, button', t);
    if (ok && (await ok.isVisible().catch(() => false))) {
      const l = (await ok.innerText().catch(() => '')).trim();
      if (!/削除/.test(l)) { await ok.click().catch(() => {}); await sleep(2500); }
      break;
    }
  }
  return { status: 'stopped', label };
}

// 画面に見えているボタンの文字（エラーの時に、どのボタンがあるかを知らせる）
// 編集画面で変えた内容を保存する（保存のボタン → 確認の画面でチェック → 最後のボタン）
export async function saveEditForm(page, { saveTexts, confirmTexts, confirmChecks = [] }) {
  await clickStep(page, '保存', saveTexts);
  await pause(2500, 3500);
  for (const t of confirmChecks) await checkBox(page, t);
  await clickEnabled(page, '確認の画面', confirmTexts);
  await sleep(4000);
}

export async function visibleButtons(page) {
  const texts = await page.$$eval('button, a[role="button"], input[type=submit]', (els) => els
    .filter((e) => e.offsetParent !== null)
    .map((e) => (e.innerText || e.value || '').trim().replace(/\s+/g, ' '))
    .filter((t) => t && t.length <= 20));
  return [...new Set(texts)].slice(0, 25);
}

// 決められた文字のボタンを1つ押す。危ないボタン（削除・停止・下書き・出品する）は押さない
async function clickStep(page, step, texts, { last = false } = {}) {
  let btn = null;
  for (const t of texts) {
    btn = last ? await lastByText(page, t) : await byText(page, 'button, input[type=submit], a', t);
    if (btn) break;
  }
  if (!btn) {
    const all = await visibleButtons(page).catch(() => []);
    throw new StepError(step, `「${texts.join('」「')}」のボタンが見つかりません（画面のボタン：${all.join('／')}）`);
  }
  const label = ((await btn.innerText().catch(() => '')) || (await btn.getAttribute('value')) || '').trim();
  if (/削除|停止|下書き|出品する/.test(label)) throw new StepError(step, `押そうとしたボタンが価格の保存ではありません（${label}）`);
  await btn.scrollIntoViewIfNeeded();
  await pause(500, 1000);
  await btn.click();
}

// 画面の一番下にある、文字がぴったり同じボタン（同じ文字のボタンが複数ある画面用）
async function lastByText(page, text) {
  const loc = page.locator('button, input[type=submit], a').filter({ hasText: new RegExp(`^\\s*${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`) });
  const n = await loc.count();
  let best = null;
  let bestY = -1;
  for (let i = 0; i < n; i++) {
    const el = loc.nth(i);
    if (!(await el.isVisible().catch(() => false))) continue;
    const box = await el.boundingBox().catch(() => null);
    const y = box ? box.y + (await page.evaluate(() => window.scrollY)) : 0;
    if (box && box.width > 40 && y > bestY) { best = el; bestY = y; }
  }
  return best;
}

// 画面（URL）が切り替わったか、確認のポップアップが出たか
async function leftPage(page, before, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (page.url() !== before) return true;
    if (await page.locator('[role="dialog"], [role="alertdialog"]').first().isVisible().catch(() => false)) return true;
    await sleep(500);
  }
  return false;
}

// 画面に出ているエラーの文
async function errorTexts(page) {
  const t = await page.$$eval('[role="alert"], [class*="error"], [class*="Error"], [class*="warning"]', (els) => els
    .filter((e) => e.offsetParent !== null).map((e) => (e.innerText || '').trim().replace(/\s+/g, ' ')).filter((x) => x && x.length < 80)).catch(() => []);
  return [...new Set(t)].slice(0, 5);
}

// 文字 text を含むチェックボックスにチェックを入れる（画面にない時は何もしない）
async function checkBox(page, text) {
  const byRole = page.getByRole('checkbox', { name: new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) });
  const label = page.locator('label').filter({ hasText: text });
  for (const loc of [byRole, label.locator('input[type=checkbox]')]) {
    const n = await loc.count().catch(() => 0);
    for (let i = 0; i < n; i++) {
      const box = loc.nth(i);
      if (await box.isChecked().catch(() => true)) continue;
      // 見えるところ（ラベル）を押す → だめなら箱そのものに入れる
      const lab = label.first();
      if (await lab.isVisible().catch(() => false)) await lab.click().catch(() => {});
      if (!(await box.isChecked().catch(() => false))) await box.check({ force: true }).catch(() => {});
      if (!(await box.isChecked().catch(() => false))) throw new StepError('確認の画面', `「${text}」のチェックを入れられませんでした`);
      await pause(600, 1200);
    }
    if (n) return true;
  }
  return false;
}

// 押せる状態のボタンだけを探して押す。灰色（押せない）なら、チェックの入っていない項目を書き出して知らせる
async function clickEnabled(page, step, texts) {
  const end = Date.now() + 10000;
  let disabled = null;
  while (Date.now() < end) {
    for (const t of texts) {
      const loc = page.locator('button, input[type=submit], a').filter({ hasText: new RegExp(`^\\s*${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`) });
      const n = await loc.count().catch(() => 0);
      for (let i = n - 1; i >= 0; i--) {
        const b = loc.nth(i);
        if (!(await b.isVisible().catch(() => false))) continue;
        if (await b.isEnabled().catch(() => false)) { await b.click(); return; }
        disabled = t;
      }
    }
    await sleep(500);
  }
  if (!disabled) return clickStep(page, step, texts); // 見つからない時は、今までどおり（ボタンの一覧を知らせる）
  const unchecked = await page.$$eval('input[type=checkbox]', (els) => els.filter((e) => !e.checked).map((e) => {
    const l = e.closest('label') || (e.id && document.querySelector(`label[for="${e.id}"]`)) || e.parentElement;
    return (l?.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 60);
  }).filter(Boolean)).catch(() => []);
  throw new StepError(step, `「${disabled}」が押せない状態です${unchecked.length ? `（チェックの入っていない項目：${unchecked.join('／')}）` : ''}`);
}
