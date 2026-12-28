// 毎晩の値下げ（自宅PCのプログラムと一緒に動く）
//  1. PCが各フリマの「出品中」の一覧を読んで送る → 在庫の商品と結び付ける
//  2. PCが「今夜の値下げ計画」をもらう：100円下げる。損益分岐点を下回るものは下げない
//  3. PCが1件ずつ価格を変えて、結果を送る

import { breakEven } from './sales.js';
import { score } from './match.js';
import { staleListings } from './stops.js';
import { relistedItemFor } from './relist.js';

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
const fail = (message, status = 400) => json({ error: message }, status);

export const STEP = 100; // 1回の値下げ幅
const PLATFORMS = ['メルカリ', 'ラクマ', 'ヤフーフリマ'];
const today = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const AUTO_LINK_SCORE = 8;   // この点数以上で、2番目と差があれば自動で結び付ける
const AUTO_LINK_GAP = 4;

// 出品タイトルの比べ方：記号・空白・全角半角の違いを無視。ヤフーフリマは後ろにブランド名を足すことがあるので、前方の一致で見る
export const titleKey = (t) => String(t || '').normalize('NFKC').replace(/[\s　【】\[\]()（）・,、.。/／|｜＆&-]/g, '').toLowerCase();
export function sameTitle(a, b) {
  const x = titleKey(a);
  const y = titleKey(b);
  if (x.length < 12 || y.length < 12) return false;
  return x === y || x.startsWith(y) || y.startsWith(x);
}

// ほかのフリマで結び付いている、同じタイトルの出品から商品を探す（1つに決まる時だけ）
async function itemFromOtherPlatforms(env, platform, title) {
  const { results } = await env.DB.prepare(`SELECT title, item_id FROM platform_listings
      WHERE platform != ? AND item_id IS NOT NULL AND status IN ('active', 'paused')`).bind(platform).all();
  const ids = new Set(results.filter((r) => sameTitle(r.title, title)).map((r) => r.item_id));
  return ids.size === 1 ? [...ids][0] : null;
}

// 結び付けたら、同じタイトルのほかのフリマの「確認待ち」も同じ商品に結び付ける
async function propagateLink(env, platform, title, itemId) {
  const { results } = await env.DB.prepare(`SELECT platform, external_id, title FROM platform_listings
      WHERE item_id IS NULL AND status IN ('active', 'paused') AND platform != ?`).bind(platform).all();
  // 同じタイトルの商品が複数ある時（同じネックレスを2点など）は、間違えないように自動では結び付けない
  const { results: linkedSame } = await env.DB.prepare(`SELECT DISTINCT item_id, title FROM platform_listings
      WHERE item_id IS NOT NULL AND item_id != ? AND status IN ('active', 'paused')`).bind(itemId).all();
  if (linkedSame.some((r) => sameTitle(r.title, title))) return 0;
  const per = {};
  for (const r of results.filter((x) => sameTitle(x.title, title))) (per[r.platform] ||= []).push(r);
  let hits = Object.values(per).filter((list) => list.length === 1).flat();
  const { results: rej } = await env.DB.prepare('SELECT platform, external_id FROM link_rejects WHERE item_id = ?').bind(itemId).all()
    .catch(() => ({ results: [] }));
  hits = hits.filter((h) => !rej.some((r) => r.platform === h.platform && r.external_id === h.external_id));
  if (!hits.length) return 0;
  await env.DB.batch(hits.flatMap((h) => [
    env.DB.prepare('UPDATE platform_listings SET item_id = ?, candidates_json = NULL WHERE platform = ? AND external_id = ?').bind(itemId, h.platform, h.external_id),
    env.DB.prepare('INSERT OR IGNORE INTO platform_items (platform, external_id, item_id) VALUES (?, ?, ?)').bind(h.platform, h.external_id, itemId),
  ]));
  return hits.length;
}

// 外した（間違いだった）商品ID
async function rejectedFor(env, platform, externalId) {
  const { results } = await env.DB.prepare('SELECT item_id FROM link_rejects WHERE platform = ? AND external_id = ?')
    .bind(platform, externalId).all().catch(() => ({ results: [] }));
  return new Set(results.map((r) => r.item_id));
}

