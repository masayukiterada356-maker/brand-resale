# 経費メモ

出先で経費（電車・飛行機・高速道路・ガソリン・宿泊）をスマホに記録し、
会社のシステムへ転記するまで「未精算」として期限付きで管理するWebアプリ（PWA）。

- 公開先: https://keihi-memo.zaiko-mmglcl.workers.dev （Cloudflare Workers）
- データは端末内（IndexedDB）にのみ保存。サーバーには送らない。
- 1つの経費メモに複数の明細と、領収書写真を最大5枚まで付けられる。
- 精算期限は、最も早い明細の日（宿泊はチェックアウト日）から7日。

## 構成
- `public/index.html` … アプリ本体（HTML/CSS/JS 1ファイル）
- `public/sw.js` … オフライン用 Service Worker（更新時は `keihi-vN` を上げる）
- `public/manifest.webmanifest`, アイコン
- `build.py` … `public/` を `build/worker.js` に埋め込む
- `test/` … Playwright による動作確認スクリプト

## 更新手順
1. `public/index.html` の `VERSION` を上げる（アプリ内の「新しい版があります」表示に使う）
2. `public/sw.js` の `keihi-vN` を上げる
3. `python3 build.py` で、表示されたバージョンが正しいことを確認
4. `npx wrangler deploy`（このフォルダで実行）

## テスト
`node test/flight.test.js public <スクショ出力先>` のように、`public` フォルダを引数にして実行する。
`test/multi-items.test.js` は旧版からの移行も確かめるため、旧版を `public/old.html` に置いて実行する。
