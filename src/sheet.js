// 仕入れを取り込んだら、併用している管理表（ブランドせどり管理表の「在庫管理」シート）へ書き写す
//
// 守ること（MASAさんとの約束）
// ・すでにある行は変えない・消さない。いちばん下の「まだ何も入っていない行」に書くだけ
// ・書くのは A プラットフォーム／B 仕入れ日／F 管理番号／G 商品名／H ランク／I 仕入値 の6か所だけ
//   （目安価格・損益分岐点などの計算式や、撮影代の列には触らない）
// ・同じ管理番号がシートにすでにあれば書かない（二重に入らないように）
// ・書く直前に、書く場所が空いているかをもう一度確かめる
//
// 売れた時（MASAさんの依頼で追加）
// ・その管理番号の行の N 売上日／O 販売価格／P 送料 を書く。空いている所か、前にアプリが書いた値のままの所だけ
//   （手で書き直した所は上書きしない）
// ・A プラットフォームが「メルカリ」（最初に入れる値）か空で、ほかの所で売れた時だけ、売れた所に書き換える

import { accessToken } from './drive.js';

export const LEDGER_ID = '1_6fkybVcvq30UxI_nqTooteQqSKrcTAfKoB59JiW-Gc';
const SHEET = '在庫管理';
const API = 'https://sheets.googleapis.com/v4/spreadsheets';
const LOCK_MS = 120_000;
const q = (s) => `'${s.replace(/'/g, "''")}'`;

// 計算式と間違えられないように（= + - @ で始まる文字）
const text = (s) => { const t = String(s ?? '').trim(); return /^[=+\-@']/.test(t) ? `'${t}` : t; };
const slash = (d) => (d ? d.replace(/-/g, '/') : '');
const empty = (v) => v === undefined || v === null || String(v).trim() === '';

export function itemTitle(it) {
  return [it.brand_raw || it.brand, it.name, it.notes].map((x) => String(x || '').trim()).filter(Boolean).join('　');
}

export function rowValues(it, platform = 'メルカリ') {
  return { ab: [platform, slash(it.purchase_date)], fi: [text(it.mgmt_no), text(itemTitle(it)), text(it.rank), it.cost ?? ''] };
}

// シートの中身（A〜I列）から、見出しの行・最後に何か入っている行・管理番号の一覧を出す
export function scan(values) {
  const head = values.findIndex((r) => String(r[0] ?? '').trim() === 'プラットフォーム' && String(r[5] ?? '').trim() === '管理番号');
  if (head < 0) throw new Error('「在庫管理」シートの見出しの行（プラットフォーム・管理番号）が見つかりません');
  let last = head;
  const mgmt = new Set();
  values.forEach((r, i) => {
    if (i <= head) return;
    if (r.slice(0, 9).some((v) => !empty(v))) last = i;
    if (!empty(r[5])) mgmt.add(String(r[5]).trim());
  });
  return { head: head + 1, last: last + 1, mgmt }; // 行番号は1から
}

async function gfetch(env, path, init = {}) {
  const token = await accessToken(env);
  const res = await fetch(`${API}/${LEDGER_ID}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(init.headers || {}) } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const m = data.error?.message || res.status;
    if (res.status === 403 && /scope|insufficient/i.test(String(m))) throw Object.assign(new Error('スプレッドシートに書く許可がまだありません。設定画面で「Googleとつなぎ直す」を押して、スプレッドシートの許可にチェックを入れてください'), { noScope: true });
    if (/has not been used|is disabled|SERVICE_DISABLED/i.test(JSON.stringify(data))) throw Object.assign(new Error('Google Cloud で「Google Sheets API」がまだ有効になっていません。Google Cloud の「APIとサービス」で有効にしてください'), { noScope: true });
    throw new Error(`スプレッドシートに書けませんでした（${m}）`);
  }
  return data;
}

async function lock(env) {
  const now = Date.now();
  const r = await env.DB.prepare(`INSERT INTO settings (key, value) VALUES ('sheet_lock', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE CAST(settings.value AS INTEGER) < ?`).bind(String(now), now - LOCK_MS).run();
  return (r.meta?.changes ?? 0) > 0;
}
const unlock = (env) => env.DB.prepare("DELETE FROM settings WHERE key = 'sheet_lock'").run();

