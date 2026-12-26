-- 結び付けを「外した」組み合わせ（同じ間違いを自動でくり返さないため）
CREATE TABLE link_rejects (
  platform TEXT NOT NULL,
  external_id TEXT NOT NULL,
  item_id INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (platform, external_id, item_id)
);
