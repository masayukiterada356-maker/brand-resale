// 自宅PCで動かす下書き作成プログラム
//   npm run login … 専用のChromeを開く。3つのフリマに1回だけログインしておく
//   npm run check … アプリにつながるか、ログインできているかを確かめる
//   npm run run   … 「出品文OK」の商品の下書きを作る（タスクスケジューラーから毎晩）
//   npm run price … 毎晩の値下げ（ラクマ19時・メルカリ21時・ヤフーフリマ22時。タスクスケジューラーから毎晩19時）
//   npm run check-stops … 止め忘れのチェック（PCを起動した時）：売れた商品がまだ出品中なら止める
//   npm run relist-test -- mercari … 出品から20日たった出品を1つだけ再出品して確かめる（うまくいったら毎晩の自動に入る）
//   （毎晩の npm run run の後に、自動の再出品もする）
//
// 絶対にしないこと：「出品する」「公開」「削除」を押すこと（下書き保存だけ）。
//   ただし再出品の時だけは、新しい出品の「出品する」と、古い出品の「削除」を押す（MASAさんの許可・2026-12-28）

import { readFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { App } from './lib/app.mjs';
import { log, sleep } from './lib/util.mjs';
import { LoginError } from './sites/common.mjs';
import { downloadImages } from './sites/relist-common.mjs';
import * as mercari from './sites/mercari.mjs';
import * as rakuma from './sites/rakuma.mjs';
import * as yahoo from './sites/yahoo.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SITES = { mercari, rakuma, yahoo };
const BY_PLATFORM = { 'メルカリ': mercari, 'ラクマ': rakuma, 'ヤフーフリマ': yahoo };

async function loadConfig() {
  const file = process.env.AGENT_CONFIG || join(HERE, 'config.json');
  if (!existsSync(file)) throw new Error(`設定ファイルがありません：${file}（config.example.json をコピーして作ってください）`);
  const cfg = JSON.parse(await readFile(file, 'utf8'));
  return { maxItemsPerRun: 5, platforms: ['mercari', 'rakuma', 'yahoo'], waitBetweenItemsSec: [60, 180], ...cfg };
}

// Chromeの場所を探す（ふつうに入れたChrome）
function findChrome(cfg) {
  const cands = [
    cfg.chromePath, process.env.AGENT_CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  return cands.find((p) => existsSync(p)) || null;
}

// ブラウザを開く
// ・ふだん：PCのChromeを「ふつうに」起動して（このプログラム専用のフォルダで）、あとからつなぐ
//   （プログラム用の特別な起動設定を付けると落ちるChromeがあるため）
// ・テストの時：AGENT_BROWSER_CHANNEL で、Playwrightの起動方法も選べる
async function openBrowser(cfg) {
  await mkdir(cfg.profileDir, { recursive: true });
  const channel = process.env.AGENT_BROWSER_CHANNEL ?? cfg.browserChannel ?? 'chrome';
  if (channel !== 'chrome') {
    const ctx = await chromium.launchPersistentContext(cfg.profileDir, {
      channel: channel === 'chromium' || channel === '' ? undefined : channel,
      headless: process.env.AGENT_HEADLESS === '1',
      viewport: null, locale: 'ja-JP', args: ['--start-maximized'], ignoreDefaultArgs: ['--enable-automation'],
    });
    await useFakeSites(ctx);
    return ctx;
  }

  const exe = findChrome(cfg);
  if (!exe) throw new Error('Chromeが見つかりません。config.json に "chromePath": "chrome.exe の場所" を書いてください');
  const port = cfg.debugPort || 9333;
  const child = spawn(exe, [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${cfg.profileDir}`,
    '--no-first-run', '--no-default-browser-check', '--start-maximized', '--lang=ja',
    // 画面が後ろに隠れていても遅くしない（Chromeは隠れた画面の動きを止めて節電するため、操作が何分もかかる）
    '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling',
    ...(process.env.AGENT_HEADLESS === '1' ? ['--headless=new'] : []),
    // Linuxの管理者（root）で動かす時だけ必要（テスト用の環境）。WindowsのPCでは付けない
    ...(process.platform === 'linux' && process.getuid?.() === 0 ? ['--no-sandbox'] : []),
    'about:blank',
  ], { stdio: 'ignore', detached: false });
  const exited = new Promise((r) => child.once('exit', r));

  // Chromeがつなげる状態になるまで待つ（最大30秒）
  let browser = null;
  for (let i = 0; i < 60 && !browser; i++) {
    await sleep(500);
    if (child.exitCode !== null) {
      throw new Error(`Chromeがすぐに終了しました（終了コード ${child.exitCode}）。ほかに「このプログラム専用のChrome」が開いていたら閉じてから、もう一度試してください`);
    }
    try { browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`); } catch { /* まだ */ }
  }
  if (!browser) { child.kill(); throw new Error('Chromeにつなげませんでした'); }
  const ctx = browser.contexts()[0];
  await useFakeSites(ctx);

  // 終わる時はChromeも閉じる。Chromeを手で閉じた時は ctx の close が起きる
  const origClose = ctx.close.bind(ctx);
  ctx.close = async () => {
    await browser.close().catch(() => {});
    if (child.exitCode === null) { child.kill(); }
    await Promise.race([exited, sleep(5000)]);
    return origClose().catch(() => {});
  };
  exited.then(() => ctx.emit?.('close'));
  ctx.waitForUserClose = () => exited;
  return ctx;
}

// テスト用：本物のフリマのかわりに test/fake-sites の練習用画面を出す
async function useFakeSites(ctx) {
  const dir = process.env.AGENT_FAKE_SITES;
  if (!dir) return;
  const map = { 'jp.mercari.com': 'mercari.html', 'fril.jp': 'rakuma.html', 'paypayfleamarket-sec.yahoo.co.jp': 'yahoo.html', 'paypayfleamarket.yahoo.co.jp': 'done.html', 'item.fril.jp': 'price.html' };
  // 値下げの画面（一覧・商品ページ・編集）は price.html
  const isPricePage = (u) => /\/mypage\/listings|fril\.jp\/sell$|\/my\/selling|\/my\/item\/selling|\/sell\/edit\/|\/item\/[^/]+\/edit|\/item\/edit|yahoo\.co\.jp\/item\/z\d+/.test(u);
  for (const [host, file] of Object.entries(map)) {
    await ctx.route(`https://${host}/**`, async (route) => {
      if (route.request().method() === 'POST') {
        await writeFile(join(dir, `posted_${host}.json`), route.request().postData() || '');
        return route.fulfill({ status: 200, body: 'ok' });
      }
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('.js')) {
        return route.fulfill({ contentType: 'text/javascript', body: await readFile(join(dir, path.split('/').pop()), 'utf8') });
      }
      const body = await readFile(join(dir, isPricePage(route.request().url()) ? 'price.html' : file), 'utf8');
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body });
    });
  }
}