// 順番待ちを書き写す（取込みの直後と、15分ごとの見回りで呼ぶ）
export async function exportToSheet(env, { limit = 50 } = {}) {
  if (!env.GOOGLE_REFRESH_TOKEN) return { skipped: 'Googleとまだつながっていません' };
  const off = await env.DB.prepare("SELECT value FROM settings WHERE key = 'sheet_export_off'").first();
  if (off?.value === '1') return { skipped: '書き写しは止めています' };
  const { results: items } = await env.DB.prepare(`SELECT i.id, i.mgmt_no, i.brand, i.brand_raw, i.name, i.notes, i.rank, i.cost, i.purchase_date
      FROM sheet_exports s JOIN items i ON i.id = s.item_id WHERE s.kind = 'purchase' AND s.status IN ('pending', 'error') ORDER BY i.id LIMIT ?`).bind(limit).all();
  const { results: sales } = await env.DB.prepare(`SELECT s.item_id, s.kind, s.written_json, i.mgmt_no, x.platform, x.sold_date, x.price, x.shipping
      FROM sheet_exports s JOIN items i ON i.id = s.item_id LEFT JOIN sales x ON x.item_id = s.item_id
      WHERE s.kind IN ('sale', 'unsale') AND s.status IN ('pending', 'error') ORDER BY s.updated_at LIMIT 20`).all();
  if (!items.length && !sales.length) return { written: 0 };
  if (!(await lock(env))) return { busy: true };
  const out = {};
  try {
    if (items.length) Object.assign(out, await exportPurchases(env, items));
    if (sales.length) out.sales = await exportSales(env, sales);
    return out;
  } finally {
    await unlock(env);
  }
}

async function sheetInfo(env) {
  const meta = await gfetch(env, '?fields=sheets.properties(title,gridProperties.rowCount)');
  const sh = meta.sheets?.find((s) => s.properties.title === SHEET);
  if (!sh) throw new Error('「在庫管理」シートが見つかりません');
  return sh.properties.gridProperties.rowCount;
}

async function exportPurchases(env, items) {
  try {
    const rowCount = await sheetInfo(env);
    const got = await gfetch(env, `/values/${encodeURIComponent(`${q(SHEET)}!A1:I${rowCount}`)}?valueRenderOption=UNFORMATTED_VALUE`);
    const { last, mgmt } = scan(got.values || []);

    const done = [];
    const write = [];
    for (const it of items) {
      if (mgmt.has(String(it.mgmt_no).trim())) done.push({ id: it.id, status: 'skipped', row: null, msg: 'シートにすでにありました' });
      else write.push(it);
    }
    const first = last + 1;
    if (write.length && first + write.length - 1 > rowCount) {
      throw new Error(`シートのいちばん下に空いている行が足りません（あと${write.length}行必要です）。シートの下に行を足してください`);
    }
    if (write.length) {
      // 書く直前に、書く場所がほんとうに空いているかを確かめる
      const end = first + write.length - 1;
      const chk = await gfetch(env, `/values/${encodeURIComponent(`${q(SHEET)}!A${first}:I${end}`)}?valueRenderOption=UNFORMATTED_VALUE`);
      if ((chk.values || []).some((r) => r.some((v) => !empty(v)))) throw new Error('書こうとした行に、すでに何か入っていました。念のため書くのをやめました');
      const data = write.flatMap((it, k) => {
        const r = first + k;
        const v = rowValues(it);
        return [{ range: `${q(SHEET)}!A${r}:B${r}`, values: [v.ab] }, { range: `${q(SHEET)}!F${r}:I${r}`, values: [v.fi] }];
      });
      await gfetch(env, '/values:batchUpdate', { method: 'POST', body: JSON.stringify({ valueInputOption: 'USER_ENTERED', data }) });
      write.forEach((it, k) => done.push({ id: it.id, status: 'done', row: first + k, msg: null }));
    }
    await env.DB.batch(done.map((d) => env.DB.prepare("UPDATE sheet_exports SET status = ?, sheet_row = ?, message = ?, updated_at = datetime('now') WHERE item_id = ? AND kind = 'purchase'")
      .bind(d.status, d.row, d.msg, d.id)));
    return { written: write.length, skipped: done.length - write.length, rows: write.length ? [first, first + write.length - 1] : null };
  } catch (e) {
    await env.DB.prepare(`UPDATE sheet_exports SET status = 'error', message = ?, updated_at = datetime('now')
        WHERE kind = 'purchase' AND status IN ('pending', 'error') AND item_id IN (${items.map(() => '?').join(',')})`).bind(e.message.slice(0, 300), ...items.map((x) => x.id)).run();
    return { error: e.message };
  }
}

