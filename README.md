# receipt-expiry-webapp

レシート画像から食材と賞味期限を抽出し、在庫を管理する PWA。仕様は `01_要件定義書_機能仕様書.md`〜`03_プログラム設計書_詳細設計書.md`。

## 構成

- `public/` — PWA の静的ファイル（HTML/CSS/JS、Service Worker、アイコン）。`js/backup.js` が在庫の JSON バックアップを処理
- `functions/api/analyze.js` — Cloudflare Pages Functions。Gemini API へのプロキシと応答検証
- `oci/` — OCI VM 上で動かす Node サーバーと Nginx の設定
- `deploy-cloudflare.sh` — Cloudflare Pages への Direct Upload スクリプト

## ローカル実行

```bash
cd receipt-expiry-pwa
PORT=8099 node oci/server.js
# http://localhost:8099/
```

Gemini API キーは設定画面から各自で登録できます。共有キーを使う場合は `GEMINI_API_KEY` を環境変数に設定してください。

## Cloudflare Pages へのデプロイ

```bash
cd receipt-expiry-pwa
npx wrangler@4 login
./deploy-cloudflare.sh
```

公開 URL: https://receipt-expiry-pwa.pages.dev

## CI

`.github/workflows/ci.yml` が PR と main push で JavaScript 構文・自動テスト（`node --test tests/*.js`）・JSON・Shell 構文・Pages Functions のビルドを検証します。main への push では、以下の Repository secrets が揃っていれば Cloudflare Pages へ自動デプロイします。

- `CLOUDFLARE_API_TOKEN` — Pages:Edit / Account:Read 権限の API トークン
- `CLOUDFLARE_ACCOUNT_ID` — Cloudflare アカウント ID
- `GEMINI_API_KEY` — 任意。設定すると共有キーを Pages の Secret に同期します

## レート制限

上限値の唯一の定義は `receipt-expiry-pwa/functions/shared/limits.js` です（以下は概要）。

| 対象 | 枠 | 備考 |
| --- | --- | --- |
| `/api/analyze`（共有キー） | 5回/分・20回/日 | IP 単位 |
| `/api/analyze`（BYOK） | 30回/分・200回/日 | **BYOK も制限対象**（共有キー枠のバイパス防止） |
| `/api/validate-key` | 10回/分 | IP 単位 |

- 参照先は Cloudflare では `RATE_LIMITER_DO`（Durable Object）→ `RATE_LIMIT_KV`、OCI / ローカルではプロセス内カウンタ。
- **KV / DO 障害時は fail-closed**。`503 RATE_LIMIT_UNAVAILABLE` を返し、上限を素通りさせません（以前の「障害時は継続」から変更）。
- 日次バケットの境界は **Asia/Tokyo**（JST 翌日 00:00 に失効）。UTC 境界だと日次枠が 09:00 JST に切り替わってしまいます。
- KV は原子的インクリメントを持たないため KV 経路は best-effort（同時リクエストで過小カウントになり得る）。厳密にしたい場合は `ratelimit-worker/` の Durable Object を使います。
- `wrangler.toml` の KV namespace は `receipt-expiry-rate-limit`（バインディング `RATE_LIMIT_KV`）。


## 通知（Web Push）の運用

- 送信は `functions/notify.js`（Cron Worker、`wrangler.notify.toml`）。**Cron は毎時 `0 * * * *`** です。実際に送るかは `functions/shared/schedule.js` の `shouldSendAtHour()` が JST の設定時刻で判定し、同日未送信なら catch-up します。
- 購読以外の管理キー（`metrics:` / `subrate:` / `subcount:total`）は走査しません（`functions/shared/reminder.js`）。
- OCI のみで運用する場合は `REMINDERS_ENABLED=1` で `oci/server.js` 内のタイマー（60 秒間隔）を有効にします。Cloudflare Cron と併用すると二重送信になるため、既定は無効です。


## セキュリティヘッダ（`SECURITY_HEADERS`）

本番は次の 3 経路で同じヘッダを付けます。値がずれると片方の経路だけ無防備になるため、`tests/security-headers.test.js` が一致を検査します。

| 経路 | 実装 |
| --- | --- |
| Cloudflare Pages | `public/_headers` |
| OCI nginx | `oci/nginx.conf` の `add_header` |
| OCI Node（nginx なし） | `oci/security-headers.js`（`SECURITY_HEADERS=1` のときのみ） |

- 付与するのは `X-Content-Type-Options` / `Referrer-Policy` / `X-Frame-Options` / `Permissions-Policy` / `Content-Security-Policy`。
- CSP は `default-src 'self'` を既定とし、AdSense の配信元だけを allowlist しています。Google が公式サポートするのは nonce ベースの strict CSP のみで、静的ホスティングでは nonce を発行できないため allowlist 方式です。広告が出なくてもアプリ本体は動作します。
- `SECURITY_HEADERS=1 node oci/server.js` で E2E（`playwright.config.js`）と同じヘッダを再現できます。ディレクティブの根拠は `oci/security-headers.js` のコメントを参照。


## OCI の単一プロセス前提

`oci/kv-adapter.js` は **1 プロセスのみ**を前提としたローカル永続 KV（`$DATA_DIR/store.json`）です。同じ `DATA_DIR` を複数プロセスで共有すると最後の書き込みが勝ち、レート制限カウンタや購読が欠落します。