async function screenshot(page, name) {
  const dir = join(HERE, 'logs');
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}_${name}.png`);
  await page.screenshot({ path: file, fullPage: true }).catch(() => {});
  return file;
}

async function cmdLogin(cfg) {
  const ctx = await openBrowser(cfg);
  for (const s of Object.values(SITES)) {
    const p = await ctx.newPage();
    await p.goto(s.URL).catch(() => {});
  }
  log('3つのフリマのタブを開きました。それぞれログインしてから、Chromeを閉じてください。');
  if (ctx.waitForUserClose) await ctx.waitForUserClose();
  else await new Promise((r) => ctx.on('close', r));
}

async function cmdCheck(cfg) {
  const app = new App(cfg);
  await app.ping();
  log('アプリ：つながりました');
  const items = await app.queue(20);
  log(`下書きを待っている商品：${items.length}点`);
  const ctx = await openBrowser(cfg);
  const page = ctx.pages()[0] || await ctx.newPage();
  for (const [key, s] of Object.entries(SITES)) {
    await page.goto(s.URL, { waitUntil: 'domcontentloaded' });
    await sleep(3000);
    const ok = !/login|signin|accounts\.rakuten|login\.yahoo/.test(page.url());
    log(`${s.name}：${ok ? 'ログインできています' : 'ログインが必要です（npm run login）'}`);
    if (!ok) await screenshot(page, `check_${key}`);
  }
  await ctx.close();
}

async function cmdRun(cfg, { test = false, platform = '' } = {}) {
  const app = new App(cfg);
  if (!test && !(await waitForNetwork(app, Date.now() + 4 * 3600e3))) return;
  const items = await app.queue(test ? 1 : cfg.maxItemsPerRun, { test, platform });
  if (!items.length) { log(test ? '確認に使える商品がありません（アプリで「確認して保存」した商品がない、または全部できています）' : '下書きを作る商品はありません'); return; }
  log(`${items.length}点の下書きを作ります`);

  const ctx = await openBrowser(cfg);
  const page = ctx.pages()[0] || await ctx.newPage();
  const work = join(HERE, 'work');
  try {
    for (const [n, item] of items.entries()) {
      log(`■ ${item.mgmt_no} ${item.title}`);
      const dir = join(work, item.mgmt_no);
      const files = await app.downloadImages(item, dir);
      log(`  写真 ${files.length}枚を用意しました`);

      for (const p of item.platforms) {
        if (!test && !cfg.platforms.includes(p.platform)) continue;
        const site = SITES[p.platform];
        const notes = [];
        try {
          await site.createDraft(page, item, p, files, notes);
          log(`  ${site.name}：下書きを保存しました ${notes.join(' / ')}`);
          await app.report(item.item_id, p.platform, true, notes.join(' / '));
        } catch (e) {
          const shot = await screenshot(page, `${item.mgmt_no}_${p.platform}`);
          // 画面の作りも保存（写真だけでは分からない時に送ってもらう）
          await writeFile(shot.replace(/\.png$/, '.html'), await page.content().catch(() => '')).catch(() => {});
          const msg = String(e.message).split('\n')[0].slice(0, 200); // 長い技術的な説明は1行目だけ
          log(`  ${site.name}：失敗 ${msg}（画面の記録：${shot}）`);
          if (notes.length) log(`  （途中の記録：${notes.join(' / ')}）`);
          await app.report(item.item_id, p.platform, false, [msg, ...notes].join(' / '));
          if (e instanceof LoginError) throw e; // ログイン切れは全部止める
          if (test && ctx.waitForUserClose) {
            // 1件だけの確認の時は、Chromeをそのままにして、手で「下書きに保存する」を押して確かめてもらう
            log('  Chromeはそのままにしています。画面を見て、手で「下書きに保存する」を押すとどうなるか確かめてください。終わったらChromeを閉じてください');
            await ctx.waitForUserClose();
            return;
          }
        }
        await sleep(5000 + Math.random() * 5000);
      }
      await rm(dir, { recursive: true, force: true });

      if (n < items.length - 1) {
        const [a, b] = cfg.waitBetweenItemsSec;
        const wait = (a + Math.random() * (b - a)) * 1000;
        log(`  次の商品まで ${Math.round(wait / 1000)}秒 待ちます`);
        await sleep(wait);
      }
    }
  } finally {
    await ctx.close();
  }
  log('終わりました');
}

// 再出品：出品から20日たった出品を、同じ写真・商品名・説明文で、今の値段＋2,000円で出し直す
//   ① 古い出品を読む → ② 新しく出品する →（できたら）③ 古い出品を削除する
//   ③ ができなかった時は古い出品を一時停止にする。それもできなければアプリに「二重に出ています」と知らせる
async function cmdRelist(cfg, { test = false, platform = '', draftOnly = false, mgmt = '' } = {}) {
  const release = await takeLock();
  if (!release) { log('再出品：値下げなどが動いているので、今回はしません'); return; }
  const app = new App(cfg);
  let ctx = null;
  try {
    const q = await app.relistQueue({ test, platform, mgmt });
    for (const [k, why] of Object.entries(q.skipped || {})) log(`再出品：${SITES[k]?.name || k}は${why}`);
    if (!q.items.length) { log(test ? '再出品：試せる出品がありません（出品から20日たった出品がない、またはアプリで結び付いていない）' : '再出品する出品はありません'); return; }
    log(`再出品：${q.items.length}件（出品から${q.settings.days}日・今の値段＋${q.settings.increase}円）`);
    ctx = await openBrowser(cfg);
    const page = ctx.pages()[0] || await ctx.newPage();
    for (const [n, it] of q.items.entries()) {
      const site = SITES[it.key];
      // 決めた時間（〜まで）を過ぎたら、そのフリマの残りは次の日に回す
      const nowJst = new Date(Date.now() + 9 * 3600e3).toISOString().slice(11, 16);
      if (it.until && nowJst >= it.until) { log(`再出品：${site.name}は${it.until}を過ぎたので、残りは明日にします`); continue; }
      const notes = [];
      const base = { key: it.key, item_id: it.item_id, old_external_id: it.external_id, test };
      let stage = '古い出品を読む';
      let published = null;
      // 古い出品を削除する（できなければ一時停止、それもできなければ「二重」と知らせる）
      const removeOld = async (published) => {
        try {
            const d = await site.deleteOld(page, it);
            if (!d.verified) throw new Error('削除を押しましたが、消えたか確かめられませんでした');
            log('  古い出品を削除しました');
            await app.relistResult({ ...base, stage: 'deleted', new_external_id: published.id || null, new_url: published.url || null });
          } catch (e) {
            log(`  古い出品を削除できませんでした：${e.message}。一時停止にします`);
            await screenshot(page, `relist_delete_${it.mgmt_no}_${it.key}`);
            try {
              await site.stop(page, it);
              await app.relistResult({ ...base, stage: 'stopped', new_external_id: published.id || null, message: `削除できず一時停止にしました：${e.message}` });
            } catch (e2) {
              log(`  一時停止もできませんでした：${e2.message}。同じ商品が2つ出ています。手で古い出品を消してください`);
              await app.relistResult({ ...base, stage: 'dup', new_external_id: published.id || null, message: `古い出品が残っています（削除：${e.message}／停止：${e2.message}）` });
            }
          }
      };
      // 前の回の続き：新しい出品はできたのに、PCが止まるなどして古い出品が残っている
      if (it.finish) {
        log(`■ 続き：${it.mgmt_no} ${site.name} 新しい出品はできています。古い出品を削除します`);
        try {
          if (!ctx) ctx = await openBrowser(cfg);
          if (it.new_external_id && site.readListing) {
            const nw = await site.readListing(page, { ...it, external_id: it.new_external_id, url: '' });
            if (!nw.title || nw.title !== it.title) throw new Error(`新しい出品が見つからないか、商品名が違います（${nw.title || 'なし'}）。古い出品は消しません`);
          }
          await removeOld({ id: it.new_external_id });
        } catch (e) {
          log(`  続きができませんでした：${e.message}`);
          await app.relistResult({ ...base, stage: 'dup', message: `続きができませんでした：${e.message}` }).catch(() => {});
        }
        continue;
      }
      log(`■ 再出品 ${it.mgmt_no} ${site.name} ${it.title}`);
      const dir = join(HERE, 'work', `relist_${it.external_id}`);
      try {
        const old = await site.readListing(page, it);
        log(`  古い出品：${old.price ?? '?'}円・写真${old.images.length}枚・カテゴリ「${old.category.join(' > ')}」・ブランド「${old.brand}」・状態「${old.condition}」`);
        if (!old.title || !old.description) throw new Error('古い出品の商品名か説明文が読めませんでした');
        if (!old.images.length) throw new Error('古い出品の写真が見つかりませんでした');
        // 写真は最大20枚。多すぎる時は、ほかの商品の写真が混ざっているので出品しない
        if (old.images.length > it.max_photos) throw new Error(`古い出品の写真が${old.images.length}枚読めました（最大${it.max_photos}枚）。ほかの商品の写真が混ざっているかもしれないので出品しません`);
        // 値段は必ず古い出品の画面から読む（アプリの記録は古いことがある）。読めない・安すぎる時は出品しない
        if (!old.price || old.price < 1000) throw new Error(`古い出品の値段が読めませんでした（${old.price ?? 'なし'}）。出品しません`);
        if (it.price > 0 && (old.price > it.price * 3 || old.price < it.price / 3)) throw new Error(`画面の値段（${old.price}円）がアプリの記録（${it.price}円）と大きく違うので、念のため出品しません`);
        const now = old.price;
        if (old.price && it.price && old.price !== it.price) notes.push(`画面の値段 ${old.price}円（アプリの記録は ${it.price}円）`);
        const price = now + it.increase;
        const files = await downloadImages(page, old.images.slice(0, it.max_photos), dir, old.referer);
        if (!files.length) throw new Error('古い出品の写真を保存できませんでした');
        log(`  写真 ${files.length}枚を用意しました。${now}円 → ${price}円で出品します`);
        const item = {
          item_id: it.item_id, mgmt_no: it.mgmt_no, title: old.title, description: old.description,
          brand: old.brand || it.brand || '', condition: old.condition || '目立った傷や汚れなし', category: old.category,
        };
        if (draftOnly) {
          // 確かめ用：「出品する」の代わりに下書きに保存して終わる（古い出品には触らない）
          stage = '下書きに保存する（確かめ用）';
          await site.createDraft(page, item, { platform: it.key, price, shipping: it.shipping, max_photos: it.max_photos, publish: false }, files, notes);
          log(`  確かめ用の下書きを保存しました ${notes.join(' / ')}`);
          await screenshot(page, `relist_draft_${it.mgmt_no}_${it.key}`);
          continue;
        }
        stage = '新しく出品する';
        const r = await site.createDraft(page, item, { platform: it.key, price, shipping: it.shipping, max_photos: it.max_photos, publish: true, old_id: it.external_id }, files, notes);
        published = r || {};
        log(`  新しく出品しました${published.id ? `（${published.id}）` : ''} ${notes.join(' / ')}`);
        await app.relistResult({ ...base, stage: 'published', new_external_id: published.id || null, title: old.title, old_price: now, new_price: price, message: notes.join(' / ') });

        stage = '古い出品を削除する';
        await removeOld(published);
      } catch (e) {
        const shot = await screenshot(page, `relist_${it.mgmt_no}_${it.key}`);
        await writeFile(shot.replace(/\.png$/, '.html'), await page.content().catch(() => '')).catch(() => {});
        const msg = String(e.message).split('\n')[0].slice(0, 200);
        log(`  ${stage}で失敗：${msg}（画面の記録：${shot}）`);
        if (notes.length) log(`  （途中の記録：${notes.join(' / ')}）`);
        if (!published && !draftOnly) await app.relistResult({ ...base, stage: 'error', title: it.title, message: [`${stage}：${msg}`, ...notes].join(' / ') }).catch(() => {});
        if (e instanceof LoginError) throw e;
        if (test && ctx.waitForUserClose && !process.argv.includes('--no-wait')) {
          log('  Chromeはそのままにしています。画面を見て確かめてください。古い出品は消していません。終わったらChromeを閉じてください');
          await ctx.waitForUserClose();
          ctx = null;
          return;
        }
      }
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      if (n < q.items.length - 1) await sleep(60000 + Math.random() * 60000);
    }
  } finally {
    if (ctx) await ctx.close();
    await release();
  }
  log('再出品：終わりました');
}

// 写真の出し直し：写真がずれた出品を、同じ商品のメルカリ（なければヤフーフリマ）の正しい写真で出し直す
//   商品名・説明文・カテゴリ・ブランド・状態・値段は今の出品のまま。出品できたら、ずれた出品を削除する
//   --check を付けると、読むだけ（出品も削除もしない）
const normT = (t) => String(t || '').replace(/[\s\u3000]+/g, '');
async function cmdRelistFix(cfg, { platform, mgmt, check, draft = false, categoryOverride = '' }) {
  const site = SITES[platform];
  if (!site || !mgmt) { log('使い方：node agent.mjs relist-fix rakuma --mgmt=管理番号,管理番号 [--check]'); return; }
  const release = await takeLock();
  if (!release) { log('写真の出し直し：値下げなどが動いているので、あとで試してください'); return; }
  const app = new App(cfg);
  let ctx = null;
  try {
    ctx = await openBrowser(cfg);
    const page = ctx.pages()[0] || await ctx.newPage();
    // 先に出品の一覧を読み直して、再出品した新しい出品をアプリで在庫に結び付ける
    const listings = await site.listListings(page);
    await app.sendListings(site.PLATFORM, listings, listings.length > 0);
    const q = await app.relistFix({ platform, mgmt, draft });
    for (const m of q.missing || []) log(`写真の出し直し：${m}`);
    for (const it of q.items) {
      const src = SITES[it.source.key];
      log(`■ 写真の出し直し ${it.mgmt_no} ${site.name}（正しい写真：${src.name}）${it.title}`);
      const dir = join(HERE, 'work', `fix_${it.external_id}`);
      try {
        const good = await src.readListing(page, { ...it, key: it.source.key, external_id: it.source.external_id, url: it.source.url || '' });
        const cur = draft ? await site.readDraft(page, it.title) : await site.readListing(page, it);
        if (draft) {
          log(`  下書き：${cur.draft_url}｜${cur.category}｜${cur.brand}｜${cur.condition}`);
          if (normT(cur.title) !== normT(it.title)) throw new Error(`下書きの商品名が違います（${cur.title}）`);
          if (!cur.category) throw new Error('下書きのカテゴリが読めませんでした');
        }
        log(`  ${src.name}の写真 ${good.images.length}枚／${draft ? '下書き' : `今の${site.name}の写真 ${cur.images.length}枚`}・${cur.price}円`);
        if (!good.images.length || good.images.length > it.max_photos) throw new Error(`${src.name}の写真が${good.images.length}枚で、使えません`);
        if (!cur.title || !cur.description || !cur.price) throw new Error(`今の${site.name}の出品の商品名・説明文・値段が読めませんでした`);
        if (check) { log('  （読むだけ：出品も削除もしていません）'); continue; }
        const files = await downloadImages(page, good.images, dir, good.referer);
        if (files.length !== good.images.length) throw new Error(`写真を全部保存できませんでした（${files.length}／${good.images.length}枚）`);
        const notes = [];
        const item = { item_id: it.item_id, mgmt_no: it.mgmt_no, title: cur.title, description: cur.description,
          brand: cur.brand || it.brand || '', condition: cur.condition || '目立った傷や汚れなし', category: String(categoryOverride || cur.category).split('>').map((x) => x.trim()).filter(Boolean) };
        const r = await site.createDraft(page, item, { platform: it.key, price: cur.price, shipping: it.shipping, max_photos: it.max_photos, publish: true, old_id: draft ? undefined : it.external_id }, files, notes);
        if (draft) {
          // 下書きから直した時：新しい出品は、出品一覧を読んだ時に同じ商品へ結び付く（削除するものはない）
          log(`  正しい写真で出品しました（新しい出品：${r?.id || '?'}・下書きはそのまま残しています） ${notes.join(' / ')}`);
        } else {
        const base = { key: it.key, item_id: it.item_id, old_external_id: it.external_id, test: true };
        await app.relistResult({ ...base, stage: 'published', new_external_id: r?.id || null, title: cur.title, old_price: cur.price, new_price: cur.price, message: `写真の出し直し（${src.name}の写真 ${files.length}枚） / ${notes.join(' / ')}` });
        log(`  正しい写真で出品しました ${notes.join(' / ')}`);
        const d = await site.deleteOld(page, it);
        if (!d.verified) throw new Error('写真がずれた出品の「削除」を押しましたが、消えたか確かめられませんでした。手で消してください');
        await app.relistResult({ ...base, stage: 'deleted', new_external_id: r?.id || null });
        log('  写真がずれた出品を削除しました');
        }
      } catch (e) {
        const shot = await screenshot(page, `fix_${it.mgmt_no}_${it.key}`);
        log(`  できませんでした：${String(e.message).split('\n')[0].slice(0, 200)}（画面の記録：${shot}）`);
        if (e instanceof LoginError) throw e;
      }
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  } finally {
    if (ctx) await ctx.close();
    await release();
  }
  log('写真の出し直し：終わりました');
}

// 毎晩の値下げ（フリマごとに時間帯と件数が決まっている）
//   ラクマ 19:00〜20:00・メルカリ 21:00〜22:00・ヤフーフリマ 22:00〜23:00（各50件・ランダム）
//   PCが動いていなかった時：ラクマ・ヤフーフリマは起動した時から取り戻す（ヤフーフリマが先）。メルカリは手動（アプリに一覧）
const DEFAULT_RULES = {
  rakuma:  { start: '19:00', end: '20:00', catchUp: true,  priority: 2 },
  mercari: { start: '21:00', end: '22:00', catchUp: false, priority: 1 },
  yahoo:   { start: '22:00', end: '23:00', catchUp: true,  priority: 0 },
};
const CATCH_UP_MIN_DEFAULT = 60; // 取り戻す時は、およそ1時間で終わるように間隔をあける

function at(hhmm, base = new Date()) {
  const [h, m] = String(hhmm).split(':').map(Number);
  const d = new Date(base); d.setHours(h, m || 0, 0, 0); return d.getTime();
}

async function takeLock() {
  const file = join(HERE, 'logs', 'price.lock');
  await mkdir(join(HERE, 'logs'), { recursive: true });
  try {
    const old = JSON.parse(await readFile(file, 'utf8'));
    let alive = false;
    try { process.kill(old.pid, 0); alive = true; } catch { /* 動いていない */ }
    // 動いている間は5分ごとに時刻を書き直す。30分以上書き直されていなければ、止まった後の残りとみなす
    if (alive && Date.now() - old.at < 30 * 60e3) return null;
  } catch { /* ロックなし */ }
  const touch = () => writeFile(file, JSON.stringify({ pid: process.pid, at: Date.now() })).catch(() => {});
  await touch();
  const timer = setInterval(touch, 5 * 60e3);
  return async () => { clearInterval(timer); await rm(file, { force: true }); };
}

// アプリとフリマにつながるか（会社のネットワークなどでは、つながらないことがある）
// つながらない時は5分ごとに確かめて待つ。until を過ぎたらあきらめる
async function waitForNetwork(app, until) {
  let told = false;
  for (;;) {
    try {
      await app.ping();
      if (process.env.AGENT_FAKE_SITES) return true; // 練習用の画面の時はフリマを確かめない
      const r = await fetch('https://jp.mercari.com/', { method: 'HEAD', signal: AbortSignal.timeout(15000) });
      if (r.status < 500) {
        if (told) log('ネットにつながりました。始めます');
        return true;
      }
    } catch { /* つながらない */ }
    if (Date.now() + 5 * 60e3 > until) { log('ネットにつながらないまま時間が過ぎたので、やめます'); return false; }
    if (!told) { log('アプリかフリマにつながりません（会社のネットワークなど）。5分ごとに確かめて待ちます'); told = true; }
    await sleep(5 * 60e3);
  }
}

async function cmdPrice(cfg) {
  // 日付が変わった後（0時〜値下げの時間の1時間前）に起動した時は、何もしないで終わる
  //   （20分ごとの起動し直しが0時すぎに動くと、19時まで「使用中」のまま待ち続けて、再出品などが動けなくなるため）
  if (!process.argv.some((a) => a.startsWith('--now'))) {
    const r0 = { ...DEFAULT_RULES, ...(cfg.priceRules || {}) };
    const first = Math.min(...cfg.platforms.filter((k) => r0[k]).map((k) => at(r0[k].start)));
    if (Number.isFinite(first) && Date.now() < first - 60 * 60e3) {
      log(`値下げの時間（${new Date(first).toTimeString().slice(0, 5)}〜）の前なので、今は何もしません`);
      return;
    }
  }
  const release = await takeLock();
  if (!release) { log('値下げはもう動いています（2つ目は止めます）'); return; }
  const app = new App(cfg);
  const rules = { ...DEFAULT_RULES, ...(cfg.priceRules || {}) };
  // 「今すぐ始める」：npm run price -- --now rakuma,yahoo
  // 指定したフリマは、時間帯を待たずに今から取り戻しとして始める（ヤフーフリマが先）。メルカリは指定できない
  const nowArg = process.argv.find((a) => a.startsWith('--now'));
  if (nowArg) {
    const list = (nowArg.split('=')[1] || process.argv[process.argv.indexOf(nowArg) + 1] || 'rakuma,yahoo').split(',').map((x) => x.trim());
    for (const k of list) {
      if (k === 'mercari') { log('メルカリは今すぐの値下げはできません（時間帯 21:00〜22:00 だけ）'); continue; }
      if (rules[k]) rules[k] = { ...rules[k], start: '00:00', end: '00:01', catchUp: true };
    }
    cfg.platforms = cfg.platforms.filter((k) => list.includes(k) && k !== 'mercari');
    log(`今すぐ始めます：${cfg.platforms.join('・')}`);
  }
  const dayEnd = at(cfg.priceDayEnd || '23:59');
  const keys = cfg.platforms.filter((k) => rules[k] && SITES[k]?.dropPrice);
  const st = Object.fromEntries(keys.map((k) => [k, { queue: null, remaining: null, deadline: 0, due: 0, listed: false, catchUpFrom: 0 }]));

  const windowOf = (k) => ({ s: at(rules[k].start), e: at(rules[k].end) });
  const isActive = (k, now) => {
    const w = windowOf(k);
    if (now >= w.s && now < w.e) return true;
    return rules[k].catchUp && now >= w.e && now < dayEnd; // 時間帯を過ぎても残っていれば取り戻す
  };
  const deadlineOf = (k, now) => {
    const w = windowOf(k);
    if (now < w.e) return w.e;
    // 取り戻し：ヤフーフリマが先。ラクマは、ヤフーフリマの取り戻しが終わる頃までずらす
    let from = now;
    if (k !== 'yahoo' && st.yahoo && isActive('yahoo', now) && (st.yahoo.remaining ?? 1) > 0) from = Math.max(from, st.yahoo.deadline || now);
    return Math.min(dayEnd, from + (cfg.catchUpMinutes ?? CATCH_UP_MIN_DEFAULT) * 60000);
  };
  const schedule = (k, now) => {
    const x = st[k];
    x.deadline = deadlineOf(k, now);
    const gap = Math.max(20000, (x.deadline - now) / ((x.queue?.length || 1) + 1));
    x.due = now + gap * (0.5 + Math.random());
  };

  let ctx = null;
  let page = null;
  let reopened = 0;
  const browser = async () => {
    if (!ctx) { ctx = await openBrowser(cfg); page = ctx.pages()[0] || await ctx.newPage(); }
    return page;
  };

  try {
    for (;;) {
      const now = Date.now();
      if (now >= dayEnd) { log('今日の値下げの時間は終わりました'); break; }

      // 時間帯に入ったフリマの準備（出品中の一覧を読む → 今日の計画）
      for (const k of keys) {
        const x = st[k];
        if (!isActive(k, now) || x.queue) continue;
        if (!(await waitForNetwork(app, dayEnd))) return;
        const site = SITES[k];
        // 今日の分がもう終わっていれば、Chromeを開かずに次へ（予定が何度も動いても大丈夫なように）
        const pre = await app.pricePlan(300, site.PLATFORM).catch(() => null);
        if (pre && !pre.items.length) {
          x.queue = []; x.remaining = 0;
          log(`${site.name}：今日の分は終わっています（${pre.done_today?.[site.PLATFORM] ?? 0}件済み）`);
          continue;
        }
        const p = await browser();
        try {
          const listings = await site.listListings(p);
          await ensureLoggedIn(p, site);
          const r = await app.sendListings(site.PLATFORM, listings, listings.length > 0);
          log(`${site.name}：出品中 ${r.received}件（結び付き ${r.linked}・確認待ち ${r.unlinked}）`);
        } catch (e) {
          log(`${site.name}：一覧を読めませんでした ${e.message}`);
          await screenshot(p, `list_${k}`);
          if (e instanceof LoginError) throw e;
        }
        const plan = await app.pricePlan(300, site.PLATFORM);
        x.queue = plan.items;
        x.remaining = plan.items.length;
        const w = windowOf(k);
        log(`${site.name}：今日 ${plan.done_today[site.PLATFORM]}件済み・これから ${plan.items.length}件${now >= w.e ? '（時間帯を過ぎたので取り戻し）' : ''}（下限に到達 ${plan.floor_hits}件）`);
        schedule(k, Date.now());
      }

      // 次にやるもの：予定時刻が一番早いもの（同じなら ヤフーフリマ → メルカリ → ラクマ）
      const ready = keys.filter((k) => st[k].queue?.length && isActive(k, now));
      const future = keys.filter((k) => !st[k].queue && windowOf(k).s > now && windowOf(k).s < dayEnd);
      if (!ready.length && !future.length) { log('今日の値下げは全部終わりました'); break; }
      if (!ready.length) {
        const next = Math.min(...future.map((k) => windowOf(k).s));
        await sleep(Math.min(next - now, 5 * 60000));
        continue;
      }
      ready.sort((a, b) => (st[a].due - st[b].due) || (rules[a].priority - rules[b].priority));
      const k = ready[0];
      if (st[k].due > now) { await sleep(Math.min(st[k].due - now, 60000)); continue; }

      if (!(await waitForNetwork(app, dayEnd))) return;
      if (!isActive(k, Date.now())) continue;
      const item = st[k].queue.shift();
      const site = SITES[k];
      const p = await browser();
      try {
        const r = await site.dropPrice(p, item);
        if (r.status === 'floor') {
          log(`  ${item.mgmt_no} ${item.platform}：今 ${r.seen_price}円。100円下げると損益分岐点（${item.floor}円）を下回るので下げません`);
          await app.priceResult({ platform: item.platform, external_id: item.external_id, status: 'floor', seen_price: r.seen_price, old_price: r.seen_price, message: '損益分岐点' });
        } else if (r.status === 'changed') {
          log(`  ${item.mgmt_no} ${item.platform}：画面の価格（${r.seen_price}円）が記録と違うので、今日は下げません`);
          await app.priceResult({ platform: item.platform, external_id: item.external_id, status: 'changed', seen_price: r.seen_price, old_price: item.current_price, message: '画面の価格が記録と違う' });
        } else {
          log(`  ${item.mgmt_no} ${item.platform}：${item.current_price} → ${item.new_price}円`);
          await app.priceResult({ platform: item.platform, external_id: item.external_id, status: 'done', old_price: item.current_price, new_price: item.new_price });
        }
      } catch (e) {
        // Chromeが閉じられた・落ちた時：失敗にせず、Chromeを開き直して同じ商品からやり直す（3回まで）
        if (/has been closed|Target closed|browser has disconnected/i.test(e.message) && reopened < 3) {
          reopened++;
          log(`  Chromeが閉じられました。開き直して続けます（${reopened}回目）`);
          st[k].queue.unshift(item);
          try { await ctx?.close(); } catch { /* もう閉じている */ }
          ctx = null; page = null;
          await sleep(10000);
          continue;
        }
        const shot = await screenshot(p, `price_${item.mgmt_no}_${k}`);
        log(`  ${item.mgmt_no} ${item.platform}：失敗 ${e.message}（${shot}）`);
        await app.priceResult({ platform: item.platform, external_id: item.external_id, status: 'error', old_price: item.current_price, message: e.message }).catch(() => {});
        if (e instanceof LoginError) throw e;
      }
      st[k].remaining = st[k].queue.length;
      schedule(k, Date.now());
    }
  } finally {
    if (ctx) await ctx.close();
    await release();
  }
}

// 止め忘れのチェック：3つのフリマの出品中の一覧を読み、アプリで「売れた」の商品が残っていれば止める
async function cmdCheckStops(cfg) {
  const release = await takeLock();
  if (!release) { log('ほかの作業が動いているので、止め忘れのチェックはあとにします'); return; }
  const app = new App(cfg);
  if (!(await waitForNetwork(app, at('23:59')))) { await release(); return; }
  const ctx = await openBrowser(cfg);
  const page = ctx.pages()[0] || await ctx.newPage();
  let stopped = 0;
  let failed = 0;
  try {
    for (const key of cfg.platforms) {
      const site = SITES[key];
      if (!site?.listListings || !site.stop) continue;
      try {
        const listings = await site.listListings(page);
        await ensureLoggedIn(page, site);
        const r = await app.sendListings(site.PLATFORM, listings, listings.length > 0);
        log(`${site.name}：出品中 ${r.received}件・止め忘れ ${r.stale.length}件`);
      } catch (e) {
        log(`${site.name}：一覧を読めませんでした ${e.message}`);
        await screenshot(page, `stopcheck_${key}`);
        if (e instanceof LoginError) throw e;
      }
      await sleep(2000 + Math.random() * 2000);
    }
    // 止める作業（売れた時に作られたもの＋今の止め忘れ）を順に止める
    const tasks = await app.stopTasks();
    for (const t of tasks) {
      const site = BY_PLATFORM[t.platform];
      if (!site?.stop || !cfg.platforms.includes(Object.keys(SITES).find((k) => SITES[k] === site))) continue;
      try {
        await site.stop(page, t);
        log(`  ${t.mgmt_no} ${t.platform}：止めました`);
        await app.stopResult({ platform: t.platform, external_id: t.external_id, ok: true, message: 'PCが止めた' });
        stopped++;
      } catch (e) {
        const shot = await screenshot(page, `stop_${t.mgmt_no}_${t.platform}`);
        log(`  ${t.mgmt_no} ${t.platform}：止められませんでした ${e.message}（${shot}）`);
        await app.stopResult({ platform: t.platform, external_id: t.external_id, ok: false, message: e.message }).catch(() => {});
        failed++;
        if (e instanceof LoginError) throw e;
      }
      await sleep(4000 + Math.random() * 4000);
    }
  } finally {
    await ctx.close();
    await release();
  }
  log(`止め忘れのチェックが終わりました（止めた ${stopped}件・止められなかった ${failed}件）`);
}

// 出品（下書き）の画面の作りを調べる：画面の記録と、入力欄・ボタンの一覧を logs に保存（何も入力・保存しない）
async function cmdInspect(cfg) {
  const ctx = await openBrowser(cfg);
  const page = ctx.pages()[0] || await ctx.newPage();
  const out = [];
  const dump = () => page.evaluate(() => {
    const vis = (e) => !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
    const txt = (e) => (e.innerText || e.value || '').trim().replace(/\s+/g, ' ').slice(0, 50);
    const attrs = (e) => Object.fromEntries([...e.attributes].filter((a) => !/^(class|style)$/.test(a.name)).map((a) => [a.name, a.value.slice(0, 80)]));
    return {
      url: location.href,
      files: [...document.querySelectorAll('input[type=file]')].map((e) => ({ ...attrs(e), visible: vis(e) })),
      switches: [...document.querySelectorAll('[role=switch], input[type=checkbox]')].map((e) => ({ tag: e.tagName, ...attrs(e), checked: e.checked, near: (e.closest('div')?.parentElement?.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 40) })),
      inputs: [...document.querySelectorAll('input:not([type=hidden]):not([type=file]):not([type=checkbox]), textarea')].map((e) => ({ tag: e.tagName, ...attrs(e), visible: vis(e) })).slice(0, 60),
      selects: [...document.querySelectorAll('select')].map((e) => ({ ...attrs(e), value: e.value, options: [...e.options].slice(0, 12).map((o) => `${o.value}:${o.text.trim()}`) })),
      dialogs: [...document.querySelectorAll('[role=dialog], [role=alertdialog], [aria-modal=true]')].filter(vis).map((d) => ({
        text: txt(d),
        items: [...d.querySelectorAll('button, a, li, [role=button], [role=option], label')].filter(vis).map((e) => `${e.tagName}:${txt(e)}`).filter((x) => !/:$/.test(x)).slice(0, 80),
      })),
      buttons: [...document.querySelectorAll('button, a, [role=button], label, li')].filter(vis).map((e) => `${e.tagName}${e.getAttribute('data-testid') ? '#' + e.getAttribute('data-testid') : ''}:${txt(e)}${e.getAttribute('href') ? ' → ' + e.getAttribute('href').slice(0, 60) : ''}`).filter((x) => !/:$/.test(x)).slice(0, 150),
    };
  });
  // 押すだけ（入力も保存もしない）：選ぶ画面を開いて中身を記録し、もう一段だけ進んでみる
  const openers = {
    mercari: [['カテゴリーを選択する', true], ['商品の状態を選択する', false], ['配送の方法を選択する', false]],
    rakuma: [['指定なし', true], ['かんたんラクマパック', false], ['未定', false]],
    yahoo: [['選択してください（必須）', true], ['製品を選ぶ', false]],
  };
  const clickText = async (t) => {
    const loc = page.locator('button, a, [role=button], li, div, span, p, input').filter({ hasText: t });
    const n = await loc.count();
    for (let i = n - 1; i >= 0; i--) {
      const e = loc.nth(i);
      if (await e.isVisible().catch(() => false)) { await e.click({ timeout: 5000 }); return true; }
    }
    const inp = page.locator(`input[value="${t}"], input[placeholder="${t}"]`).first();
    if (await inp.isVisible().catch(() => false)) { await inp.click({ timeout: 5000 }); return true; }
    return false;
  };
  try {
    for (const key of cfg.platforms) {
      const site = SITES[key];
      if (!site?.URL) continue;
      await page.goto(site.URL, { waitUntil: 'domcontentloaded' });
      await sleep(10000);
      const info = { site: key, page: await dump(), screenshot: await screenshot(page, `inspect_${key}`), probes: [] };
      log(`${site.name}：調べました（写真の入れ口 ${info.page.files.length}個・ボタン ${info.page.buttons.length}個）`);
      for (const [t, deeper] of openers[key] || []) {
        const pr = { open: t };
        try {
          await page.goto(site.URL, { waitUntil: 'domcontentloaded' });
          await sleep(8000);
          await page.keyboard.press('Escape').catch(() => {});
          if (!(await clickText(t))) { pr.error = '見つからない'; info.probes.push(pr); continue; }
          await sleep(4000);
          pr.after = await dump();
          pr.shot = await screenshot(page, `inspect_${key}_open`);
          if (deeper) {
            // 一覧の最初の選択肢を1つ押して、次の段を記録（保存はしない）
            const first = page.locator('[role=dialog] li, [role=dialog] button, main li, main a').filter({ hasText: /./ });
            const n = await first.count();
            for (let i = 0; i < n; i++) {
              const e = first.nth(i);
              const tx = ((await e.innerText().catch(() => '')) || '').trim();
              if (!tx || /閉じる|戻る|キャンセル|出品|下書き|保存|削除/.test(tx) || !(await e.isVisible().catch(() => false))) continue;
              await e.click({ timeout: 5000 }).catch(() => {});
              pr.clicked = tx.slice(0, 30);
              break;
            }
            await sleep(3000);
            pr.after2 = await dump();
          }
          log(`  ${site.name}：「${t}」を開いて調べました`);
        } catch (e) { pr.error = e.message.slice(0, 200); }
        info.probes.push(pr);
      }
      out.push(info);
    }
  } finally {
    await ctx.close();
  }
  const file = join(HERE, 'logs', 'inspect.json');
  await writeFile(file, JSON.stringify(out, null, 1));
  log(`保存しました：${file}（このファイルを送ってください）`);
}

// ラクマのカテゴリ一覧の作りを記録する（押して開くだけ。入力も保存もしない）
async function cmdInspectRakumaCategory(cfg) {
  const ctx = await openBrowser(cfg);
  const page = ctx.pages()[0] || await ctx.newPage();
  const out = [];
  const snap = async (label) => {
    const html = await page.evaluate(() => {
      const d = [...document.querySelectorAll('[role=dialog], [aria-modal=true], .chakra-modal__content')].pop();
      if (!d) return '(一覧の画面が見つかりません)';
      const c = d.cloneNode(true);
      c.querySelectorAll('svg, img, path').forEach((e) => e.remove());
      c.querySelectorAll('*').forEach((e) => { e.removeAttribute('style'); });
      return c.outerHTML.replace(/\s+/g, ' ').slice(0, 40000);
    });
    out.push({ label, url: page.url(), html, shot: await screenshot(page, `rakuma_category_${out.length}`) });
    log(`  記録しました：${label}`);
  };
  try {
    await page.goto(rakuma.URL, { waitUntil: 'domcontentloaded' });
    await sleep(8000);
    await page.locator('xpath=//label[normalize-space()="カテゴリ"]/following::button[1]').first().click();
    await sleep(3000);
    await snap('開いた直後');
    for (const t of ['レディース', 'バッグ']) {
      const loc = page.locator('[role=dialog] *, [aria-modal=true] *').filter({ hasText: new RegExp(`^\\s*${t}\\s*$`) });
      let clicked = false;
      for (let i = (await loc.count()) - 1; i >= 0; i--) {
        if (await loc.nth(i).isVisible().catch(() => false)) { await loc.nth(i).click().catch(() => {}); clicked = true; break; }
      }
      await sleep(3000);
      await snap(`「${t}」を押した後${clicked ? '' : '（見つからず）'}`);
    }
  } finally {
    await ctx.close();
  }
  const file = join(HERE, 'logs', 'rakuma-category.json');
  await writeFile(file, JSON.stringify(out, null, 1));
  log(`保存しました：${file}（このファイルを送ってください）`);
}

// 読むだけの確認：3つのフリマの「出品中」の一覧を読んでアプリに送る（価格や出品は何も変えない）
async function cmdListings(cfg) {
  const release = await takeLock();
  if (!release) { log('ほかの作業が動いているので、あとで試してください'); return; }
  const app = new App(cfg);
  const ctx = await openBrowser(cfg);
  const page = ctx.pages()[0] || await ctx.newPage();
  try {
    for (const key of cfg.platforms) {
      const site = SITES[key];
      if (!site?.listListings) continue;
      try {
        const listings = await site.listListings(page);
        await ensureLoggedIn(page, site);
        const shot = await screenshot(page, `listings_${key}`);
        const nPaused = listings.filter((l) => l.paused).length;
        log(`${site.name}：出品中の一覧から ${listings.length}件 読み取りました（うち公開停止中 ${nPaused}件・価格が読めない ${listings.filter((l) => !l.price).length}件）（画面の記録：${shot}）`);
        for (const l of listings.slice(0, 3)) log(`    例）${l.external_id}｜${(l.title || '（タイトルなし）').slice(0, 40)}｜${l.price ?? '価格なし'}円${l.paused ? '｜公開停止中' : ''}`);
        if (listings.length) {
          const r = await app.sendListings(site.PLATFORM, listings, false);
          log(`  → アプリで在庫と結び付き ${r.linked}件・確認待ち ${r.unlinked}件`);
        }
      } catch (e) {
        log(`${site.name}：読めませんでした ${e.message}`);
        await screenshot(page, `listings_${key}`);
      }
    }
  } finally {
    await ctx.close();
    await release();
  }
  log('読むだけの確認が終わりました（価格や出品は何も変えていません）');
}

// 本物の画面で1件だけ試す：npm run price-test（全部）/ npm run price-test -- rakuma
// 時間帯・一時停止の札に関係なく、指定したフリマで1件だけ100円下げ、編集画面を開き直して確かめる
async function cmdPriceTest(cfg) {
  const release = await takeLock();
  if (!release) { log('ほかの作業が動いているので、あとで試してください'); return; }
  const want = (process.argv[3] || 'mercari,rakuma,yahoo').split(',').map((x) => x.trim());
  const app = new App(cfg);
  const ctx = await openBrowser(cfg);
  const page = ctx.pages()[0] || await ctx.newPage();
  try {
    for (const key of want) {
      const site = SITES[key];
      if (!site?.dropPrice) continue;
      const plan = await app.pricePlan(1, site.PLATFORM);
      const item = plan.items[0];
      if (!item) { log(`${site.name}：試せる出品がありません（今日はもう下げた・下限に到達など）`); continue; }
      item.verify = true;
      item.afterSave = (p) => screenshot(p, `pricetest_${key}_after_save`);
      log(`${site.name}：${item.mgmt_no}（${item.external_id}）を試します。今 ${item.current_price ?? '（編集画面で読む）'}円・損益分岐点 ${item.floor}円`);
      try {
        const r = await site.dropPrice(page, item);
        const shot = await screenshot(page, `pricetest_${key}`);
        if (r.status === 'done') {
          log(`  ✓ ${item.current_price} → ${item.new_price}円に下げて、保存されたことを確かめました（画面の記録：${shot}）`);
          await app.priceResult({ platform: item.platform, external_id: item.external_id, status: 'done', old_price: item.current_price, new_price: item.new_price, message: '1件だけの確認' });
        } else {
          log(`  − 下げませんでした（${r.status === 'floor' ? '損益分岐点' : '画面の価格が記録と違う'}：今 ${r.seen_price}円）`);
          await app.priceResult({ platform: item.platform, external_id: item.external_id, status: r.status, seen_price: r.seen_price, old_price: r.seen_price, message: '1件だけの確認' });
        }
      } catch (e) {
        const shot = await screenshot(page, `pricetest_${key}`);
        log(`  ✗ 失敗：${e.message}（画面の記録：${shot}）`);
        await app.priceResult({ platform: item.platform, external_id: item.external_id, status: 'error', old_price: item.current_price, message: `1件だけの確認：${e.message}` }).catch(() => {});
      }
      await sleep(4000);
    }
  } finally {
    await ctx.close();
    await release();
  }
}

async function ensureLoggedIn(page, site) {
  if (/login|signin|accounts\.rakuten|login\.yahoo/.test(page.url())) {
    throw new LoginError(`${site.name}のログインが切れています。「npm run login」でログインし直してください`);
  }
}

const cmd = process.argv[2] || 'run';
// 一時停止の札：このフォルダに PAUSE というファイルがある間は、自動の作業（下書き・値下げ・止め忘れチェック・再出品）をしない
// （手で打つ login・check・listings・update はできる）
if (['run', 'price', 'check-stops', 'relist'].includes(cmd) && existsSync(join(HERE, 'PAUSE'))) {
  log(`一時停止中（${join(HERE, 'PAUSE')} があるため、${cmd} はしません）`);
  process.exit(0);
}
const cfg = await loadConfig().catch((e) => { log(e.message); process.exit(1); });
try {
  if (cmd === 'login') await cmdLogin(cfg);
  else if (cmd === 'check') await cmdCheck(cfg);
  else if (cmd === 'price') await cmdPrice(cfg);
  else if (cmd === 'check-stops') await cmdCheckStops(cfg);
  else if (cmd === 'listings') await cmdListings(cfg);
  else if (cmd === 'price-test') await cmdPriceTest(cfg);
  else if (cmd === 'inspect' && process.argv[3] === 'rakuma-category') await cmdInspectRakumaCategory(cfg);
  else if (cmd === 'inspect') await cmdInspect(cfg);
  else if (cmd === 'relist-test') {
    const platform = process.argv[3];
    if (!SITES[platform]) log('フリマの名前を付けてください：mercari / rakuma / yahoo（例：npm run relist-test -- mercari）');
    else {
      // --mgmt=管理番号 で、その商品を今すぐ再出品する
      const mgmt = (process.argv.find((x) => x.startsWith('--mgmt=')) || '').slice(7);
      await cmdRelist(cfg, { test: true, platform, draftOnly: process.argv.includes('--draft'), mgmt });
    }
  }
  else if (cmd === 'relist') await cmdRelist(cfg);
  else if (cmd === 'relist-read') {
    // 何も押さずに、再出品で使う古い出品の中身を読んで見せるだけ（例：npm run relist-read -- mercari）
    const platform = process.argv[3];
    const app = new App(cfg);
    const q = await app.relistQueue({ test: true, platform });
    if (!q.items.length) log('読める出品がありません');
    else {
      const ctx = await openBrowser(cfg);
      try {
        const page = ctx.pages()[0] || await ctx.newPage();
        const r = await SITES[platform].readListing(page, q.items[0]);
        log(JSON.stringify({ mgmt_no: q.items[0].mgmt_no, ...r, description: (r.description || '').slice(0, 80), images: r.images.length, allImages: r.images }, null, 1));
        const raw = await page.evaluate(() => [...document.querySelectorAll('[data-testid]')].map((e) => e.getAttribute('data-testid') + '=' + (e.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 80)).filter((x) => /カテゴリ|ブランド|状態|category|brand|condition/i.test(x)).slice(0, 15)).catch(() => []);
        log('画面の目印：\n' + raw.join('\n'));
      } finally { await ctx.close(); }
    }
  }
  else if (cmd === 'rakuma-delete-drafts') {
    // ラクマの下書きを、指定した番号のものだけ削除する（例：node agent.mjs rakuma-delete-drafts <下書きの番号> ...）
    const ids = process.argv.slice(3).filter((x) => /^[0-9a-f]{32}$/.test(x));
    const ctx = await openBrowser(cfg);
    try {
      const page = ctx.pages()[0] || await ctx.newPage();
      page.on('dialog', (d) => { log(`  確認：「${d.message()}」→ OK`); d.accept().catch(() => {}); });
      const openList = async () => {
        await page.goto('https://fril.jp/draft', { waitUntil: 'domcontentloaded' }); await page.waitForTimeout(4000);
        await page.locator('a[href="#after-selling-tab"]').first().click().catch(() => {});
        await page.waitForTimeout(3000);
        for (let i = 0; i < 15; i++) {
          const more = page.locator('#after-selling-tab').getByText('続きを見る').first();
          if (!(await more.isVisible().catch(() => false))) break;
          await more.click().catch(() => {}); await page.waitForTimeout(2500);
        }
      };
      for (const id of ids) {
        await openList();
        const link = page.locator(`a[href="/drafts/${id}"]`).filter({ hasText: '削除' }).first();
        if (!(await link.count())) { log(`下書き ${id}：見つかりません（もう消えています）`); continue; }
        const row = await link.evaluate((a) => { let r = a; for (let i = 0; i < 6 && r.parentElement; i++) { r = r.parentElement; if ((r.innerText || '').length > 15) break; } return (r.innerText || '').replace(/\s+/g, ' ').replace(/編集|削除/g, '').trim().slice(0, 60); });
        await link.scrollIntoViewIfNeeded().catch(() => {});
        await link.click();
        await page.waitForTimeout(2500);
        // 画面の中の確認（ポップアップ）が出たら、その中の「削除する」などを押す
        const dlg = page.locator('[role="dialog"], [role="alertdialog"], dialog[open], [aria-modal="true"]').last();
        if (await dlg.isVisible().catch(() => false)) {
          const ok = dlg.locator('button, a, [role=button]').filter({ hasText: /^\s*(削除する|削除|OK|はい)\s*$/ }).last();
          const label = (await ok.innerText().catch(() => '')).trim();
          if (label) { await ok.click(); log(`  確認の画面：「${label}」を押しました`); }
        }
        await page.waitForTimeout(3000);
        await openList();
        const still = await page.locator(`a[href="/drafts/${id}"]`).count();
        log(`下書き ${id}「${row}」：${still ? '消えていません' : '削除しました'}`);
        if (still) await screenshot(page, `draft_delete_${id.slice(0, 8)}`);
      }
    } finally { await ctx.close(); }
  }
  else if (cmd === 'rakuma-category') {
    // 出品中のラクマの商品のカテゴリを直す（例：node agent.mjs rakuma-category "商品名" "レディース > アクセサリー > ネックレス"）
    const [title, path] = [process.argv[3], process.argv[4]];
    const ctx = await openBrowser(cfg);
    try {
      const page = ctx.pages()[0] || await ctx.newPage();
      const site = SITES.rakuma;
      const list = await site.listListings(page);
      const hits = list.filter((l) => normT(l.title).includes(normT(title).slice(0, 25)));
      if (hits.length !== 1) log(`カテゴリを直す：「${title}」の出品が${hits.length}件です。止めます ${hits.map((h) => h.external_id).join(' ')}`);
      else {
        const r = await site.fixCategory(page, hits[0].external_id, path);
        log(`カテゴリを直す：${hits[0].external_id}「${r.before}」→「${r.after}」 ${r.ok ? 'できました' : 'できていません'}`);
        await screenshot(page, 'rakuma_category_fixed');
      }
    } finally { await ctx.close(); }
  }
  else if (cmd === 'relist-fix') {
    const mgmt = (process.argv.find((x) => x.startsWith('--mgmt=')) || '').slice(7);
    await cmdRelistFix(cfg, { platform: process.argv[3], mgmt, check: process.argv.includes('--check'), draft: process.argv.includes('--draft'),
      categoryOverride: (process.argv.find((x) => x.startsWith('--category=')) || '').slice(11) });
  }
  else if (cmd === 'relist-finish') {
    // 新しい出品はできたのに、古い出品が残った時の後始末（例：node agent.mjs relist-finish rakuma <新しい出品のID>）
    //   新しい出品を読んで、商品名と値段（古い値段＋増額）が合っていれば、古い出品を削除する
    const platform = process.argv[3], newId = process.argv[4];
    const release = await takeLock();
    if (!release) log('ほかの作業が動いているので、あとで試してください');
    else {
      const app = new App(cfg);
      // 古い出品のIDと在庫の番号（item_id）を付けた時は、それを使う（例：... relist-finish rakuma <新ID> <古いID> <item_id>）
      const [oldId, itemId] = process.argv.slice(5);
      const q = oldId ? { items: [{ key: platform, external_id: oldId, item_id: Number(itemId), increase: 2000, url: '' }] } : await app.relistQueue({ test: true, platform });
      const it = q.items[0];
      if (!it || !newId || (oldId && !it.item_id)) log('対象がありません');
      else {
        const ctx = await openBrowser(cfg);
        try {
          const page = ctx.pages()[0] || await ctx.newPage();
          const site = SITES[platform];
          const old = await site.readListing(page, it);
          const nw = await site.readListing(page, { ...it, external_id: newId, url: '' });
          const want = old.price + it.increase;
          log(`古い出品：${old.price}円「${old.title}」／新しい出品：${nw.price}円「${nw.title}」写真${nw.images.length}枚`);
          if (nw.title !== old.title || nw.price !== want) log(`合わないので、何もしません（新しい出品は ${want}円のはず）`);
          else {
            const base = { key: it.key, item_id: it.item_id, old_external_id: it.external_id, test: true };
            await app.relistResult({ ...base, stage: 'published', new_external_id: newId, title: old.title, old_price: old.price, new_price: want, message: '新しい出品を確かめました' });
            await site.deleteOld(page, it);
            await app.relistResult({ ...base, stage: 'deleted', new_external_id: newId });
            log('古い出品を削除しました');
          }
        } finally { await ctx.close(); release(); }
      }
    }
  }
  else if (cmd === 'peek') {
    // 読むだけ：画面を開いて、削除・停止などのボタンと画面の記録を残す（何も押さない）（例：node agent.mjs peek <URL> ...）
    const ctx = await openBrowser(cfg);
    try {
      const page = ctx.pages()[0] || await ctx.newPage();
      for (const u of process.argv.slice(3).filter((x) => !x.startsWith('--'))) {
        await page.goto(u, { waitUntil: "domcontentloaded" }); await page.waitForTimeout(4000);
        const grep = (process.argv.find((x) => x.startsWith('--grep=')) || '').slice(7) || '削除|停止|取り消|取消|編集|delete|…|・・・|その他|メニュー';
        const b = await page.evaluate((GREP) => [...document.querySelectorAll('button, a, input[type=submit], [role=button], [role=menuitem], li')]
          .filter((e) => e.getClientRects().length)
          .map((e) => `${e.tagName}:${(e.innerText || e.value || e.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 40)}${e.getAttribute('href') ? ' → ' + e.getAttribute('href').slice(0, 70) : ''}`)
          .filter((x) => new RegExp(GREP, 'i').test(x)).slice(0, 80), grep);
        log(`== ${page.url()}\n${b.join('\n')}`);
        await screenshot(page, 'peek');
      }
    } finally { await ctx.close(); }
  }
  else if (cmd === 'rakuma-drafts') {
    // 読むだけ：ラクマの下書き「出品していた」の一覧と、1件目の下書きの写真の所を記録する（保存も出品もしない）
    const ctx = await openBrowser(cfg);
    try {
      const page = ctx.pages()[0] || await ctx.newPage();
      await page.goto('https://fril.jp/draft', { waitUntil: 'domcontentloaded' }); await page.waitForTimeout(4000);
      await page.locator('a[href="#after-selling-tab"]').first().click().catch(() => {});
      await page.waitForTimeout(3000);
      const rows = await page.evaluate(() => {
        const pane = document.querySelector('#after-selling-tab') || document;
        return [...pane.querySelectorAll('a[href*="/drafts/"][href$="/edit"]')].filter((a) => a.getClientRects().length).map((a) => {
          let row = a; for (let i = 0; i < 6 && row.parentElement; i++) { row = row.parentElement; if ((row.innerText || '').length > 15) break; }
          return `${a.getAttribute('href')}｜${(row.innerText || '').replace(/\s+/g, ' ').replace(/編集|削除/g, '').trim().slice(0, 70)}`;
        });
      });
      log(`出品していた：${rows.length}件\n${rows.join('\n')}`);
      await screenshot(page, 'rakuma_drafts');
      const first = process.argv[3] || (rows[0] || '').split('｜')[0];
      if (first) {
        await page.goto(new URL(first, 'https://fril.jp').href, { waitUntil: 'domcontentloaded' }); await page.waitForTimeout(5000);
        const info = await page.evaluate(() => ({
          url: location.href,
          imgs: [...document.querySelectorAll('img')].filter((e) => e.getClientRects().length && /fril/.test(e.src)).map((e) => e.src.slice(0, 90)).slice(0, 30),
          buttons: [...document.querySelectorAll('button, a, [role=button], input[type=submit]')].filter((e) => e.getClientRects().length)
            .map((e) => `${e.tagName}:${(e.innerText || e.value || e.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 30)}`).filter((x) => !/:$/.test(x)).slice(0, 60),
          files: [...document.querySelectorAll('input[type=file]')].length,
        }));
        log(JSON.stringify(info, null, 1));
        await screenshot(page, 'rakuma_draft_edit');
        const menu = page.locator('button').filter({ hasText: '画像メニュー' }).first();
        if (await menu.count()) {
          await menu.click().catch(() => {}); await page.waitForTimeout(1500);
          const opts = await page.evaluate(() => [...document.querySelectorAll('[role=menu] *, [role=menuitem], ul li, button')].filter((e) => e.getClientRects().length && e.children.length === 0).map((e) => (e.innerText || '').trim()).filter((t) => t && t.length < 20).slice(-25));
          log('画像メニューを開いた時：' + opts.join(' / '));
          await screenshot(page, 'rakuma_draft_menu');
        }
      }
    } finally { await ctx.close(); }
  }
  else if (cmd === 'peek-delete') {
    // 「商品を削除する」を押して出てくる確認の窓を記録するだけ（確定のボタンは押さない）（例：node agent.mjs peek-delete <編集画面のURL>）
    const ctx = await openBrowser(cfg);
    try {
      const page = ctx.pages()[0] || await ctx.newPage();
      page.on('dialog', (d) => { log(`  ブラウザの確認の窓：「${d.message()}」（キャンセルします）`); d.dismiss().catch(() => {}); });
      await page.goto(process.argv[3], { waitUntil: 'domcontentloaded' }); await page.waitForTimeout(5000);
      const b = page.locator('button').filter({ hasText: /^\s*商品を削除する\s*$/ }).first();
      await b.scrollIntoViewIfNeeded(); await b.click(); await page.waitForTimeout(3000);
      const info = await page.evaluate(() => [...document.querySelectorAll('[role=dialog], [role=alertdialog], [aria-modal=true], dialog')]
        .filter((d) => d.getClientRects().length)
        .map((d) => `窓：${(d.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 300)}／ボタン：${[...d.querySelectorAll('button, a, input, label')].map((x) => `${x.tagName}:${(x.innerText || x.value || x.type || '').trim().slice(0, 20)}`).join(', ')}`));
      log(info.join('\n') || '窓の印のある窓はありません');
      await screenshot(page, 'peek_delete');
    } finally { await ctx.close(); }
  }
  else if (cmd === 'draft-test') {
    // 1件・1つのフリマだけ下書きを作って確かめる（例：npm run draft-test -- mercari）
    const platform = process.argv[3];
    if (!SITES[platform]) { log('フリマの名前を付けてください：mercari / rakuma / yahoo（例：npm run draft-test -- mercari）'); }
    else await cmdRun(cfg, { test: true, platform });
  }
  else { await cmdRun(cfg); await cmdRelist(cfg).catch((e) => log('再出品：止まりました', e.message)); }
} catch (e) {
  log('止まりました：', e.message);
  await writeFile(join(HERE, 'last-error.txt'), `${new Date().toISOString()}\n${e.stack || e.message}\n`).catch(() => {});
  process.exit(1);
}
