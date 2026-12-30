// 自動の再出品で3つのフリマに共通の操作
//   ① 古い出品の中身（商品名・説明文・カテゴリ・ブランド・状態・写真）を読む
//   ② 出品画面に入れて「出品する」を押す（createDraft の最後を「出品する」にしたもの）
//   ③ 古い出品を削除する（削除は、古い出品の編集画面でだけ押す）
//
// MASAさんの許可（2026-12-28）：再出品の時だけ「出品する」「削除」を押してよい。値段は今の値段＋2,000円

import { writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pause, sleep, byText, StepError } from './common.mjs';
import { log } from '../lib/util.mjs';

const LABELS = ['カテゴリー', 'カテゴリ', 'ブランド', '商品の状態'];

// 商品ページの「カテゴリー」「ブランド」「商品の状態」の横の文字を読む
export async function readLabels(page) {
  const raw = await page.evaluate((labels) => {
    const shown = (e) => e.getClientRects().length > 0;
    const out = {};
    for (const lab of labels) {
      const hits = [...document.querySelectorAll('th, dt, h2, h3, h4, span, div, p, td, li, label')]
        .filter((e) => shown(e) && (e.innerText || '').trim() === lab);
      for (const hit of hits) {
        // 見出しの次の兄弟、なければ親の文字から見出しを除いたもの
        let val = '';
        const sib = hit.nextElementSibling;
        // カテゴリのようにリンクが並んでいる時は、区切りが見えないことがあるので「>」でつなぐ
        const links = sib ? [...sib.querySelectorAll('a')].map((x) => (x.innerText || '').trim()).filter(Boolean) : [];
        if (links.length >= 2) val = links.join(' > ');
        else if (sib && (sib.innerText || '').trim()) val = sib.innerText.trim();
        else if (hit.parentElement) val = (hit.parentElement.innerText || '').trim().replace(lab, '').trim();
        if (val && val.length < 200) { out[lab] = val; break; }
      }
    }
    return out;
  }, LABELS).catch(() => ({}));
  const cat = raw['カテゴリー'] || raw['カテゴリ'] || '';
  return {
    category: cat.split(/\s*(?:\n|>|＞|›|»|\/)\s*/).map((s) => s.trim()).filter(Boolean),
    brand: (raw['ブランド'] || '').split('\n')[0].trim(),
    condition: (raw['商品の状態'] || '').split('\n')[0].trim(),
  };
}

