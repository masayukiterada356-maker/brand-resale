// 自動の再出品：出品から20日たった出品を、同じ写真・商品名・説明文で、今の値段＋2,000円で出し直す
//   新しく出品してから、古い出品を削除する（出品が途切れないように）。値下げのルールは新しい出品で続く
//   どのフリマも、PCで1回ためして（relist-test）うまくいってから、毎晩の自動に入れる

import { SHIPPING } from './listing-config.js';
import { sameTitle } from './prices.js';

export const KEY = { 'メルカリ': 'mercari', 'ラクマ': 'rakuma', 'ヤフーフリマ': 'yahoo' };
const NAME = Object.fromEntries(Object.entries(KEY).map(([n, k]) => [k, n]));
const DEFAULTS = { relist_days: 20, relist_increase: 2000, relist_per_day: 3 };
// フリマごとの再出品の時刻（日本時間・この時刻を過ぎたらPCが動かす）
const DEFAULT_TIME = { mercari: '10:00', rakuma: '11:00', yahoo: '12:00' };
const DEFAULT_END = { mercari: '11:00', rakuma: '12:00', yahoo: '13:00' };
const okTime = (t) => /^([01]?\d|2[0-3]):[0-5]\d$/.test(String(t || ''));
const pad = (t) => String(t).padStart(5, '0');
const nowJstHHMM = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(11, 16);
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
const fail = (message, status = 400) => json({ error: message }, status);

export async function relistSettings(env) {
  const { results } = await env.DB.prepare("SELECT key, value FROM settings WHERE key LIKE 'relist_%'").all();
  const s = Object.fromEntries(results.map((r) => [r.key, r.value]));
  const num = (k) => (s[k] !== undefined && s[k] !== null && s[k] !== '' && Number.isFinite(Number(s[k])) ? Number(s[k]) : DEFAULTS[k]);
  return {
    days: num('relist_days'), increase: num('relist_increase'), per_day: num('relist_per_day'),
    off: s.relist_off === '1',
    ok: Object.fromEntries(Object.keys(NAME).map((k) => [k, s[`relist_ok_${k}`] === '1'])),
    time: Object.fromEntries(Object.keys(NAME).map((k) => [k, okTime(s[`relist_time_${k}`]) ? pad(s[`relist_time_${k}`]) : DEFAULT_TIME[k]])),
    end: Object.fromEntries(Object.keys(NAME).map((k) => [k, okTime(s[`relist_end_${k}`]) ? pad(s[`relist_end_${k}`]) : DEFAULT_END[k]])),
    per: Object.fromEntries(Object.keys(NAME).map((k) => {
      const v = s[`relist_per_day_${k}`];
      return [k, v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : num('relist_per_day')];
    })),
  };
}

// 日本時間の今日の0時（UTC）
const todayStartUtc = () => {
  const d = new Date(Date.now() + 9 * 3600e3);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - 9 * 3600e3).toISOString().slice(0, 19).replace('T', ' ');
};

// PCへ：再出品する出品
async function queue(env, url) {
  const key = url.searchParams.get('platform');
  const test = url.searchParams.get('test') === '1';
  // 試しの時だけ：管理番号を指定できる（例：今すぐこの商品を再出品）
  const mgmt = test ? (url.searchParams.get('mgmt') || '').trim() : '';
  const s = await relistSettings(env);
  const keys = key ? [key] : Object.keys(NAME);
  if (keys.some((k) => !NAME[k])) return fail('フリマの名前が正しくありません');
  const out = [];
  const skipped = {};
  // 前の回の続き：新しく出品したのに、古い出品の削除まで行かなかったもの（PCが止まった時など）。時間に関係なく先にする
  {
    const { results } = await env.DB.prepare(`SELECT r.platform, r.old_external_id, r.new_external_id, r.title, r.new_price, r.item_id, i.mgmt_no
        FROM relists r LEFT JOIN items i ON i.id = r.item_id
        WHERE r.status = 'published' AND r.updated_at < datetime('now', '-15 minutes') ORDER BY r.id LIMIT 5`).all();
    for (const r of results) {
      const k = KEY[r.platform];
      if (!k || !keys.includes(k) || mgmt) continue;
      out.push({ key: k, platform: r.platform, external_id: r.old_external_id, new_external_id: r.new_external_id, title: r.title,
        price: r.new_price, item_id: r.item_id, mgmt_no: r.mgmt_no || '', finish: true, until: null });
    }
  }
  for (const k of keys) {
    if (!test && (s.off || !s.ok[k])) { skipped[k] = s.off ? '止めています' : 'まだ試していません（relist-test）'; continue; }
    if (!test && nowJstHHMM() < s.time[k]) { skipped[k] = `${s.time[k]}〜${s.end[k]}です`; continue; }
    if (!test && nowJstHHMM() >= s.end[k]) { skipped[k] = `今日の時間（${s.time[k]}〜${s.end[k]}）は終わりました`; continue; }
    const platform = NAME[k];
    let room = 1;
    if (!test) {
      const done = await env.DB.prepare(`SELECT COUNT(*) AS n FROM relists WHERE platform = ? AND test = 0 AND status != 'error' AND created_at >= ?`)
        .bind(platform, todayStartUtc()).first();
      room = Math.max(0, s.per[k] - (done?.n || 0));
      if (!room) { skipped[k] = `今日の分（${s.per[k]}件）は終わりました`; continue; }
    }
    const { results } = await env.DB.prepare(`SELECT pl.platform, pl.external_id, pl.url, pl.price, pl.title, pl.first_seen_at,
          i.id AS item_id, i.mgmt_no, i.brand
        FROM platform_listings pl JOIN items i ON i.id = pl.item_id
        WHERE pl.platform = ? AND pl.status = 'active' AND i.status != 'sold' AND pl.price IS NOT NULL AND pl.price > 0
          AND (? != '' OR julianday('now') - julianday(pl.first_seen_at) >= ?) AND (? = '' OR i.mgmt_no = ?)
          AND NOT EXISTS (SELECT 1 FROM stop_tasks st WHERE st.item_id = i.id AND st.status = 'pending')
          AND NOT EXISTS (SELECT 1 FROM relists r WHERE r.platform = pl.platform AND r.old_external_id = pl.external_id
            AND (r.status IN ('published', 'dup', 'done', 'stopped') OR (r.status = 'error' AND r.created_at > datetime('now', '-3 days'))))
        ORDER BY pl.first_seen_at LIMIT ?`).bind(platform, mgmt, s.days, mgmt, mgmt, Math.min(room, 5)).all();
    for (const r of results) {
      out.push({
        key: k, platform, external_id: r.external_id, url: r.url, price: r.price, title: r.title,
        item_id: r.item_id, mgmt_no: r.mgmt_no, brand: r.brand, increase: s.increase,
        shipping: SHIPPING[k], max_photos: 20, until: test ? null : s.end[k],
      });
    }
  }
  return json({ items: out, skipped, settings: { days: s.days, increase: s.increase, per_day: s.per_day } });
}

