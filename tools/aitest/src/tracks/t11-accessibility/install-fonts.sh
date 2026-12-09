#!/usr/bin/env bash
# Installs the Noto fonts the t11 Indian-language checks need into the user's
# font directory (no sudo) and refreshes the fontconfig cache. Files come from
# a pinned commit of notofonts/notofonts.github.io and are checked by sha256.
# CI does not use this: aitest-scheduled.yml installs fonts-noto-core and
# fonts-indic with apt.
set -euo pipefail

COMMIT=1849072fd17c2f59a818adde39331cddbbf77bec
BASE="https://raw.githubusercontent.com/notofonts/notofonts.github.io/${COMMIT}/fonts"
DEST="${AITEST_FONT_DIR:-$HOME/.local/share/fonts/proctira-aitest}"

# family style sha256
FONTS=(
  "NotoSansDevanagari Regular 4e3c66638958c3e2ab5d37f47a8deb89fffeb7be9985c665a519bbc7ba762313"
  "NotoSansDevanagari Bold 6a09c8d797cfc803d32cdc731e809424d74cbaff59f503de34ade421a08e5bc2"
  "NotoSansTamil Regular 3c0a186feb3c63c7f6d63e1511dcdc144e745ae09b98e217c83f3e317974f6f9"
  "NotoSansTamil Bold 683682d585698b8b44da066d4903762d8aaa471bdffb919ac869753689ba3950"
  "NotoSansTelugu Regular b274780b69d1d23fe84b55e809a152cb2ac5306d33864b1f87622f6971871aae"
  "NotoSansTelugu Bold ec98c4f82abfe52ebe00be298d39c469deb86cf027929987759ba1eab361fbb4"
  "NotoSansBengali Regular b55c62ee531e3214da6c0701daecea89a52ba42db7d8206b92e6b51f397a3193"
  "NotoSansBengali Bold 923c6a4c2eb618a57ed83f4bca855b4f5287b87906a4d9df40a2ffa8ebd8c2e8"
  "NotoSansGujarati Regular 9b5a7aaeeb649a2e75a49d8b006a1f87db1b61c0df3b001609f4e0725d88dbf6"
  "NotoSansGujarati Bold 7c1da9cad53f83804a330bad413b015987f4b6520da54263b0e39b7b8736525b"
  "NotoSansKannada Regular 9ad74dc64838c6855b96f671fc08e425a58921b9d0c71712ea79c328a27e6e38"
  "NotoSansKannada Bold 3db1507b3f856185fc7c00dc0addfd4797a8ea6955b86d1d21fa659cc9d5e849"
  "NotoNaskhArabic Regular 6f0a92031367b2f5a2078fe9d24f3433122b61a0bad57c423aad8f3c39aa2e6e"
  "NotoNaskhArabic Bold 04017b0ccdd1156dcde3bc386734c1b03165261762f16a025c8afc9088ae76e9"
)

mkdir -p "$DEST"
for row in "${FONTS[@]}"; do
  read -r family style sum <<<"$row"
  file="$DEST/${family}-${style}.ttf"
  if [[ -f "$file" ]] && echo "$sum  $file" | sha256sum -c --status; then
    continue
  fi
  tmp="$(mktemp "$DEST/.dl.XXXXXX")"
  curl -fsSL --max-time 60 -o "$tmp" "$BASE/$family/hinted/ttf/${family}-${style}.ttf"
  if ! echo "$sum  $tmp" | sha256sum -c --status; then
    rm -f "$tmp"
    echo "checksum mismatch for ${family}-${style}" >&2
    exit 1
  fi
  mv "$tmp" "$file"
done
fc-cache -f "$DEST" >/dev/null
for l in hi mr ta te bn gu kn ar; do
  printf '%s: %s\n' "$l" "$(fc-list ":lang=$l" family | sort -u | paste -sd ';' -)"
done