- ロックファイルによる多重起動検知は入れていません。クラッシュで残ったロックが次回起動を永久に失敗させること、PID 再利用や NFS 越しでは検知にならないこと、E2E がプロセスごとにアダプタを生成することが理由です（詳細は `oci/kv-adapter.js` のコメント）。
- systemd の `oci/receipt-expiry.service` を単一インスタンスで動かしてください。水平分割する場合は Cloudflare KV / Durable Object など外部の強整合ストアへ置き換えてください。


## ブランチ保護

`main` は PR 経由のマージのみ、`ci` チェック成功が必須、force push と削除は禁止です。GitHub では PR 作成者が自分の PR を承認できないため、承認要件は 0 件（作成者が `ci` 通過後に自分でマージ可能）です。


## 追加機能

- **オフライン解析キュー:** オフラインで撮影したレシートを端末に保存し、接続復帰後に自動解析（APIキーは保存しない）
- **消費・廃棄履歴:** 削除時に「食べた / 捨てた」を記録し、今月の件数を設定画面で表示
- **賞味期限の学習:** 編集した期限を食材名ごとに端末内へ保存し、次回の確認画面の初期値に反映（AIへは送らない）
- **期限通知:** 設定で有効にすると、最も近い賞味期限の日付だけをサーバーへ登録し、Cron Worker が Web Push を送信（食材名・数量は送信しない）
- **JSONバックアップ:** 設定画面から在庫をエクスポート/インポート

通知の仕組み: `functions/notify.js`（`wrangler.notify.toml` の Cron Worker、秘密鍵は Cloudflare Secret）、Pages Functions に `/api/push/*`、KV バインディングは `PUSH_KV` です。


最新の追加対応:

- バックアップ v3: 在庫に加えて消費履歴と学習した賞味期限も JSON に含め、復元時は ID / 食材名でマージ
- 在庫の検索（食材名・メモ）と並び替え（期限 / 名前 / 登録日 / 保存場所）
- CI が Pages と通知 Worker の両方をデプロイし、Playwright の E2E テストも実行
- テスト: `node --test tests/*.js` と `npm run test:e2e`


さらに:

- BYOK キーは保存前に `/api/validate-key` で Gemini へ検証し、無効キーを保存しない
- オフラインキューは設定画面で個別再試行・削除が可能（最大3回）
- 共有キーのレート制限は Durable Object で厳密にカウント（KV はフォールバック）
- E2E にオフラインキューを追加、ダークモード（`prefers-color-scheme`）に対応
- CI が `ratelimit-worker` もデプロイ




仕上げ:

- バックアップ復元時に「既存データを削除して置き換える」を選択可能
- 画像は WebP を優先し、サイズに応じて品質 0.9→0.8→0.7 に自動調整（非対応ブラウザは JPEG）
- 通知本文に「最も近い賞味期限まであとN日」を含める（食材名は送信しない）
- `app.js` から設定・キュー UI を `settings.js` / `queueUI.js` へ分離
- E2E は BYOK 検証・ダークモード・通知オプトインも検証（計5ケース）

- 設定画面は「基本 / 通知・キュー / データ・AI」の3タブに整理し、詳細オプションはアコーディオンに格納
- テーマは自動 / ライト / ダークを設定画面で選択可能。色はセマンティック変数に集約し、主要テキストのコントラスト比を E2E で検証
- 解析前に画像の回転・トリミングができ、複数レシートを順番にプレビューして結果を一括確認できる
- 消費履歴から買い物リストを提案し、端末内で管理できる
- 通知時刻を日本時間で指定可能（Worker は毎時実行し、設定時刻にのみ送信）
- 在庫を月カレンダー表示に切り替え可能
- オフラインキューは待機時間が来たら自動で再試行する（`online` イベント・手動再試行と同じ経路、上限 3 回）
- 同じ食材を追加したときは数量を数値として加算（`1本` + `2本` → `3本`）。単位が違う場合は ` + ` で追記
- 選択モードの一括削除は「捨てた」として履歴に記録する

- 画面レビューの指摘を修正: 広告同意バナーと撮影ボタンの重なり、カレンダーの横はみ出し、選択モードのボタン折返し、ダークモードのカレンダーボタン、ライトモードの件数コントラスト
- 日付の検証・フォーマット・残日数計算を `public/js/dates.js` に集約し、各モジュールの重複を解消（旧 `calcRemainingDays` の `Math.ceil` 実装は削除。バッジの境界判定は `expiryUrgency()`）

## テスト

```bash
cd receipt-expiry-pwa
npm ci
node --test tests/*.js   # 単体・結合（npm 依存なし）
npx playwright test      # E2E（mobile / desktop の 2 プロジェクト）
```

執筆時点の実数: 単体 149 件、E2E 29 ケース × 2 プロジェクト = 58 実行。ケースを増減したら `tests/*.js` / `e2e/*.spec.js` を数えて更新してください。`tests/doc-consistency.test.js` は設計書の定数記述がコードとずれると失敗します。


## マネタイズ

設定の「サポート」タブに GitHub Sponsors への導線を設置しています（既定: `https://github.com/sponsors/neoenox`）。

AdSense は自動広告を有効化済みです（パブリッシャー ID: `ca-pub-2249200824903407`）。`ADSENSE_CLIENT_ID` を設定すると AdSense スクリプトを読み込み、`ADSENSE_SLOT_ID` を設定すると手動広告枠も表示します。サイトは Google の審査中で、承認後に広告が配信されます。