// アプリの売れた場所 → 管理表のプラットフォームの書き方（管理表の計算式は「ペイペイフリマ」で手数料を計算している）
const SHEET_PLATFORM = { ヤフーフリマ: 'ペイペイフリマ', 'Yahoo!フリマ': 'ペイペイフリマ', PayPayフリマ: 'ペイペイフリマ' };
export const sheetPlatform = (p) => SHEET_PLATFORM[p] || p;

// 日付 → スプレッドシートの日付の数（1899/12/30 から数えた日数）
export const serial = (d) => { const [y, m, dd] = d.split('-').map(Number); return Date.UTC(y, m - 1, dd) / 86400000 + 25569; };
const same = (a, b) => !empty(a) && !empty(b) && String(a).replace(/[¥,\s]/g, '') === String(b).replace(/[¥,\s]/g, '');

// 売れた行に書くもの（cur：今のシートの値 [A, N, O, P]、prev：前にアプリが書いた値）
export function salePlan(cur, sale, prev = {}) {
  const [a, n, o, p] = cur;
  const want = { N: serial(sale.sold_date), O: sale.price, P: sale.shipping ?? 0 };
  const now = { N: n, O: o, P: p };
  const set = {};
  const kept = [];
  for (const k of ['N', 'O', 'P']) {
    if (same(now[k], want[k])) continue;
    if (empty(now[k]) || same(now[k], prev[k])) set[k] = want[k];
    else kept.push(k);
  }
  const plat = sheetPlatform(sale.platform);
  const curA = String(a ?? '').trim();
  if (plat && plat !== curA && (curA === '' || curA === 'メルカリ' || curA === prev.A)) set.A = plat;
  return { set, kept, prevA: set.A !== undefined ? curA : (prev.prevA ?? null) };
}

// 取り消した時に消すもの：アプリが書いた値のままの所だけ
export function unsalePlan(cur, prev = {}) {
  const [a, n, o, p] = cur;
  const set = {};
  for (const [k, v] of [['N', n], ['O', o], ['P', p]]) if (prev[k] !== undefined && same(v, prev[k])) set[k] = '';
  if (prev.A && String(a ?? '').trim() === prev.A && prev.prevA !== null && prev.prevA !== undefined) set.A = prev.prevA;
  return set;
}

async function exportSales(env, jobs) {
  const res = [];
  let rowCount;
  let fcol;
  for (const j of jobs) {
    const prev = JSON.parse(j.written_json || '{}');
    try {
      if (j.kind === 'sale' && !j.sold_date) { await finish(env, j, 'skipped', null, null, '売れた記録がありません'); continue; }
      rowCount ??= await sheetInfo(env);
      fcol ??= (await gfetch(env, `/values/${encodeURIComponent(`${q(SHEET)}!F1:F${rowCount}`)}?valueRenderOption=UNFORMATTED_VALUE`)).values || [];
      const rows = fcol.map((r, i) => (String(r[0] ?? '').trim() === String(j.mgmt_no).trim() ? i + 1 : 0)).filter(Boolean);
      if (!rows.length) {
        // 仕入れの転記がまだ（順番待ち）なら、あとでもう一度
        const wait = await env.DB.prepare("SELECT 1 FROM sheet_exports WHERE item_id = ? AND kind = 'purchase' AND status IN ('pending', 'error')").bind(j.item_id).first();
        throw new Error(wait ? '仕入れの転記がまだです（あとで書きます）' : `シートに管理番号「${j.mgmt_no}」の行がありません`);
      }
      if (rows.length > 1) throw new Error(`シートに管理番号「${j.mgmt_no}」の行が${rows.length}つあるので、どれか分かりません（${rows.join('・')}行目）`);
      const r = rows[0];
      const got = await gfetch(env, `/values:batchGet?ranges=${encodeURIComponent(`${q(SHEET)}!A${r}`)}&ranges=${encodeURIComponent(`${q(SHEET)}!N${r}:P${r}`)}&valueRenderOption=UNFORMATTED_VALUE`);
      const a = got.valueRanges?.[0]?.values?.[0]?.[0];
      const [n, o, p] = got.valueRanges?.[1]?.values?.[0] || [];
      let set; let written; let msg = null;
      if (j.kind === 'sale') {
        const plan = salePlan([a, n, o, p], j, prev);
        set = plan.set;
        written = { N: serial(j.sold_date), O: j.price, P: j.shipping ?? 0, A: set.A ?? prev.A, prevA: plan.prevA };
        if (plan.kept.length) msg = `${plan.kept.map((k) => ({ N: '売上日', O: '販売価格', P: '送料' })[k]).join('・')}は手で入っていたので変えていません`;
      } else {
        set = unsalePlan([a, n, o, p], prev);
        written = {};
      }
      const data = Object.entries(set).map(([col, v]) => ({ range: `${q(SHEET)}!${col}${r}`, values: [[v === '' ? '' : v]] }));
      // 売上日は日付として入れる（数のままだと表示が変わるため、文字の日付で渡してシートに日付と読ませる）
      for (const d of data) if (d.range.endsWith(`N${r}`) && d.values[0][0] !== '') d.values[0][0] = slash(j.sold_date);
      if (data.length) await gfetch(env, '/values:batchUpdate', { method: 'POST', body: JSON.stringify({ valueInputOption: 'USER_ENTERED', data }) });
      await finish(env, j, 'done', r, JSON.stringify(written), msg);
      res.push({ mgmt_no: j.mgmt_no, row: r, cells: Object.keys(set) });
    } catch (e) {
      await finish(env, j, 'error', null, j.written_json, e.message.slice(0, 300));
      res.push({ mgmt_no: j.mgmt_no, error: e.message });
      if (e.noScope) break;
    }
  }
  return res;
}