// 商品ページの写真のURL（大きい写真だけ・同じ写真は1回・ほかの商品へのリンクの中の写真は除く）
//   order：写真の番号（あれば番号の順に並べる）／sameGroup：同じ商品の写真の印（一番多い印だけ残す）
export async function readImageUrls(page, { pattern, toFull, oldId, skipLinked = false, order = null, sameGroup = null }) {
  // 写真の一覧（サムネイルの列）を全部読み込ませるため、少し下まで見る
  await page.mouse.wheel(0, 600).catch(() => {});
  await sleep(1500);
  //   skipLinked：リンクの中の写真は全部除く（ヤフーはページの下に「ヤフオク!の商品」の写真が並ぶ）
  const list = await page.evaluate(([old, skip]) => [...document.querySelectorAll('img, source')].map((e) => {
    const a = e.closest('a');
    const href = a ? a.href : '';
    return { src: e.currentSrc || e.src || (e.srcset || '').split(' ')[0] || '', w: e.naturalWidth || 0,
      other: !!href && !href.includes(old) && (skip || /\/item\//.test(href)) };
  }), [oldId, skipLinked]).catch(() => []);
  const seen = new Map();
  for (const x of list) {
    if (!x.src || x.other) continue;
    const m = pattern.exec(x.src);
    if (!m) continue;
    const key = m.slice(1).join('/');
    if (!seen.has(key)) seen.set(key, { url: toFull(m, x.src), m, i: seen.size });
  }
  let got = [...seen.values()];
  if (sameGroup) {
    const count = new Map();
    for (const g of got) count.set(sameGroup(g.m), (count.get(sameGroup(g.m)) || 0) + 1);
    const top = [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    got = got.filter((g) => sameGroup(g.m) === top);
  }
  if (order) got.sort((a, b) => order(a.m) - order(b.m) || a.i - b.i);
  return got.map((g) => g.url);
}

// 商品ページの写真の枚数の表示（「1 / 14」など）。読めない時は null
export async function readPhotoCount(page) {
  return page.evaluate(() => {
    for (const e of document.querySelectorAll('span, div, p')) {
      if (e.children.length || !e.getClientRects().length) continue;
      const m = /^\s*\d+\s*\/\s*(\d+)\s*$/.exec(e.innerText || '');
      if (m) return Number(m[1]);
    }
    return null;
  }).catch(() => null);
}

export async function downloadImages(page, urls, dir, referer) {
  await mkdir(dir, { recursive: true });
  const files = [];
  for (const [i, u] of urls.entries()) {
    const res = await page.context().request.get(u, { headers: { referer } }).catch(() => null);
    if (!res || !res.ok()) { log(`  写真 ${i + 1}枚目を読めませんでした（${res ? res.status() : 'つながらない'}）`); continue; }
    const f = join(dir, `${String(i).padStart(2, '0')}.jpg`);
    await writeFile(f, await res.body());
    files.push(f);
  }
  return files;
}

// 入力欄の中身を読む（最初に見つかったもの）
export async function readValue(page, selectors) {
  for (const s of selectors) {
    const loc = page.locator(s).first();
    if (await loc.count().catch(() => 0)) {
      const v = await loc.inputValue().catch(() => '');
      if (v) return v;
    }
  }
  return '';
}

async function errorTexts(page) {
  return page.evaluate(() => [...document.querySelectorAll('[role="alert"], [class*="rror"], [class*="aution"]')]
    .map((e) => (e.innerText || '').trim()).filter((t) => t && t.length < 80).slice(0, 4).join('／')).catch(() => '');
}

const DONE_TEXT = /出品(が|を)?完了|出品しました|出品されました/;
const BAD_LABEL = /下書き|削除|停止|キャンセル|戻る/;

async function publishButton(page, texts, selector = 'button, input[type=submit], a') {
  for (const t of texts) {
    const b = await byText(page, selector, t);
    if (b && await b.isEnabled().catch(() => true)) {
      const label = ((await b.innerText().catch(() => '')) || (await b.getAttribute('value').catch(() => '')) || '').trim();
      if (!BAD_LABEL.test(label)) return { b, label };
    }
  }
  return null;
}

async function checkBoxByText(page, text) {
  const box = page.locator('label', { hasText: text }).locator('input[type=checkbox]').first();
  if (await box.count().catch(() => 0) && !(await box.isChecked().catch(() => true))) {
    await box.check({ force: true }).catch(async () => { await page.locator('label', { hasText: text }).first().click().catch(() => {}); });
    return true;
  }
  const lab = page.locator('label', { hasText: text }).first();
  if (await lab.count().catch(() => 0)) {
    const inner = lab.locator('input[type=checkbox]');
    if (!(await inner.count().catch(() => 0))) { await lab.click().catch(() => {}); return true; }
  }
  return false;
}

// 出品画面の最後：「出品する」を押して、出品できたことを確かめる。新しい出品のIDを返す
//   texts：最初に押すボタン（ラクマは「確認する」→ 確認の画面で「出品する」）
export async function publishForm(page, notes, { formUrl, texts = ['出品する'], confirmTexts = ['出品する', 'この内容で出品する'], confirmChecks = [], idPattern, oldId }) {
  // カテゴリや状態が選べていない時は、出品しない（間違った内容で公開しないため）
  const bad = notes.filter((n) => /要確認.*(カテゴリ|商品の状態|配送|ブランド|画像の確認)/.test(n));
  if (bad.length) throw new StepError('出品前の確認', `選べていない所があるので出品しません：${bad.join(' / ')}`);
  const first = await publishButton(page, texts);
  if (!first) throw new StepError('出品', `「${texts.join('」「')}」のボタンが見つかりません`);
  await first.b.scrollIntoViewIfNeeded().catch(() => {});
  await pause(600, 1200);
  // 人が押す確かめ（--manual）：ボタンは押さずに、MASAさんが押すのを待つ
  const manual = process.argv.includes('--manual');
  let how = '';
  if (manual) {
    await first.b.evaluate((b) => { b.style.outline = '6px solid #1e90ff'; b.style.outlineOffset = '4px'; }).catch(() => {});
    log('  ★ 青い枠の「出品する」を、Chromeの画面で1回だけ押してください（7分待ちます）');
    const until = Date.now() + 7 * 60e3;
    while (Date.now() < until) {
      await sleep(2500);
      const url = page.url();
      const body = await page.locator('body').innerText().catch(() => '');
      const idInUrl = (idPattern.exec(url) || [])[1];
      if (DONE_TEXT.test(body) || (idInUrl && idInUrl !== oldId && !formUrl.test(url))) break;
    }
  } else
  await first.b.click({ timeout: 10000 }).catch(async (e) => {
    how = `（ふつうに押せず直接伝えました：${String(e.message).split('\n')[0].slice(0, 80)}）`;
    await first.b.dispatchEvent('click');
  });
  if (!manual) log(`  「${first.label}」を押しました${how}`);

  const startAt = Date.now();
  const end = startAt + (manual ? 15000 : 90000);
  let clicked = 0;
  while (Date.now() < end) {
    await sleep(2500);
    const url = page.url();
    const body = await page.locator('body').innerText().catch(() => '');
    const idInUrl = (idPattern.exec(url) || [])[1];
    if (DONE_TEXT.test(body) || (idInUrl && idInUrl !== oldId && !formUrl.test(url))) {
      let id = idInUrl && idInUrl !== oldId ? idInUrl : null;
      if (!id) {
        // 完了の画面にある「商品ページ」へのリンクから（ほかの商品が並んでいない時だけ）
        const ids = new Set((await page.evaluate(() => [...document.querySelectorAll('[role="dialog"] a, main a')].map((a) => a.href)).catch(() => []))
          .map((h) => (idPattern.exec(h) || [])[1]).filter((x) => x && x !== oldId));
        if (ids.size === 1) id = [...ids][0];
      }
      return { id, url };
    }
    // まだ出品の画面のまま：入力のエラーが出ていれば、すぐやめる（同じ「出品する」を押し直さない）
    const onForm = formUrl.test(url);
    if (onForm && !manual && Date.now() - startAt > 6000) {
      // 赤い文字のエラーだけ（「選択してください」と書いてあるだけの空欄は数えない）
      const err = await page.evaluate(() => [...document.querySelectorAll('p, span, div')]
        .filter((e) => {
          if (e.children.length || !e.getClientRects().length) return false;
          const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(getComputedStyle(e).color) || [];
          const t = (e.innerText || '').trim();
          // 「必須」だけの見出しの印は数えない
          return +m[1] > 170 && +m[2] < 110 && +m[3] < 110 && t.length > 4 && /してください|できません|エラー/.test(t);
        })
        .map((e) => e.innerText.trim()).filter((t) => t.length < 60).slice(0, 3).join('／')).catch(() => '');
      if (err) throw new StepError('出品', `出品できませんでした（${err}）。新しい出品はできていません`);
    }
    // 確認の画面：チェックを入れて「出品する」（出品の画面のままなら、出てきた確認の窓の中のボタンだけ）
    for (const c of confirmChecks) if (await checkBoxByText(page, c)) await pause(400, 800);
    // 最初に「確認する」を押した時（ラクマなど）は、確認の画面の「出品する」を押してよい。最初が「出品する」なら、確認の窓の中だけ
    const twoStep = /確認/.test(first.label);
    const next = clicked < 2 && !manual ? await publishButton(page, confirmTexts, onForm && !twoStep ? '[role="dialog"] button, [role="alertdialog"] button, dialog button' : undefined) : null;
    if (next) {
      await next.b.scrollIntoViewIfNeeded().catch(() => {});
      await pause(600, 1200);
      await next.b.click({ timeout: 10000 }).catch(() => next.b.dispatchEvent('click'));
      clicked++;
      log(`  確認の画面で「${next.label}」を押しました`);
    }
  }
  const err = await errorTexts(page);
  throw new StepError('出品', `出品できたか確かめられませんでした${err ? '（' + err + '）' : ''}。フリマの出品一覧を見て、新しい出品ができていないか確かめてください`);
}

// 古い出品を削除する（古い出品の編集画面だけで押す）。消えたかを商品ページで確かめる
export async function deleteListing(page, { openEdit, itemUrl, deleteTexts = ['この商品を削除する', '商品を削除する', '出品を削除する', '削除する'] }, old) {
  await openEdit(page, old);
  await pause(2500, 3500);
  let btn = null;
  for (const t of deleteTexts) { btn = await byText(page, 'button, a, input[type=submit]', t); if (btn) break; }
  if (!btn) for (const t of deleteTexts) { btn = await byText(page, 'button, a', t, { exact: false }); if (btn) break; }
  if (!btn) throw new StepError('削除', `「${deleteTexts.join('」「')}」のボタンが見つかりません`);
  const label = ((await btn.innerText().catch(() => '')) || '').trim();
  if (!/削除/.test(label) || /出品する|下書き/.test(label)) throw new StepError('削除', `押そうとしたボタンが削除ではありません（${label}）`);
  await btn.scrollIntoViewIfNeeded().catch(() => {});
  await pause(600, 1200);
  // 「本当に削除しますか？」のブラウザの確認の窓が出たら「OK」
  const onDialog = (d) => { if (/削除/.test(d.message())) d.accept().catch(() => {}); else d.dismiss().catch(() => {}); };
  page.on('dialog', onDialog);
  await btn.click({ timeout: 10000 }).catch(() => btn.dispatchEvent('click'));
  await sleep(3000);
  // 確認（「削除する」「OK」「はい」）
  //   まず出てきた確認の窓の中だけを探す（画面にある別の「削除」ボタンを押さないため）
  //   ヤフーは窓の中の「OK」がリンク（a）の形
  const inDialog = ['[role="dialog"]', '[role="alertdialog"]', 'dialog', '[aria-modal="true"]'].flatMap((d) => [`${d} button`, `${d} a`, `${d} [role="button"]`]).join(', ');
  let confirmed = '';
  for (const t of ['削除する', '商品を削除する', 'OK', 'はい', '削除']) {
    const ok = await byText(page, inDialog, t);
    if (ok) { confirmed = t; await ok.click({ timeout: 8000 }).catch(() => ok.dispatchEvent('click')); break; }
  }
  if (!confirmed) {
    // 窓の印がない作りの時：あとから出てきたボタンのうち、最後のもの（ふつう窓は画面の最後に足される）
    for (const t of ['削除する', 'OK', 'はい']) {
      const all = page.locator('button, a, [role="button"]').filter({ hasText: new RegExp(`^\\s*${t}\\s*$`) });
      const n = await all.count();
      for (let i = n - 1; i >= 0; i--) {
        const b = all.nth(i);
        if (await b.isVisible().catch(() => false)) { confirmed = t; await b.click({ timeout: 8000 }).catch(() => b.dispatchEvent('click')); break; }
      }
      if (confirmed) break;
    }
  }
  log(`  削除：「${label}」→ 確認「${confirmed || '（窓なし）'}」`);
  await sleep(4000);
  page.off('dialog', onDialog);
  // 消えたかを確かめる
  const res = await page.goto(itemUrl(old.external_id), { waitUntil: 'domcontentloaded' }).catch(() => null);
  await pause(2500, 3500);
  const body = await page.locator('body').innerText().catch(() => '');
  const gone = (res && res.status() === 404) || /削除され|存在しません|見つかりません|公開されていません|お探しの(商品|ページ)/.test(body);
  return { verified: gone, label };
}
