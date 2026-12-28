-- 自動の再出品の記録（古い出品を消して、同じ内容で出し直す）
--   status：published（新しく出品した・古いのはまだ）/ done（古いのを削除）/ stopped（古いのは削除できず一時停止）
--           dup（古いのを消せなかった：二重に出ている）/ error（新しい出品ができなかった・古いのはそのまま）
CREATE TABLE relists (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  platform TEXT NOT NULL,              -- メルカリ / ラクマ / ヤフーフリマ
  item_id INTEGER,
  old_external_id TEXT NOT NULL,
  new_external_id TEXT,
  title TEXT,
  old_price INTEGER,
  new_price INTEGER,
  status TEXT NOT NULL,
  message TEXT,
  test INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_relists_old ON relists(platform, old_external_id);
CREATE INDEX idx_relists_created ON relists(created_at);
