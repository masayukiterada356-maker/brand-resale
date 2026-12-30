// ヤフーフリマ（PayPayフリマ）に下書きを作る
// 入力欄の目印は、これまでのスキル（flea-market-sheet-listing）で確かめたもの

import {
  ensureLoggedIn, fillField, walkTree, clickDraftButton,
  pause, firstVisible, byText, bestMatch, StepError,
} from './common.mjs';
import { bestBrand } from '../lib/util.mjs';
import { norm, log } from '../lib/util.mjs';

export const name = 'ヤフーフリマ';
export const URL = 'https://paypayfleamarket-sec.yahoo.co.jp/item/add?from=sellTop';

const REQUIRED = '選択してください（必須）';

// 選ぶ一覧は、画面の中に出てくる <li> の並び（開く前から見えていた <li> は除く）
async function visibleLiTexts(page) {
  return page.evaluate(() => [...document.querySelectorAll('li')]
    .filter((e) => e.offsetWidth || e.offsetHeight || e.getClientRects().length)
    .map((e) => (e.innerText || '').trim()));
}
// 開く前になかった、見えている <li> に目印を付けて返す（1つずつ調べると遅いので、まとめて調べる）
async function newOptions(page, before) {
  const n = await page.evaluate((seen) => {
    const skip = new Set(seen);
    document.querySelectorAll('li[data-agent-opt]').forEach((e) => e.removeAttribute('data-agent-opt'));
    let k = 0;
    for (const e of document.querySelectorAll('li')) {
      if (!(e.offsetWidth || e.offsetHeight || e.getClientRects().length)) continue;
      const t = (e.innerText || '').trim();
      if (!t || skip.has(t) || /^(カテゴリ一覧|戻る|閉じる)$/.test(t)) continue;
      e.setAttribute('data-agent-opt', String(k++));
    }
    return k;
  }, [...before]);
  return Array.from({ length: n }, (_, i) => page.locator(`li[data-agent-opt="${i}"]`));
}
const requiredCount = (page) => page.locator('div, button, span, p').filter({ hasText: new RegExp(`^\\s*${REQUIRED.replace(/[()（）]/g, '.')}\\s*>?\\s*$`) }).count();

// 本当に画面の一番上に見えているか（ヤフーは閉じたポップアップも画面の外に置いたままにしているため）
const ON_TOP = (e) => {
  const r = e.getBoundingClientRect();
  if (!r.width || !r.height) return false;
  const x = r.left + r.width / 2; const y = r.top + r.height / 2;
  if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return false;
  const hit = document.elementFromPoint(x, y);
  return !!hit && (hit === e || e.contains(hit) || hit.contains(e));
};

// ページの中で関数を動かす（onTop を一緒に渡す）。eval を使わないので、サイトの安全設定に止められない
const evalTop = (page, fn, arg) => page.evaluate(`(() => { const onTop = ${ON_TOP.toString()}; return (${fn.toString()})(onTop, ${JSON.stringify(arg)}); })()`);

// 一番上に見えているボタンだけを、文字で探して押す（見えていない物を押そうとして待たないように）
async function clickIfOnTop(page, text) {
  const i = await evalTop(page, (onTop, { text }) => {
    document.querySelectorAll('[data-agent-top]').forEach((e) => e.removeAttribute('data-agent-top'));
    for (const b of document.querySelectorAll('button')) {
      if ((b.innerText || '').trim() !== text) continue;
      b.scrollIntoView({ block: 'center' });
      if (onTop(b)) { b.setAttribute('data-agent-top', '1'); return true; }
    }
    return false;
  }, { text }).catch(() => false);
  if (!i) return false;
  await page.locator('[data-agent-top="1"]').click({ timeout: 3000 }).catch(() => {});
  return true;
}

async function closeModals(page) {
  // 最初に出るお知らせ（「今後は表示しない」「OK」）と、製品を選ぶ画面（「選択しない」）を閉じる
  for (let i = 0; i < 3; i++) {
    if (!(await clickIfOnTop(page, '選択しない')) && !(await clickIfOnTop(page, 'OK'))) return;
    await pause(700, 1200);
  }
}

