-- フリマの出品を初めて見つけた日時（出品から何日たったかを見るため）
ALTER TABLE platform_listings ADD COLUMN first_seen_at TEXT;
