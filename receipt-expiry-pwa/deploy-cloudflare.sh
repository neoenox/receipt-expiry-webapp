#!/usr/bin/env bash
# Cloudflare Pages へ Direct Upload でデプロイする。
# 事前準備: npx wrangler@4 login  または CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID を設定
set -euo pipefail

PROJECT_NAME="${1:-receipt-expiry-pwa}"
cd "$(dirname "$0")"

# Node 26 では wrangler@latest の依存が壊れるため v4 に固定する。
WRANGLER=(npx --yes wrangler@4)

if [[ -z "${CLOUDFLARE_API_TOKEN:-}" ]]; then
  AUTH_CHECK="$("${WRANGLER[@]}" whoami 2>&1 || true)"
  if grep -qiE 'not authenticated|not logged in' <<<"$AUTH_CHECK"; then
    echo "ERROR: Cloudflare に認証されていません。" >&2
    echo "  npx wrangler@4 login" >&2
    echo "  または CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID を設定してください。" >&2
    exit 1
  fi
fi

# 既存プロジェクトは再利用する。
if ! CREATE_OUTPUT="$("${WRANGLER[@]}" pages project create "$PROJECT_NAME" --production-branch main 2>&1)"; then
  if grep -qiE 'already exist' <<<"$CREATE_OUTPUT"; then
    echo "プロジェクト ${PROJECT_NAME} は既に存在します。再利用します。"
  else
    echo "$CREATE_OUTPUT" >&2
    exit 1
  fi
fi

"${WRANGLER[@]}" pages deploy public --project-name="$PROJECT_NAME" --branch=main

if [[ -n "${GEMINI_API_KEY:-}" ]]; then
  printf '%s' "$GEMINI_API_KEY" | "${WRANGLER[@]}" pages secret put GEMINI_API_KEY --project-name="$PROJECT_NAME"
else
  echo "共有キーを設定する場合は次を実行してください:"
  echo "  npx wrangler@4 pages secret put GEMINI_API_KEY --project-name=${PROJECT_NAME}"
fi

# リマインダ送信専用 Worker (Cron)。
# `wrangler secret put` は Worker が未作成だと失敗するため、先に secret を試し、
# 失敗したときだけ「deploy → secret」の順にフォールバックする（初回デプロイ用）。
# secret は deploy 済みの Worker に即時反映されるので、cron が鍵無しで走る窓を最小にする。
NOTIFY_DEPLOYED=0
put_notify_secret() {
  printf '%s' "$2" | "${WRANGLER[@]}" secret put "$1" --config wrangler.notify.toml >/dev/null
}

if [[ -n "${VAPID_PUBLIC_KEY:-}" && -n "${VAPID_PRIVATE_KEY:-}" ]]; then
  if put_notify_secret VAPID_PUBLIC_KEY "$VAPID_PUBLIC_KEY" \
    && put_notify_secret VAPID_PRIVATE_KEY "$VAPID_PRIVATE_KEY"; then
    echo "VAPID 鍵を Worker に反映しました。"
  else
    echo "Worker が未作成のため、先に deploy してから VAPID 鍵を設定します。"
    "${WRANGLER[@]}" deploy --config wrangler.notify.toml
    NOTIFY_DEPLOYED=1
    put_notify_secret VAPID_PUBLIC_KEY "$VAPID_PUBLIC_KEY" || echo "VAPID_PUBLIC_KEY の設定に失敗しました。" >&2
    put_notify_secret VAPID_PRIVATE_KEY "$VAPID_PRIVATE_KEY" || echo "VAPID_PRIVATE_KEY の設定に失敗しました。" >&2
  fi
else
  echo "プッシュ通知を使う場合は次を実行してください:"
  echo "  npx wrangler@4 secret put VAPID_PUBLIC_KEY --config wrangler.notify.toml"
  echo "  npx wrangler@4 secret put VAPID_PRIVATE_KEY --config wrangler.notify.toml"
fi

if [[ "$NOTIFY_DEPLOYED" -eq 0 ]]; then
  "${WRANGLER[@]}" deploy --config wrangler.notify.toml
fi

echo
echo "デプロイ完了: https://${PROJECT_NAME}.pages.dev"