// 画面にかぶっている物（固定表示の大きな部分）の文字：失敗した時に何が出ていたかを記録するため
async function coverText(page) {
  return page.evaluate(() => {
    const out = [];
    for (const e of document.querySelectorAll('body *')) {
      const st = getComputedStyle(e);
      if (st.position !== 'fixed' || !e.getClientRects().length) continue;
      const r = e.getBoundingClientRect();
      if (r.width * r.height < 60000) continue;
      const t = (e.innerText || '').trim().replace(/\s+/g, ' ');
      if (t) out.push(t.slice(0, 120));
    }
    return out.slice(0, 2).join(' ｜ ');
  }).catch(() => '');
}

async function openRequired(page) {
  const loc = page.locator('div, button, span, p').filter({ hasText: new RegExp(`^\\s*${REQUIRED.replace(/[()（）]/g, '.')}\\s*>?\\s*$`) });
  const n = await loc.count();
  // 一番内側（一番最後に見つかったもの）より、最初の行を押す
  for (let i = 0; i < n; i++) {
    const e = loc.nth(i);
    if (await e.isVisible().catch(() => false)) {
      await e.scrollIntoViewIfNeeded().catch(() => {});
      // 何かがかぶって押せない時は、その要素に直接「押した」と伝える
      await e.click({ timeout: 5000 }).catch(() => e.dispatchEvent('click'));
      return true;
    }
  }
  return false;
}

// 写真：「画像を追加する」を押してファイルを選ぶ。小さな画面が出た時は、その中の「パソコンから」などを押す
async function addPhotos(page, files) {
  const btn = await byText(page, 'button', '画像を追加する', { exact: false });
  if (!btn) throw new StepError('写真', '「画像を追加する」ボタンが見つかりません');
  await btn.scrollIntoViewIfNeeded().catch(() => {});
  const chooser = page.waitForEvent('filechooser', { timeout: 8000 }).catch(() => null);
  await btn.click();
  let fc = await chooser;
  if (!fc) {
    const input = page.locator('input[type="file"]').first();
    if (await input.count()) { await input.setInputFiles(files); return; }
    // 小さな画面（ダイアログ）が出た時だけ、その中の「パソコンから」などを探す。画面全体のボタンは押さない
    const dlg = page.locator('[role="dialog"], [aria-modal="true"]').last();
    if (!(await dlg.count()) || !(await dlg.isVisible().catch(() => false))) {
      throw new StepError('写真', '「画像を追加する」を押しても、ファイルを選ぶ画面が出ませんでした');
    }
    for (const b of await dlg.locator('button, label, a, [role="button"]').all()) {
      const t = (await b.innerText().catch(() => '')).trim();
      if (!/パソコン|PC|ファイル|アップロード/.test(t) || !(await b.isVisible().catch(() => false))) continue;
      const c2 = page.waitForEvent('filechooser', { timeout: 6000 }).catch(() => null);
      await b.click().catch(() => {});
      fc = await c2;
      if (fc) break;
      const inp = page.locator('input[type="file"]').first();
      if (await inp.count()) { await inp.setInputFiles(files); return; }
    }
    if (!fc) {
      const shown = (await dlg.innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 150);
      throw new StepError('写真', `ファイルを選ぶ画面が出ませんでした（出ていた画面：${shown}）`);
    }
  }
  await fc.setFiles(files);
}

