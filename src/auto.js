// 外注さんの写真がドライブに届いたら、自動で進める
//   ① 写真フォルダがどの商品か Gemini に聞き、自信が高ければ割り当てる（未出品の商品だけ）
//   ② 写真のそろった未出品の商品の出品文と価格を Gemini で作る
//   → MASAさんがアプリで確認して「確認して保存」→ 夜中に自宅PCが3つのフリマに下書きを作る
// ※ 15分ごとに少しずつ（1回で外に問い合わせられる数に上限があるため、それぞれ1件ずつ）

import { suggestFolder, generate } from './listings.js';
import { assignFolder } from './photos.js';
import { notifyAll } from './push.js';

const AUTO_MIN_CONFIDENCE = 0.8;
const SETTLE_MINUTES = 60; // 外注さんが写真を入れ終わるのを待つ時間

export async function autoWork(env) {
  if (!env.GEMINI_API_KEY && env.GEMINI_MOCK !== '1') return { skipped: 'Geminiの鍵がまだです' };
  const out = {};

  // ① 写真フォルダの割り当て
  const folder = await env.DB.prepare(`SELECT drive_id, date_label, number FROM photo_folders
      WHERE status = 'unassigned' AND ai_tried_at IS NULL AND photo_count > 0
        AND first_seen_at <= datetime('now', ?)
      ORDER BY first_seen_at, CAST(number AS INTEGER) LIMIT 1`).bind(`-${SETTLE_MINUTES} minutes`).first();
  if (folder) {
    await env.DB.prepare("UPDATE photo_folders SET ai_tried_at = datetime('now') WHERE drive_id = ?").bind(folder.drive_id).run();
    try {
      const { hit, confidence } = await suggestFolder(folder.drive_id, env);
      out.folder = { folder: `${folder.date_label}-${folder.number}`, mgmt_no: hit?.mgmt_no || null, confidence };
      if (hit && hit.status === 'in_stock' && confidence >= AUTO_MIN_CONFIDENCE) {
        const res = await assignFolder(folder.drive_id, new Request('https://x/', {
          method: 'POST', body: JSON.stringify({ item_id: hit.id, auto: true }),
        }), env);
        out.folder.assigned = res.ok;
      }
    } catch (e) { out.folder = { error: e.message }; }
  }

  // ② 出品文（失敗したら6時間あけてやり直す）
  const item = await env.DB.prepare(`SELECT i.id, i.mgmt_no FROM items i
      WHERE i.status = 'in_stock'
        AND EXISTS (SELECT 1 FROM photos p WHERE p.item_id = i.id)
        AND NOT EXISTS (SELECT 1 FROM listings l WHERE l.item_id = i.id)
        AND (i.ai_gen_at IS NULL OR i.ai_gen_at <= datetime('now', '-6 hours'))
      ORDER BY i.purchase_date, i.id LIMIT 1`).first();
  if (item) {
    await env.DB.prepare("UPDATE items SET ai_gen_at = datetime('now') WHERE id = ?").bind(item.id).run();
    const res = await generate(item.id, env);
    out.listing = { mgmt_no: item.mgmt_no, ok: res.ok };
    if (!res.ok) out.listing.error = (await res.json().catch(() => ({}))).error;
    if (res.ok) await notifyAll(env).catch(() => {}); // iPhoneに「確認待ち」を知らせる
  }
  return out;
}