// PCへ：写真の出し直し（写真がずれた出品を、ほかのフリマの正しい写真で出し直す）
//   target：出し直す出品（今のもの）／source：正しい写真を読む出品（メルカリ → ヤフーフリマの順）
async function fixQueue(env, url) {
  const key = url.searchParams.get('platform');
  const platform = NAME[key];
  const mgmts = (url.searchParams.get('mgmt') || '').split(',').map((x) => x.trim()).filter(Boolean);
  if (!platform || !mgmts.length) return fail('フリマと管理番号を指定してください');
  const draft = url.searchParams.get('draft') === '1'; // 下書きに戻した出品を直す時（今は出品されていない）
  const items = [];
  const missing = [];
  for (const m of mgmts) {
    const target = await env.DB.prepare(`SELECT pl.external_id, pl.url, pl.price, pl.title, i.id AS item_id, i.mgmt_no, i.brand
        FROM platform_listings pl JOIN items i ON i.id = pl.item_id
        WHERE pl.platform = ? AND i.mgmt_no = ? AND i.status != 'sold' AND (? = 1 OR pl.status = 'active')
        ORDER BY pl.first_seen_at DESC LIMIT 1`).bind(platform, m, draft ? 1 : 0).first();
    if (!target) { missing.push(`${m}：${platform}の出品が見つかりません`); continue; }
    let source = null;
    for (const sp of ['メルカリ', 'ヤフーフリマ']) {
      if (sp === platform) continue;
      source = await env.DB.prepare(`SELECT pl.platform, pl.external_id, pl.url FROM platform_listings pl
          WHERE pl.platform = ? AND pl.status = 'active' AND pl.item_id = ? ORDER BY pl.first_seen_at DESC LIMIT 1`).bind(sp, target.item_id).first();
      if (source) { source.key = KEY[sp]; break; }
    }
    if (!source) { missing.push(`${m}：正しい写真を読める出品（メルカリ・ヤフーフリマ）がありません`); continue; }
    items.push({ key, platform, ...target, source, shipping: SHIPPING[key], max_photos: 20 });
  }
  return json({ items, missing });
}