// 「カテゴリはこちらですか」の候補の画面：一番合う候補を押す。合うものがなければ「他のカテゴリから選ぶ」を押す
// 返り値：選んだ候補の文字（選ばなかった時は null）
async function pickSuggestedCategory(page, path, waitMs = 1000) {
  // 見えている「カテゴリはこちらですか」を探す（同じ文字の見えない物もあるので、見えている物だけ。下から出てくるので少し待つ）
  const seen = async () => page.evaluate(() => [...document.querySelectorAll('body *')].some((e) => e.children.length <= 2
    && e.getClientRects().length > 0 && e.getBoundingClientRect().height > 0 && (e.innerText || '').trim() === 'カテゴリはこちらですか')).catch(() => false);
  let found = false;
  for (let i = 0; i < waitMs / 500 && !found; i++) { found = await seen(); if (!found) await pause(450, 550); }
  if (!found) return null;
  await pause(800, 1200); // 出てくる動きが終わるまで
  // 候補の行に目印を付ける。行の中の「>」は絵（アイコン）のこともあるので、文字の「>」には頼らない
  //   見出し（こちらですか）と「他のカテゴリから選ぶ」を除いた中で、文字のある兄弟が2つ以上並んでいる一番外側の要素＝候補の行
  const rows = await page.evaluate(() => {
    const bad = /こちらですか|他のカテゴリ/;
    const shown = (e) => e.getClientRects().length > 0 && !/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(e.tagName);
    const all = [...document.querySelectorAll('body *')].filter((e) => shown(e) && (e.innerText || '').includes('カテゴリはこちらですか'));
    let box = all[all.length - 1];
    while (box && !/他のカテゴリから選ぶ/.test(box.innerText || '')) box = box.parentElement;
    if (!box) return [];
    const ok = (e) => !!e && shown(e) && !!(e.innerText || '').trim() && !bad.test(e.innerText || '');
    const q = (e) => ok(e) && e !== box && !!e.parentElement && [...e.parentElement.children].filter(ok).length >= 2;
    const out = [];
    document.querySelectorAll('[data-agent-sug]').forEach((e) => e.removeAttribute('data-agent-sug'));
    for (const e of box.querySelectorAll('*')) {
      if (!q(e) || (box.contains(e.parentElement) && e.parentElement !== box && q(e.parentElement))) continue;
      e.setAttribute('data-agent-sug', String(out.length));
      out.push((e.innerText || '').trim().replace(/\s*\n\s*/g, ' ／ '));
    }
    return out;
  });
  const words = path.map(norm).filter(Boolean);
  const last = words[words.length - 1] || '';
  let best = -1; let score = 0;
  rows.forEach((t, i) => {
    const n = norm(t);
    const top = t.split(' ／ ')[0];
    let sc = words.filter((w) => n.includes(w)).length;
    if (last && n.endsWith(last)) sc += 2;      // 一番細かい分類が同じ
    if (/メンズ/.test(top) && !words.some((w) => w.includes('メンズ'))) sc -= 3; // レディースの物をメンズにしない
    if (sc > score) { score = sc; best = i; }
  });
  log(`  ヤフー：カテゴリの候補 ${rows.length}件 ${rows.slice(0, 5).join(' | ')}`);
  if (best >= 0 && score >= Math.min(3, words.length)) {
    const row = page.locator(`[data-agent-sug="${best}"]`);
    await row.click({ timeout: 5000 }).catch(() => row.dispatchEvent('click'));
    return rows[best];
  }
  const other = await byText(page, 'button, a, [role="button"]', '他のカテゴリから選ぶ', { exact: false });
  if (other) { await other.click(); await pause(1500, 2200); }
  return null;
}

