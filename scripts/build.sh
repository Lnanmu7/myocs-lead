#!/bin/sh
# 构建 MyOCS! Lead（需要 apktool / zipalign / apksigner，以及已解包并打好补丁的 decoded/）
# 用法：
#   KS_PATH=/path/lead.keystore KS_ALIAS=lead KS_PASS=... KEY_PASS=... \
#     sh scripts/build.sh decoded "MyOCS_Lead-signed.apk"
set -e
cd "$(dirname "$0")/.."
DECODED="${1:-decoded}"
OUT="${2:-MyOCS_Lead-signed.apk}"
: "${KS_PATH:?set KS_PATH}"
: "${KS_ALIAS:?set KS_ALIAS}"
: "${KS_PASS:?set KS_PASS}"
: "${KEY_PASS:?set KEY_PASS}"
apktool b --use-aapt2 "$DECODED" -o build-unsigned.apk
zipalign -f -p 4 build-unsigned.apk build-aligned.apk
apksigner sign --ks "$KS_PATH" --ks-key-alias "$KS_ALIAS" \
  --ks-pass env:KS_PASS --key-pass env:KEY_PASS \
  --out "$OUT" build-aligned.apk
apksigner verify --verbose "$OUT" | head -8