// PCから：結果
async function result(req, env) {
  const b = await req.json().catch(() => null);
  const platform = NAME[b?.key];
  if (!platform || !b.old_external_id || !b.stage) return fail('内容が正しくありません');
  const test = b.test ? 1 : 0;
  const cur = await env.DB.prepare('SELECT id FROM relists WHERE platform = ? AND old_external_id = ? ORDER BY id DESC LIMIT 1')
    .bind(platform, b.old_external_id).first();
  const status = { published: 'published', deleted: 'done', stopped: 'stopped', dup: 'dup', error: 'error' }[b.stage];
  if (!status) return fail('結果の種類が正しくありません');
  const msg = String(b.message || '').slice(0, 500) || null;
  if (cur && b.stage !== 'error' && b.stage !== 'published') {
    await env.DB.prepare(`UPDATE relists SET status = ?, new_external_id = COALESCE(?, new_external_id), message = COALESCE(?, message), updated_at = datetime('now') WHERE id = ?`)
      .bind(status, b.new_external_id || null, msg, cur.id).run();
  } else {
    await env.DB.prepare(`INSERT INTO relists (platform, item_id, old_external_id, new_external_id, title, old_price, new_price, status, message, test)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(platform, Number(b.item_id) || null, b.old_external_id, b.new_external_id || null, String(b.title || '').slice(0, 200) || null,
        Number(b.old_price) || null, Number(b.new_price) || null, status, msg, test).run();
  }
  if (b.stage === 'deleted' || b.stage === 'stopped') {
    const row = await env.DB.prepare('SELECT * FROM relists WHERE platform = ? AND old_external_id = ? ORDER BY id DESC LIMIT 1').bind(platform, b.old_external_id).first();
    const stmts = [env.DB.prepare(b.stage === 'deleted'
      ? "UPDATE platform_listings SET status = 'relisted' WHERE platform = ? AND external_id = ?"
      : "UPDATE platform_listings SET status = 'paused' WHERE platform = ? AND external_id = ?").bind(platform, b.old_external_id)];
    // 新しい出品を、同じ商品に結び付けておく（値下げはここから続く）
    if (row?.new_external_id && row.item_id) {
      stmts.push(env.DB.prepare(`INSERT INTO platform_listings (platform, external_id, item_id, title, price, url, status, first_seen_at, last_seen_at)
          VALUES (?, ?, ?, ?, ?, ?, 'active', datetime('now'), datetime('now'))
          ON CONFLICT(platform, external_id) DO UPDATE SET item_id = excluded.item_id, price = excluded.price`)
        .bind(platform, row.new_external_id, row.item_id, row.title, row.new_price, b.new_url || null));
      stmts.push(env.DB.prepare('INSERT OR REPLACE INTO platform_items (platform, external_id, item_id) VALUES (?, ?, ?)').bind(platform, row.new_external_id, row.item_id));
    }
    // 1回うまくいったフリマは、毎晩の自動に入れる
    if (test) stmts.push(env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value = '1'").bind(`relist_ok_${b.key}`));
    await env.DB.batch(stmts);
  }
  return json({ ok: true });
}

// 出品の一覧を受け取った時：再出品したばかりの新しい出品（IDが分からなかったもの）を、同じ商品に結び付ける
export async function relistedItemFor(env, platform, title) {
  const { results } = await env.DB.prepare(`SELECT item_id, title FROM relists WHERE platform = ? AND status IN ('done', 'stopped', 'dup', 'published')
      AND new_external_id IS NULL AND created_at > datetime('now', '-10 days')`).bind(platform).all();
  const ids = new Set(results.filter((r) => r.item_id && sameTitle(r.title, title)).map((r) => r.item_id));
  return ids.size === 1 ? [...ids][0] : null;
}

export async function handleRelistAgent(req, env, url) {
  if (req.method === 'GET' && url.pathname === '/api/agent/relist-queue') return queue(env, url);
  if (req.method === 'POST' && url.pathname === '/api/agent/relist-result') return result(req, env);
  if (req.method === 'GET' && url.pathname === '/api/agent/relist-fix') return fixQueue(env, url);
  return null;
}

// アプリの画面：状態と設定
export async function handleRelist(req, env, url) {
  if (url.pathname !== '/api/relist') return null;
  if (req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    const put = (k, v) => env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(k, String(v)).run();
    if (typeof b.off === 'boolean') await put('relist_off', b.off ? '1' : '0');
    for (const k of ['relist_days', 'relist_increase', 'relist_per_day', ...Object.keys(NAME).map((x) => `relist_per_day_${x}`)]) {
      if (b[k] !== undefined && b[k] !== '' && Number.isFinite(Number(b[k])) && Number(b[k]) >= 0) await put(k, Math.round(Number(b[k])));
    }
    for (const x of Object.keys(NAME)) {
      for (const f of ['time', 'end']) {
        const t = b[`relist_${f}_${x}`];
        if (t === undefined) continue;
        if (!okTime(t)) return fail('時刻は 10:00 のように入れてください');
      }
      const st = b[`relist_time_${x}`], en = b[`relist_end_${x}`];
      if (st !== undefined && en !== undefined && pad(st) >= pad(en)) return fail(`${NAME[x]}の終わりの時刻は、始まりより後にしてください`);
      if (st !== undefined) await put(`relist_time_${x}`, pad(st));
      if (en !== undefined) await put(`relist_end_${x}`, pad(en));
    }
  }
  const s = await relistSettings(env);
  const { results: recent } = await env.DB.prepare(`SELECT r.platform, r.status, r.message, r.old_price, r.new_price, r.title, r.created_at, i.mgmt_no
      FROM relists r LEFT JOIN items i ON i.id = r.item_id ORDER BY r.id DESC LIMIT 15`).all();
  const waiting = await env.DB.prepare(`SELECT pl.platform, COUNT(*) AS n FROM platform_listings pl JOIN items i ON i.id = pl.item_id
      WHERE pl.status = 'active' AND i.status != 'sold' AND julianday('now') - julianday(pl.first_seen_at) >= ? GROUP BY pl.platform`).bind(s.days).all();
  return json({ settings: s, recent, waiting: Object.fromEntries(waiting.results.map((r) => [r.platform, r.n])) });
}