export async function createDraft(page, item, p, files, notes) {
  const t0 = Date.now();
  const lap = (what) => log(`  ヤフー：${what}（${Math.round((Date.now() - t0) / 1000)}秒）`);
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await pause(3000, 4500);
  await ensureLoggedIn(page, /login\.yahoo|\/login/, name);
  await closeModals(page);

  const use = files.slice(0, p.max_photos);
  await addPhotos(page, use);
  lap('写真を入れました');
  await pause(4000 + use.length * 1500, 6000 + use.length * 1500);
  if (files.length > p.max_photos) notes.push(`写真は${p.max_photos}枚まで（残り${files.length - p.max_photos}枚は入れていません）`);
  await closeModals(page);

  await fillField(page, '商品名', ['input[placeholder="商品名を入力してください（必須）"]'], item.title);
  await closeModals(page);
  await fillField(page, '説明文', ['textarea[placeholder]'], item.description);
  lap('商品名と説明文を入れました');
  await closeModals(page);

  // カテゴリ：1つ目の「選択してください（必須）」→ 一覧から選ぶ
  try {
    const before = new Set(await visibleLiTexts(page));
    const cnt = await requiredCount(page);
    // 商品名を入れると「カテゴリはこちらですか」の候補が出ることがある。合うものがあればそれを選ぶ
    let picked = await pickSuggestedCategory(page, item.category);
    if (!picked && (await requiredCount(page)) >= cnt) {
      if (!(await openRequired(page))) throw new StepError('カテゴリ', '選ぶ場所が見つかりません');
      picked = await pickSuggestedCategory(page, item.category, 8000);
    }
    if (picked) {
      await pause(1000, 1600);
      if ((await requiredCount(page)) >= cnt) throw new StepError('カテゴリ', `候補（${picked}）を押しましたが、選ばれませんでした`);
      notes.push(`カテゴリ：${picked}`);
      throw null; // 選べたので一覧はたどらない
    }
    const r = await walkTree(page, item.category, () => newOptions(page, before),
      async () => (await requiredCount(page)) < cnt, { maxDepth: 6 });
    if (!r.ok) throw new StepError('カテゴリ', `最後まで選べませんでした（${r.chosen.join(' > ')}／最後に出ていた選択肢：${(r.seen || []).join('、')}）`);
    notes.push(`カテゴリ：${r.chosen.join(' > ')}`);
  } catch (e) {
    if (e) {
      const cov = await coverText(page);
      notes.push(`要確認 ${e.message}${cov ? `（かぶっていた画面：${cov}）` : ''}`);
      await page.keyboard.press('Escape').catch(() => {});
    }
  }
  await closeModals(page);

  lap('カテゴリが終わりました');
  // ブランド：入力欄がある時だけ（カテゴリによって出る）
  try {
    const box = await firstVisible(page, ['input[placeholder*="ブランド"]'], 3000);
    if (box) {
      const before = new Set(await visibleLiTexts(page));
      await box.fill(item.brand);
      await pause(2000, 2800);
      const vis = await newOptions(page, before);
      const texts = await Promise.all(vis.map((o) => o.innerText().catch(() => '')));
      const i = bestBrand(item.brand, texts);
      if (i < 0) throw new StepError('ブランド', `「${item.brand}」が候補にありません`);
      await vis[i].click();
      await pause(800, 1500);
    }
  } catch (e) {
    notes.push(`要確認 ${e.message}`);
  }
  await closeModals(page);

  // 商品の状態：残った「選択してください（必須）」→ 同じ表記を選ぶ
  try {
    // 状態の選択肢はポップアップで出ることがある。開く前から見えていた同じ文字は除き、新しく見えた物を押す
    // 状態の選択肢はポップアップで出る。一番上に見えている、同じ文字の行を押す
    // ヤフーの表記：新品、未使用 → 未使用
    const want = item.condition === '新品、未使用' ? '未使用' : item.condition;
    const findCond = () => evalTop(page, (onTop, { cond }) => {
      const n = (t) => String(t || '').normalize('NFKC').replace(/[\s、,]/g, '');
      document.querySelectorAll('[data-agent-cond]').forEach((e) => e.removeAttribute('data-agent-cond'));
      for (const e of document.querySelectorAll('body *')) {
        if (/^(SCRIPT|STYLE|OPTION|SELECT|TEXTAREA)$/.test(e.tagName) || !e.getClientRects().length) continue;
        if (n((e.innerText || '').trim().split('\n')[0]) !== n(cond)) continue;
        if ([...e.children].some((c) => n((c.innerText || '').trim().split('\n')[0]) === n(cond))) continue; // 一番内側だけ
        if (!onTop(e)) { e.scrollIntoView({ block: 'center' }); if (!onTop(e)) continue; }
        e.setAttribute('data-agent-cond', '1');
        return true;
      }
      return false;
    }, { cond: want }).catch(() => false);
    if (!(await openRequired(page))) throw new StepError('商品の状態', '選ぶ場所が見つかりません');
    let ok = false;
    for (let t = 0; t < 16 && !ok; t++) { await pause(450, 550); ok = await findCond(); }
    if (!ok) {
      const cov = await coverText(page);
      throw new StepError('商品の状態', `「${want}」が見つかりません${cov ? `（出ていた画面：${cov}）` : ''}`);
    }
    const target = page.locator('[data-agent-cond="1"]');
    await pause(600, 900); // 出てくる動きが終わるまで
    await target.click({ timeout: 5000 }).catch(() => target.dispatchEvent('click'));
    await pause(1000, 1600);
  } catch (e) {
    notes.push(`要確認 ${e.message}`);
    await page.keyboard.press('Escape').catch(() => {});
  }
  await closeModals(page);

  lap('商品の状態が終わりました');
  // 配送：おてがる配送・1〜2日・愛知県（最初からそうなっていれば触らない）
  try {
    const d = page.locator('select[name="timeToShip"]');
    if (await d.count() && (await d.inputValue()) !== 'ONE_TO_TWO_DAYS') await d.selectOption('ONE_TO_TWO_DAYS');
    const a = page.locator('select[name="prefectures"]');
    if (await a.count() && (await a.inputValue()) !== 'AICHI') await a.selectOption('AICHI');
  } catch (e) { notes.push(`要確認 発送の日数・地域：${e.message}`); }

  await fillField(page, '販売価格', ['input[type="tel"]'], p.price);
  // 値段の欄から離れて、販売手数料の計算（royalty）が終わるのを待つ
  //   ここで待たないと、「出品する」を押した時に計算が始まって画面が動き、押したことにならない
  {
    const fee = page.waitForResponse((r) => /\/items\/royalty/.test(r.url()), { timeout: 8000 }).catch(() => null);
    await page.locator('input[type="tel"]').first().press('Tab').catch(() => {});
    await fee;
    await pause(2000, 3000);
  }

  // 押した後にヤフーへ送った内容と返事を記録する（保存されない理由が画面に出ないため）
  const sent = [];
  const onRes = async (res) => {
    const req = res.request();
    if (req.method() === 'GET' || !/fetch|xhr/.test(req.resourceType())) return;
    let body = '';
    try { body = (await res.text()).replace(/\s+/g, ' ').slice(0, 200); } catch { /* 読めない時は空 */ }
    sent.push(`${req.method()} ${new globalThis.URL(res.url()).pathname} → ${res.status()} ${body}`);
  };
  // 再出品の時だけ「出品する」を押す（MASAさんの許可）
  if (p.publish) {
    page.on('response', onRes);
    // 押した後の、画面の中のエラーと、送ったもの全部（GETも）を記録する
    const errs = [], reqs = [];
    const onErr = (e) => errs.push(`例外 ${String(e.message || e).slice(0, 150)}`);
    const onCon = (m) => { if (m.type() === 'error' || m.type() === 'warning') errs.push(`${m.type()} ${m.text().slice(0, 150)}`); };
    const onReq = (r) => { if (!/\.(png|jpe?g|gif|webp|svg|css|woff2?)(\?|$)/.test(r.url())) reqs.push(`${r.method()} ${r.url().slice(0, 100)}`); };
    page.on('pageerror', onErr); page.on('console', onCon); page.on('request', onReq);
    const showDiag = () => { log(`  ヤフー：画面の中のエラー ${errs.slice(-6).join(' ｜ ') || 'なし'}`); log(`  ヤフー：送ったもの ${reqs.slice(0, 12).join(' ｜ ') || 'なし'}`); };
    const opts = { formUrl: /\/item\/add|\/edit/, texts: ['出品する', '確認する'], confirmTexts: ['出品する', 'この内容で出品する'],
      idPattern: /\/item\/(z\d{6,})/, oldId: p.old_id };
    try {
      try {
        return await publishForm(page, notes, opts);
      } catch (e) {
        // ヤフーに何も送っていない（＝出品されていない）時だけ、もう1回押す
        const posted = reqs.some((r) => /^(POST|PUT)/.test(r) && !/royalty|log|beacon|analytics/i.test(r));
        if (posted || !/\/item\/add|\/edit/.test(page.url())) throw e;
        log('  ヤフー：押したことになっていなかったので、もう1回押します');
        await pause(2000, 3000);
        return await publishForm(page, notes, opts);
      }
    } catch (e) {
      const toast = await evalTop(page, (onTop) => [...document.querySelectorAll('body *')]
        .filter((e) => e.children.length === 0 && onTop(e) && /エラー|できません|してください|失敗|確認/.test(e.innerText || ''))
        .map((e) => e.innerText.trim()).filter((t) => t.length < 100).slice(0, 4).join('／'), {}).catch(() => '');
      // 入力のチェックに引っかかっている欄（画面に出ないことがある）
      const invalid = await page.evaluate(() => [...document.querySelectorAll(':invalid, [aria-invalid="true"]')]
        .filter((e) => !/^(FORM|FIELDSET)$/.test(e.tagName))
        .map((e) => `${e.tagName}[${e.name || e.id || e.getAttribute('placeholder') || e.type}]=${String(e.value ?? '').slice(0, 20)} ${e.validationMessage || ''}`).slice(0, 10)).catch(() => []);
      const btnInfo = await page.evaluate(() => [...document.querySelectorAll('button')].filter((b) => (b.innerText || '').trim() === '出品する')
        .map((b) => `type=${b.type} disabled=${b.disabled} form=${!!b.form} ${b.getAttribute('aria-disabled') || ''}`)).catch(() => []);
      log(`  ヤフー：押した後の送信 ${sent.length}件 ${sent.join(' ｜ ') || '（何も送っていません）'}${toast ? '／画面：' + toast : ''}`);
      log(`  ヤフー：引っかかっている欄 ${invalid.join(' ｜ ') || 'なし'}／出品するボタン ${btnInfo.join(' ｜ ')}`);
      showDiag();
      throw e;
    } finally { page.off('response', onRes); page.off('pageerror', onErr); page.off('console', onCon); page.off('request', onReq); }
  }
  page.on('response', onRes);
  await clickDraftButton(page, '下書き保存');
  await page.waitForURL((u) => !/\/item\/add/.test(String(u)), { timeout: 30000 }).catch(async () => {
    page.off('response', onRes);
    const toast = await evalTop(page, (onTop) => [...document.querySelectorAll('body *')]
      .filter((e) => e.children.length === 0 && onTop(e) && /保存|下書き|エラー|できません|してください|失敗/.test(e.innerText || ''))
      .map((e) => e.innerText.trim()).filter((t) => t.length < 100 && t !== '下書きに保存する' && !/^入力を中断/.test(t)).slice(0, 4).join('／'), {}).catch(() => '');
    if (/下書き.*保存しました|保存しました/.test(toast)) return; // 画面はそのままでも保存できた
    log(`  ヤフー：押した後の送信 ${sent.length}件 ${sent.join(' ｜ ') || '（何も送っていません）'}`);
    const err = [toast, sent.length ? `送信：${sent.slice(-2).join(' ｜ ')}` : '送信なし'].filter(Boolean).join('／');
    throw new StepError('下書き保存', `保存できたか確認できませんでした（画面が変わりません${err ? '：' + err : ''}）`);
  });
}