const finish = (env, j, status, row, written, msg) => env.DB.prepare(`UPDATE sheet_exports SET status = ?, sheet_row = COALESCE(?, sheet_row),
    written_json = ?, message = ?, updated_at = datetime('now') WHERE item_id = ? AND kind = ?`).bind(status, row, written, msg, j.item_id, j.kind).run();

// 売れた・送料が変わった・取り消した時に呼ぶ（書き写しは15分ごとの見回りか、すぐ後ろで）
export async function queueSale(env, itemId, kind = 'sale') {
  const other = kind === 'sale' ? 'unsale' : 'sale';
  // 前にアプリが書いた値は、取り消し・書き直しで使うので引き継ぐ
  const prev = await env.DB.prepare('SELECT written_json FROM sheet_exports WHERE item_id = ? AND kind IN (?, ?) ORDER BY updated_at DESC LIMIT 1')
    .bind(itemId, other, kind).first();
  if (kind === 'unsale' && !prev?.written_json) {
    await env.DB.prepare("DELETE FROM sheet_exports WHERE item_id = ? AND kind = 'sale'").bind(itemId).run();
    return;
  }
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sheet_exports WHERE item_id = ? AND kind = ?').bind(itemId, other),
    env.DB.prepare(`INSERT INTO sheet_exports (item_id, kind, status, written_json) VALUES (?, ?, 'pending', ?)
        ON CONFLICT(item_id, kind) DO UPDATE SET status = 'pending', message = NULL, written_json = COALESCE(sheet_exports.written_json, excluded.written_json), updated_at = datetime('now')`)
      .bind(itemId, kind, prev?.written_json ?? null),
  ]);
}

// 取り込んだ商品を順番待ちに入れて、すぐ書き写す
export async function queueAndExport(env, batchId) {
  await env.DB.prepare("INSERT OR IGNORE INTO sheet_exports (item_id, kind) SELECT id, 'purchase' FROM items WHERE import_batch_id = ?").bind(batchId).run();
  return exportToSheet(env).catch((e) => ({ error: e.message }));
}

// 設定画面：状態と、止める・再開する・やり直す
export async function handleSheet(req, env, url) {
  if (url.pathname === '/api/sheet' && req.method === 'GET') {
    const { results } = await env.DB.prepare('SELECT status, COUNT(*) AS n FROM sheet_exports GROUP BY status').all();
    const err = await env.DB.prepare("SELECT s.message, s.kind, i.mgmt_no FROM sheet_exports s JOIN items i ON i.id = s.item_id WHERE s.status = 'error' ORDER BY s.updated_at DESC LIMIT 1").first();
    const last = await env.DB.prepare("SELECT s.sheet_row, s.updated_at, i.mgmt_no FROM sheet_exports s JOIN items i ON i.id = s.item_id WHERE s.status = 'done' ORDER BY s.updated_at DESC, s.sheet_row DESC LIMIT 1").first();
    const off = await env.DB.prepare("SELECT value FROM settings WHERE key = 'sheet_export_off'").first();
    return Response.json({ counts: Object.fromEntries(results.map((r) => [r.status, r.n])), error: err, last, off: off?.value === '1',
      url: `https://docs.google.com/spreadsheets/d/${LEDGER_ID}/edit` });
  }
  if (url.pathname === '/api/sheet' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    if (typeof b.off === 'boolean') {
      await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('sheet_export_off', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(b.off ? '1' : '0').run();
    }
    return Response.json(b.run ? await exportToSheet(env) : { ok: true });
  }
  return null;
}
