/**
 * セキュリティヘッダの定義（人間が読むための唯一の正）。
 *
 * 配信経路ごとに書き方が違うため、同じ値を 3 か所に持っている:
 *   - Cloudflare Pages: public/_headers（Pages が読む静的な設定ファイル）
 *   - OCI nginx        : oci/nginx.conf の add_header
 *   - OCI Node サーバ  : このモジュール（nginx を挟まない E2E でのみ SECURITY_HEADERS=1 で付与）
 * 3 か所がずれると片方の経路だけ無防備になるので、値の一致は
 * tests/security-headers.test.js が検査する。値を変えるときは 3 か所すべてを直すこと。
 */

/**
 * CSP のディレクティブ一覧。根拠は次のとおり。
 *   default-src 'self'  : 既定は同一オリジンのみ。未知の読み込みは全部止める。
 *   base-uri 'none'     : <base> 注入で相対 URL を乗っ取られないようにする。
 *   object-src 'none'   : <object>/<embed> を使わないので禁止。
 *   form-action 'self'  : フォーム送信先を自オリジンに限定（送信は JS で処理する）。
 *   frame-ancestors 'none' : 他サイトに埋め込ませない（X-Frame-Options: DENY と同義）。
 *   script-src          : 自オリジンの module (+ AdSense の広告配信元)。
 *                         settings.js が adsbygoogle.js を動的挿入するため pagead2 は必須。
 *                         'unsafe-inline' / 'unsafe-eval' は使わない（このアプリに
 *                         inline script も eval も無い）。
 *   style-src 'self' 'unsafe-inline' : CSS は外部ファイルのみだが、AdSense は
 *                         広告枠のレイアウト用にインラインスタイルを注入するため
 *                         'unsafe-inline' が必要（実測で確認済み）。script-src は
 *                         厳格なままなのでスクリプト注入の面は変わらない。
 *                         JS からの見た目変更は CSSOM なので元々 CSP の対象外。
 *   img-src             : レシート写真のプレビューが data:（canvas.toDataURL）と
 *                         blob:（URL.createObjectURL）を使う。広告素材の配信元も許可。
 *   font-src 'self'     : システムフォントのみで外部フォントは使わない。
 *   connect-src         : アプリの通信は自オリジンの /api/* のみだが、AdSense の
 *                         品質計測（SODAR）が adtrafficquality.google へ接続する。
 *                         許可しないと広告の計測が失敗する（実測で確認済み）。
 *   frame-src           : 広告 iframe のみ許可。
 *   media-src           : 現状メディアは無いが blob: の再生に備えておく。
 *   worker-src 'self'   : Service Worker（/sw.js）の登録に必要。
 *   manifest-src 'self' : PWA マニフェスト。
 *
 * 注意: Google は AdSense について allowlist 方式の CSP を公式サポートしておらず、
 * 非対応の可能性がある（対応しているのは nonce を使う strict CSP のみ）。
 * 静的ホスティングではレスポンスごとの nonce を発行できないため allowlist を採用する。
 * 広告が出なくてもアプリ本体の動作には影響しない（広告枠が空になるだけ）。
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "base-uri 'none'",
  "object-src 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  [
    "script-src 'self'",
    'https://pagead2.googlesyndication.com',
    'https://tpc.googlesyndication.com',
    'https://www.google.com',
    'https://www.gstatic.com',
    'https://adservice.google.com',
    'https://googleads.g.doubleclick.net',
    'https://partner.googleadservices.com',
    'https://www.googletagservices.com',
  ].join(' '),
  "style-src 'self' 'unsafe-inline'",
  [
    "img-src 'self' data: blob:",
    'https://pagead2.googlesyndication.com',
    'https://www.google.com',
    'https://www.gstatic.com',
    'https://googleads.g.doubleclick.net',
    'https://tpc.googlesyndication.com',
  ].join(' '),
  "font-src 'self'",
  [
    "connect-src 'self'",
    'https://*.adtrafficquality.google',
    'https://pagead2.googlesyndication.com',
    'https://googleads.g.doubleclick.net',
    'https://www.google.com',
  ].join(' '),
  [
    'frame-src',
    'https://googleads.g.doubleclick.net',
    'https://tpc.googlesyndication.com',
    'https://pagead2.googlesyndication.com',
    'https://www.google.com',
    'https://www.youtube.com',
  ].join(' '),
  "media-src 'self' blob:",
  "worker-src 'self'",
  "manifest-src 'self'",
].join('; ');

/** 配信経路によらず付けたいヘッダ。 */
export const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'geolocation=(), microphone=(), camera=()',
  'Content-Security-Policy': CONTENT_SECURITY_POLICY,
};