/* ---------- 値下げ ---------- */
import { scrapeListings, changePrice } from './price-common.mjs';
export const PLATFORM = 'ヤフーフリマ';
// 出品中の一覧のURL（MASAさんに確かめてもらったもの）
export const LISTINGS_URL = 'https://paypayfleamarket.yahoo.co.jp/my/item/selling';
export function listListings(page) {
  return scrapeListings(page, {
    url: LISTINGS_URL,
    linkPattern: /paypayfleamarket(-sec)?\.yahoo\.co\.jp\/.*(item\/|itemId=)z\d+/,
    idFrom: (h) => (/(z\d{6,})/.exec(h) || [])[1],
    toUrl: (id) => `https://paypayfleamarket.yahoo.co.jp/item/${id}`,
  });
}
export function dropPrice(page, item) {
  // 商品ページの「編集」から編集画面を開く
  return changePrice(page, {
    openEdit: async (p, it) => {
      await p.goto(`https://paypayfleamarket.yahoo.co.jp/item/${it.external_id}`, { waitUntil: 'domcontentloaded' });
      await pause(2000, 3000);
      const edit = await byText(p, 'a, button', '編集する', { exact: false }) || await byText(p, 'a, button', '商品の編集', { exact: false });
      if (!edit) throw new StepError('編集', '商品ページに「編集」が見つかりません');
      await edit.click();
    },
    priceSelectors: ['input[type="tel"]', 'input[name="price"]'],
    // 一番下の赤い「変更する」を押し、画面が切り替わるのを待つ
    saveTexts: ['変更する'],
    pickLast: true,
    waitLeave: true,
  }, item);
}

