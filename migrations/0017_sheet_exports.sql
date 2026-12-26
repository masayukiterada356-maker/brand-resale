-- 併用している管理表（Googleスプレッドシート）へ書き写す順番待ち
--   kind：purchase＝仕入れ（いちばん下の空いた行に書く）／sale＝売れた（その管理番号の行に売上日・販売価格・送料）
--         unsale＝「売れた」を取り消した（アプリが書いた売上の値だけ消して、プラットフォームを元に戻す）
CREATE TABLE sheet_exports (
  item_id INTEGER NOT NULL REFERENCES items(id),
  kind TEXT NOT NULL DEFAULT 'purchase',
  status TEXT NOT NULL DEFAULT 'pending', -- pending / done / skipped / error
  sheet_row INTEGER,
  written_json TEXT,                       -- アプリが書いた値（あとで書き直す・消す時に、手で直した所を守るため）
  message TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (item_id, kind)
);
CREATE INDEX idx_sheet_exports_status ON sheet_exports(status);
