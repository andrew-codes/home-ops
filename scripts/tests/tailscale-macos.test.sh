#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/bin"
export WORK="$work" PATH="$work/bin:$PATH"
sed -e "s|^app=/Applications/Tailscale.app$|app=\"$work/Tailscale.app\"|" \
    -e "s|^brew_bin=/opt/homebrew/bin/brew$|brew_bin=\"$work/bin/brew\"|" \
    "$root/scripts/macos/tailscale-update.sh" > "$work/update.sh"
cat > "$work/bin/brew" <<'BREW'
#!/usr/bin/env bash
case "$*" in
  'update --quiet') : ;;
  'info --formula --json=v2 tailscale') printf '{"formulae":[{"name":"tailscale","dependencies":[]}]}\n' ;;
  'list --cask tailscale-app') [ "$CASK" = yes ] ;;
  'list --formula tailscale') [ "$CLI" = yes ] ;;
  'info --cask --json=v2 tailscale-app') printf '{"casks":[{"token":"tailscale-app","version":"%s","installed":"%s"}]}\n' "$CANDIDATE" "$RECEIPT" ;;
  'outdated --formula --quiet tailscale') [ "$CLI_OLD" = no ] || echo tailscale ;;
  'upgrade --cask --greedy --skip-cask-deps tailscale-app'|'install --cask --skip-cask-deps tailscale-app'|'upgrade --formula tailscale') echo "$*" >> "$WORK/actions" ;;
  *) echo "Unexpected brew command: $*" >&2; exit 1 ;;
esac
BREW
cat > "$work/bin/defaults" <<'DEFAULTS'
#!/usr/bin/env bash
[ "$*" = "read $WORK/Tailscale.app/Contents/Info CFBundleShortVersionString" ]
printf '%s\n' "$APP_VERSION"
DEFAULTS
cat > "$work/bin/mas" <<'MAS'
#!/usr/bin/env bash
case "$*" in
  outdated) printf '%s\n' '1475387142 Tailscale (1.106.4 -> 1.106.6)' ;;
  'upgrade 1475387142') echo 'mas upgrade 1475387142' >> "$WORK/actions" ;;
  *) exit 1 ;;
esac
MAS
chmod +x "$work/bin/"*
export CASK=yes CLI=no CLI_OLD=no CANDIDATE=1.106.7
versions=(1.104.7 1.106.7 1.108.0)
mkdir -p "$work/Tailscale.app/Contents"
for i in 0 1 2; do
  for j in 0 1 2; do
    export APP_VERSION="${versions[$i]}" RECEIPT="${versions[$j]}"
    : > "$work/actions"
    status=0
    bash "$work/update.sh" > /dev/null 2>&1 || status=$?
    if [ "$i" -eq 0 ] && [ "$j" -eq 0 ]; then
      [ "$status" -eq 0 ] && [ "$(cat "$work/actions")" = 'upgrade --cask --greedy --skip-cask-deps tailscale-app' ]
    elif [ "$i" -eq 0 ]; then
      [ "$status" -ne 0 ] && [ ! -s "$work/actions" ]
    else
      [ "$status" -eq 0 ] && [ ! -s "$work/actions" ]
    fi
  done
done
export APP_VERSION=1.106.4 RECEIPT=1.104.7 CLI=yes CLI_OLD=yes
mkdir -p "$work/Tailscale.app/Contents/_MASReceipt"
touch "$work/Tailscale.app/Contents/_MASReceipt/receipt"
: > "$work/actions"
bash "$work/update.sh" "$work/bin/mas" > /dev/null
[ "$(cat "$work/actions")" = "$(printf 'mas upgrade 1475387142\nupgrade --formula tailscale')" ]
rm -rf "$work/Tailscale.app"
export CASK=no CLI=no
: > "$work/actions"
bash "$work/update.sh" > /dev/null
[ "$(cat "$work/actions")" = 'install --cask --skip-cask-deps tailscale-app' ]
echo 'Tailscale channel checks passed (nine app and receipt version combinations, store and fresh install).'