// 要確認：商品ページの「編集」→「出品を停止する」
import { stopListing } from './price-common.mjs';
export function stop(page, item) {
  return stopListing(page, {
    openEdit: async (p, it) => {
      await p.goto(`https://paypayfleamarket.yahoo.co.jp/item/${it.external_id}`, { waitUntil: 'domcontentloaded' });
      await pause(2000, 3000);
      const edit = await byText(p, 'a, button', '編集する', { exact: false }) || await byText(p, 'a, button', '商品の編集', { exact: false });
      if (!edit) throw new StepError('編集', '商品ページに「編集」が見つかりません');
      await edit.click();
    },
    stopTexts: ['出品を停止する', '出品を停止', '公開を停止'],
  }, item);
}

/* ---------- 再出品 ---------- */
import { readLabels, readImageUrls, readPhotoCount, readValue, publishForm, deleteListing } from './relist-common.mjs';
const itemUrl = (id) => `https://paypayfleamarket.yahoo.co.jp/item/${id}`;
async function openEditFromItem(p, o) {
  await p.goto(itemUrl(o.external_id), { waitUntil: 'domcontentloaded' });
  await pause(2000, 3000);
  const edit = await byText(p, 'a, button', '編集する', { exact: false }) || await byText(p, 'a, button', '商品の編集', { exact: false });
  if (!edit) throw new StepError('編集', '商品ページに「編集」が見つかりません');
  await edit.click();
}