async function candidatesFor(env, platform, title, price, rejected = new Set()) {
  const { results } = await env.DB.prepare(`SELECT i.id, i.brand, i.name, i.category, i.model, i.channel, i.start_price,
        l.title AS listing_title
      FROM items i LEFT JOIN listings l ON l.item_id = i.id
      WHERE i.status != 'sold'
        AND NOT EXISTS (SELECT 1 FROM platform_listings pl WHERE pl.item_id = i.id AND pl.platform = ? AND pl.status = 'active')`)
    .bind(platform).all();
  const ev = { platform, title, price };
  return results.filter((it) => !rejected.has(it.id)).map((it) => ({ id: it.id, score: score(ev, it), exact: it.listing_title === title }))
    .filter((c) => c.score > 0 || c.exact).sort((a, b) => (b.exact - a.exact) || (b.score - a.score)).slice(0, 5);
}

// 1. 出品中の一覧を受け取る
async function receiveListings(req, env) {
  const b = await req.json().catch(() => null);
  if (!b || !PLATFORMS.includes(b.platform) || !Array.isArray(b.listings)) return fail('内容が正しくありません');
  const platform = b.platform;
  const seen = new Set();
  let linked = 0;
  let unlinked = 0;
  let paused = 0;
  for (const l of b.listings.slice(0, 1000)) {
    const id = String(l.external_id || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    // 価格が読めなかった時は「空」（0円として扱わない）
    const price = l.price === null || l.price === undefined || l.price === '' || !Number.isFinite(Number(l.price)) || Number(l.price) <= 0
      ? null : Math.round(Number(l.price));
    const cur = await env.DB.prepare('SELECT item_id FROM platform_listings WHERE platform = ? AND external_id = ?').bind(platform, id).first();
    let itemId = cur?.item_id ?? null;
    let cands = null;
    if (!itemId) {
      // 売れた通知などで結び付いている商品ID
      const known = await env.DB.prepare('SELECT item_id FROM platform_items WHERE platform = ? AND external_id = ?').bind(platform, id).first();
      if (known) itemId = known.item_id;
    }
    const rejected = itemId ? new Set() : await rejectedFor(env, platform, id);
    if (!itemId) {
      const other = await itemFromOtherPlatforms(env, platform, l.title) || await relistedItemFor(env, platform, l.title);
      if (other && !rejected.has(other)) itemId = other;
    }
    if (!itemId) {
      const c = await candidatesFor(env, platform, l.title, price, rejected);
      if (c[0] && (c[0].exact || (c[0].score >= AUTO_LINK_SCORE && c[0].score - (c[1]?.score ?? 0) >= AUTO_LINK_GAP))) itemId = c[0].id;
      else cands = c;
    }
    await env.DB.prepare(`INSERT INTO platform_listings (platform, external_id, item_id, title, price, url, status, candidates_json, last_seen_at, first_seen_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
        ON CONFLICT(platform, external_id) DO UPDATE SET item_id = COALESCE(platform_listings.item_id, excluded.item_id),
          title = excluded.title, price = COALESCE(excluded.price, platform_listings.price), url = excluded.url,
          status = CASE WHEN platform_listings.status = 'ignored' THEN 'ignored' ELSE excluded.status END,
          candidates_json = excluded.candidates_json, last_seen_at = excluded.last_seen_at`)
      .bind(platform, id, itemId, String(l.title || '').slice(0, 200), price, String(l.url || '').slice(0, 300),
        l.paused ? 'paused' : 'active', cands ? JSON.stringify(cands) : null).run();
    if (l.paused) paused++;
    if (itemId) {
      linked++;
      await env.DB.prepare('INSERT OR IGNORE INTO platform_items (platform, external_id, item_id) VALUES (?, ?, ?)').bind(platform, id, itemId).run();
      await propagateLink(env, platform, l.title, itemId);
      // フリマに出ているのに「未出品」のままの商品は「出品中」にする（museや手で出品した時も）
      if (!l.paused) await env.DB.prepare(`UPDATE items SET status = 'listed', listed_date = COALESCE(listed_date, date('now', '+9 hours')),
          updated_at = datetime('now') WHERE id = ? AND status = 'in_stock'`).bind(itemId).run();
    } else unlinked++;
  }
  // 一覧になかったもの＝売れた・止めた・消した
  if (b.complete && seen.size) {
    const ids = [...seen];
    await env.DB.prepare(`UPDATE platform_listings SET status = 'gone' WHERE platform = ? AND status IN ('active', 'paused')
        AND external_id NOT IN (SELECT value FROM json_each(?))`).bind(platform, JSON.stringify(ids)).run();
    // 再出品で「古い出品が残っている」としたものが一覧になければ、消えている
    await env.DB.prepare(`UPDATE relists SET status = 'done', updated_at = datetime('now') WHERE platform = ? AND status IN ('dup', 'stopped')
        AND old_external_id NOT IN (SELECT value FROM json_each(?))`).bind(platform, JSON.stringify(ids)).run().catch(() => {});
  }
  // 売れた商品がまだ出品中なら、止める作業にして返す（PCの止め忘れチェック）
  // 止め忘れ：公開中のものだけ（公開停止中はもう止まっている）
  const activeIds = b.listings.filter((l) => !l.paused).map((l) => String(l.external_id || '').trim()).filter(Boolean);
  const stale = await staleListings(env, platform, activeIds);
  return json({ ok: true, received: seen.size, linked, unlinked, paused, stale });
}

// 1日に値下げする件数（フリマごと）
export const DAILY = { 'メルカリ': 50, 'ラクマ': 50, 'ヤフーフリマ': 50 };

// 今日（日本時間）すでに値下げした件数
export async function doneToday(env) {
  const { results } = await env.DB.prepare(`SELECT platform, COUNT(*) AS n FROM price_drops
      WHERE status IN ('done', 'changed') AND date(created_at, '+9 hours') = ? GROUP BY platform`).bind(today()).all();
  return Object.fromEntries(PLATFORMS.map((p) => [p, results.find((r) => r.platform === p)?.n || 0]));
}

// 2. 今日の値下げ計画（フリマごと。1日の件数から、今日すでに下げた分を引いた数まで）
export async function buildPlan(env, limit = 80, platform = null) {
  const day = today();
  const done = await doneToday(env);
  const { results } = await env.DB.prepare(`SELECT pl.platform, pl.external_id, pl.price, pl.url, pl.last_drop_at, pl.item_id,
        i.cost, i.category, i.name, i.ship_type, i.mgmt_no, l.title AS listing_title
      FROM platform_listings pl JOIN items i ON i.id = pl.item_id LEFT JOIN listings l ON l.item_id = i.id
      WHERE pl.status = 'active' AND i.status != 'sold'
        AND (? IS NULL OR pl.platform = ?)
        AND (pl.last_drop_at IS NULL OR pl.last_drop_at < ?)`).bind(platform, platform, day).all();
  const plan = [];
  const floorHits = [];
  for (const r of results) {
    const floor = breakEven(r).platforms[r.platform]?.price ?? 0;
    // 一覧で価格が読めないフリマ（ラクマ）は、編集画面で今の価格を読んでから決める（current_price が空）
    const next = r.price == null ? null : r.price - STEP;
    if (next != null && next < floor) { floorHits.push(r); continue; }
    plan.push({ platform: r.platform, external_id: r.external_id, url: r.url, mgmt_no: r.mgmt_no, current_price: r.price, new_price: next, floor, step: STEP, last_drop_at: r.last_drop_at });
  }
  if (floorHits.length) {
    await env.DB.batch(floorHits.map((r) => env.DB.prepare(`UPDATE platform_listings SET floor_hit_at = COALESCE(floor_hit_at, ?)
        WHERE platform = ? AND external_id = ?`).bind(day, r.platform, r.external_id)));
  }
  // 前に値下げした日が古いものを先に（同じ日の中はランダム）。フリマごとに今日の残りの件数まで
  for (let i = plan.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [plan[i], plan[j]] = [plan[j], plan[i]]; }
  plan.sort((a, b) => (a.last_drop_at || '').localeCompare(b.last_drop_at || ''));
  const left = Object.fromEntries(PLATFORMS.map((p) => [p, Math.max(DAILY[p] - done[p], 0)]));
  const chosen = [];
  for (const it of plan) {
    if (chosen.length >= limit) break;
    if (left[it.platform] > 0) { chosen.push(it); left[it.platform]--; }
  }
  for (let i = chosen.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [chosen[i], chosen[j]] = [chosen[j], chosen[i]]; }
  return { date: day, step: STEP, daily: DAILY, done_today: done, total_candidates: plan.length, floor_hits: floorHits.length, items: chosen };
}

// 3. 1件ごとの結果
async function receiveResult(req, env) {
  const b = await req.json().catch(() => null);
  if (!b || !PLATFORMS.includes(b.platform) || !b.external_id) return fail('内容が正しくありません');
  const row = await env.DB.prepare('SELECT item_id, price FROM platform_listings WHERE platform = ? AND external_id = ?').bind(b.platform, b.external_id).first();
  if (!row) return fail('出品が見つかりません', 404);
  const status = ['done', 'error', 'changed', 'floor'].includes(b.status) ? b.status : 'error';
  const stmts = [env.DB.prepare(`INSERT INTO price_drops (platform, external_id, item_id, old_price, new_price, status, message)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).bind(b.platform, b.external_id, row.item_id, b.old_price ?? row.price, b.new_price ?? null, status, String(b.message || '').slice(0, 300))];
  if (status === 'done') {
    stmts.push(env.DB.prepare('UPDATE platform_listings SET price = ?, last_drop_at = ? WHERE platform = ? AND external_id = ?')
      .bind(Math.round(b.new_price), today(), b.platform, b.external_id));
  } else if (status === 'floor' && Number.isFinite(Number(b.seen_price))) {
    // 編集画面で読んだ価格から100円下げると損益分岐点を下回る → 下げずに記録だけ
    stmts.push(env.DB.prepare('UPDATE platform_listings SET price = ?, floor_hit_at = COALESCE(floor_hit_at, ?) WHERE platform = ? AND external_id = ?')
      .bind(Math.round(Number(b.seen_price)), today(), b.platform, b.external_id));
  } else if (status === 'changed' && Number.isFinite(Number(b.seen_price))) {
    // 画面の価格がアプリの記録と違った（手で変えたなど）→ 画面の価格を覚え直す。今夜は下げない
    stmts.push(env.DB.prepare('UPDATE platform_listings SET price = ?, last_drop_at = ? WHERE platform = ? AND external_id = ?')
      .bind(Math.round(Number(b.seen_price)), today(), b.platform, b.external_id));
  }
  await env.DB.batch(stmts);
  return json({ ok: true });
}

export async function handlePriceAgent(req, env, url) {
  if (url.pathname === '/api/agent/listings' && req.method === 'POST') return receiveListings(req, env);
  if (url.pathname === '/api/agent/price-plan' && req.method === 'GET') {
    const pf = url.searchParams.get('platform');
    return json(await buildPlan(env, Math.min(Number(url.searchParams.get('limit')) || 80, 300), PLATFORMS.includes(pf) ? pf : null));
  }
  if (url.pathname === '/api/agent/price-result' && req.method === 'POST') return receiveResult(req, env);
  return null;
}

/* ---------- アプリの画面用（ログインが必要） ---------- */

async function overview(env) {
  const { results: last } = await env.DB.prepare(`SELECT status, COUNT(*) AS n FROM price_drops
      WHERE created_at >= datetime('now', '-20 hours') GROUP BY status`).all();
  const counts = await env.DB.prepare(`SELECT
      SUM(status = 'active' AND item_id IS NOT NULL) AS linked,
      SUM(status = 'active' AND item_id IS NULL) AS unlinked,
      SUM(status = 'active' AND floor_hit_at IS NOT NULL) AS floor
    FROM platform_listings`).first();
  const { results: unlinked } = await env.DB.prepare(`SELECT platform, external_id, title, price, url, candidates_json
      FROM platform_listings WHERE status = 'active' AND item_id IS NULL ORDER BY last_seen_at DESC LIMIT 100`).all();
  const ids = [...new Set(unlinked.flatMap((u) => JSON.parse(u.candidates_json || '[]').map((c) => c.id)))];
  const items = ids.length ? (await env.DB.prepare(`SELECT id, mgmt_no, brand, name, cost, channel FROM items WHERE id IN (${ids.map(() => '?').join(',')})`)
    .bind(...ids).all()).results : [];
  const byId = Object.fromEntries(items.map((i) => [i.id, i]));
  const { results: floor } = await env.DB.prepare(`SELECT pl.platform, pl.price, pl.floor_hit_at, i.id, i.mgmt_no, i.brand, i.name,
        CAST(julianday('now', '+9 hours') - julianday(i.purchase_date) AS INTEGER) AS days
      FROM platform_listings pl JOIN items i ON i.id = pl.item_id
      WHERE pl.status = 'active' AND pl.floor_hit_at IS NOT NULL AND i.status != 'sold' ORDER BY pl.floor_hit_at DESC LIMIT 100`).all();
  const { results: errors } = await env.DB.prepare(`SELECT d.platform, d.message, d.created_at, i.mgmt_no FROM price_drops d
      LEFT JOIN items i ON i.id = d.item_id WHERE d.status = 'error' AND d.created_at >= datetime('now', '-3 days') ORDER BY d.id DESC LIMIT 30`).all();
  const nowJst = new Date(Date.now() + 9 * 3600e3);
  return json({
    done_today: await doneToday(env),
    daily: DAILY,
    jst_hour: nowJst.getUTCHours(),
    last_night: Object.fromEntries(last.map((r) => [r.status, r.n])),
    counts,
    unlinked: unlinked.map((u) => ({ ...u, candidates: JSON.parse(u.candidates_json || '[]').map((c) => ({ ...byId[c.id], score: c.score })).filter((c) => c.id) })),
    floor,
    errors,
  });
}

async function link(req, env) {
  const b = await req.json().catch(() => ({}));
  if (!PLATFORMS.includes(b.platform) || !b.external_id) return fail('内容が正しくありません');
  if (b.ignore) {
    await env.DB.prepare("UPDATE platform_listings SET status = 'ignored' WHERE platform = ? AND external_id = ?").bind(b.platform, b.external_id).run();
    return json({ ok: true });
  }
  if (b.unlink || b.unignore) return unlink(env, b);
  let itemId = Number(b.item_id);
  // 管理番号で指定された時（候補にない商品）
  if (!itemId && b.mgmt_no) {
    const mg = String(b.mgmt_no).normalize('NFKC').trim().toUpperCase();
    const it = await env.DB.prepare('SELECT id, status FROM items WHERE UPPER(mgmt_no) = ?').bind(mg).first();
    if (!it) return fail(`管理番号「${mg}」の商品が見つかりません`);
    if (it.status === 'sold') return fail(`「${mg}」はもう「売れた」になっています`);
    itemId = it.id;
  }
  if (!itemId) return fail('商品を選ぶか、管理番号を入れてください');
  await env.DB.batch([
    env.DB.prepare("UPDATE platform_listings SET item_id = ?, candidates_json = NULL, status = CASE WHEN status = 'ignored' THEN 'active' ELSE status END WHERE platform = ? AND external_id = ?").bind(itemId, b.platform, b.external_id),
    // 付け替えの時は前の結び付けを消して入れ直す
    env.DB.prepare('INSERT OR REPLACE INTO platform_items (platform, external_id, item_id) VALUES (?, ?, ?)').bind(b.platform, b.external_id, itemId),
    env.DB.prepare('DELETE FROM link_rejects WHERE platform = ? AND external_id = ? AND item_id = ?').bind(b.platform, b.external_id, itemId),
    env.DB.prepare(`UPDATE items SET status = 'listed', listed_date = COALESCE(listed_date, date('now', '+9 hours')), updated_at = datetime('now')
        WHERE id = ? AND status = 'in_stock'`).bind(itemId),
  ]);
  const row = await env.DB.prepare('SELECT title FROM platform_listings WHERE platform = ? AND external_id = ?').bind(b.platform, b.external_id).first();
  const also = row ? await propagateLink(env, b.platform, row.title, itemId) : 0;
  const mgmt = (await env.DB.prepare('SELECT mgmt_no FROM items WHERE id = ?').bind(itemId).first())?.mgmt_no;
  return json({ ok: true, also, mgmt_no: mgmt });
}

// 結び付けを外す（間違えた時のやり直し）／「在庫の商品ではない」を戻す
//   外した出品は「どの商品の出品ですか？」に戻り、候補を出し直す。同じ商品・同じタイトルのほかのフリマの出品も一緒に外す
async function unlink(env, b) {
  const row = await env.DB.prepare('SELECT platform, external_id, item_id, title, price, status FROM platform_listings WHERE platform = ? AND external_id = ?')
    .bind(b.platform, b.external_id).first();
  if (!row) return fail('出品が見つかりません', 404);
  let targets = [row];
  if (b.unlink && row.item_id && b.together !== false) {
    const { results } = await env.DB.prepare('SELECT platform, external_id, item_id, title, price, status FROM platform_listings WHERE item_id = ? AND NOT (platform = ? AND external_id = ?)')
      .bind(row.item_id, row.platform, row.external_id).all();
    targets = targets.concat(results.filter((r) => sameTitle(r.title, row.title)));
  }
  for (const t of targets) {
    const stmts = [];
    if (b.unlink && t.item_id) {
      stmts.push(env.DB.prepare('INSERT OR IGNORE INTO link_rejects (platform, external_id, item_id) VALUES (?, ?, ?)').bind(t.platform, t.external_id, t.item_id));
      stmts.push(env.DB.prepare('DELETE FROM platform_items WHERE platform = ? AND external_id = ?').bind(t.platform, t.external_id));
    }
    await env.DB.batch(stmts.length ? stmts : [env.DB.prepare('SELECT 1')]);
    const cands = await candidatesFor(env, t.platform, t.title, t.price, await rejectedFor(env, t.platform, t.external_id));
    await env.DB.prepare(`UPDATE platform_listings SET item_id = NULL, candidates_json = ?,
        status = CASE WHEN status = 'ignored' THEN 'active' ELSE status END WHERE platform = ? AND external_id = ?`)
      .bind(JSON.stringify(cands), t.platform, t.external_id).run();
  }
  return json({ ok: true, count: targets.length });
}

// 結び付けの一覧（確認・やり直し用）：管理番号かタイトルで探す
async function linkedList(env, q) {
  const like = `%${String(q || '').trim()}%`;
  const { results } = await env.DB.prepare(`SELECT pl.platform, pl.external_id, pl.title, pl.price, pl.url, pl.status, pl.item_id, i.mgmt_no, i.brand
      FROM platform_listings pl LEFT JOIN items i ON i.id = pl.item_id
      WHERE (pl.item_id IS NOT NULL OR pl.status = 'ignored') AND pl.status IN ('active', 'paused', 'ignored')
        AND (? = '%%' OR pl.title LIKE ? OR i.mgmt_no LIKE ?)
      ORDER BY pl.last_seen_at DESC LIMIT 40`).bind(like, like, like).all();
  return json({ items: results });
}

// 手動の値下げ（PCが動いていなかった日のメルカリ）：今日の残りの一覧と、「下げた」の記録
async function manualList(env, platform) {
  const plan = await buildPlan(env, 300, platform);
  return json({ platform, done_today: plan.done_today[platform], daily: DAILY[platform], items: plan.items });
}
async function manualDone(req, env) {
  const b = await req.json().catch(() => ({}));
  if (!PLATFORMS.includes(b.platform) || !b.external_id) return fail('内容が正しくありません');
  const row = await env.DB.prepare(`SELECT pl.price, pl.item_id, pl.last_drop_at, i.cost, i.category, i.name, i.ship_type
      FROM platform_listings pl JOIN items i ON i.id = pl.item_id WHERE pl.platform = ? AND pl.external_id = ?`).bind(b.platform, b.external_id).first();
  if (!row) return fail('出品が見つかりません', 404);
  if (row.last_drop_at === today()) return fail('今日はもう値下げしています');
  const next = row.price - STEP;
  const floor = breakEven(row).platforms[b.platform]?.price ?? 0;
  if (next < floor) return fail(`損益分岐点（${floor.toLocaleString()}円）を下回るので下げられません`);
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO price_drops (platform, external_id, item_id, old_price, new_price, status, message)
        VALUES (?, ?, ?, ?, ?, 'done', '手動')`).bind(b.platform, b.external_id, row.item_id, row.price, next),
    env.DB.prepare('UPDATE platform_listings SET price = ?, last_drop_at = ? WHERE platform = ? AND external_id = ?').bind(next, today(), b.platform, b.external_id),
  ]);
  return json({ ok: true, new_price: next });
}

export async function handlePrices(req, env, url) {
  if (url.pathname === '/api/prices' && req.method === 'GET') return overview(env);
  if (url.pathname === '/api/prices/manual' && req.method === 'GET') {
    const pf = url.searchParams.get('platform') || 'メルカリ';
    return PLATFORMS.includes(pf) ? manualList(env, pf) : fail('フリマの名前が正しくありません');
  }
  if (url.pathname === '/api/prices/manual' && req.method === 'POST') return manualDone(req, env);
  if (url.pathname === '/api/prices/link' && req.method === 'POST') return link(req, env);
  if (url.pathname === '/api/prices/linked' && req.method === 'GET') return linkedList(env, url.searchParams.get('q'));
  const m = /^\/api\/items\/(\d+)\/listings$/.exec(url.pathname);
  if (m && req.method === 'GET') {
    const { results } = await env.DB.prepare(`SELECT platform, external_id, price, url, last_drop_at, floor_hit_at FROM platform_listings
        WHERE item_id = ? AND status = 'active'`).bind(Number(m[1])).all();
    return json({ listings: results });
  }
  return null;
}
