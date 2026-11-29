-- 写真が届いたら自動で：写真の割り当て（Gemini）→ 出品文（Gemini）
ALTER TABLE photo_folders ADD COLUMN first_seen_at TEXT;
ALTER TABLE photo_folders ADD COLUMN ai_tried_at TEXT;
ALTER TABLE photo_folders ADD COLUMN auto_assigned INTEGER NOT NULL DEFAULT 0;
ALTER TABLE items ADD COLUMN ai_gen_at TEXT;
-- 今までのフォルダは自動の対象にしない（新しく届いた分から）
UPDATE photo_folders SET first_seen_at = COALESCE(synced_at, datetime('now')), ai_tried_at = datetime('now');