export async function readListing(page, old) {
  await page.goto(itemUrl(old.external_id), { waitUntil: 'domcontentloaded' });
  await pause(3500, 5000);
  const lab = await readLabels(page);
  const images = await readImageUrls(page, {
    // ヤフーの写真：…/item/画像の名前.jpg?… の形（同じ写真の大きさ違いは名前が同じ）
    //   出品者が入れた写真だけ（images.auctions.yahoo.co.jp/image/…）。ヤフーの宣伝の画像（/_next/static/…）は除く
    pattern: /images\.auctions\.yahoo\.co\.jp\/image\/.*\/([^/?#]+\.(?:jpe?g|png|webp))/i,
    toFull: (m, src) => src,
    oldId: old.external_id,
    skipLinked: true,
  });
  const shown = await readPhotoCount(page);
  if (shown && images.length !== shown) throw new StepError('写真', `写真の枚数が合いません（読めた写真 ${images.length}枚・商品ページの表示 ${shown}枚）。出品しません`);
  await openEditFromItem(page, old);
  await pause(3000, 4500);
  await ensureLoggedIn(page, /login\.yahoo|\/login/, name);
  await closeModals(page);
  const title = await readValue(page, ['input[placeholder="商品名を入力してください（必須）"]', 'input[name="title"]']);
  const description = await readValue(page, ['textarea[placeholder]', 'textarea']);
  const price = Number((await readValue(page, ['input[type="tel"]'])).replace(/\D/g, '')) || null;
  return { title, description, price, ...lab, images, referer: itemUrl(old.external_id) };
}

export function deleteOld(page, old) {
  return deleteListing(page, { openEdit: openEditFromItem, itemUrl }, old);
}
