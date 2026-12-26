#!/usr/bin/env bash
set -euo pipefail

# The approved MacBook plan preserves channels and limits updates to Tailscale.

root="$(cd "$(dirname "$0")/../.." && pwd)"
# shellcheck source=/dev/null
. "$root/packages/test-leftovers/leftovers.sh"

# The version comparison needs only bash, so this check runs wherever bash does.
newer_src="$(mktemp "$TMPDIR/tmp.XXXXXXXX")"
awk '/^newer\(\) \{/{f=1} f{print} f&&/^\}/{exit}' "$root/scripts/macos/tailscale-update.sh" > "$newer_src"
# shellcheck source=/dev/null
. "$newer_src"
rm -f "$newer_src"
expect_newer() {
  got="$(newer "$1" "$2")"
  if [ "$got" != "$3" ]; then
    echo "FAIL  newer $1 $2: got '$got', expected '$3'" >&2
    exit 1
  fi
}
expect_newer 1.106.7 1.104.7 yes
expect_newer 1.104.7 1.106.7 no
expect_newer 1.106.7 1.106.7 no
expect_newer 1.106 1.106.0 no
expect_newer 1.106.0 1.106 no
expect_newer 1.106.1 1.106 yes
expect_newer 1.106 1.106.1 no
expect_newer 1.106.0 1.99.0 yes
expect_newer 1.99.0 1.106.0 no
expect_newer 1.010.0 1.9.0 yes
expect_newer 1.9.0 1.010.0 no
expect_newer 1.08 1.8 no
expect_newer 1.8 1.08 no
expect_newer 1.1000000000000000000001 1.9 yes
expect_newer 2 1.9.9 yes
work_reject="$(mktemp "$TMPDIR/tmp.XXXXXXXX")"
if newer 1.x 1.0 > /dev/null 2> "$work_reject"; then
  echo "FAIL  newer accepted an unrecognized version" >&2
  exit 1
fi
[ "$(cat "$work_reject")" = 'Unrecognized Tailscale version: 1.x' ]
rm -f "$work_reject"

# The updater reads its JSON answers with jq, which the rest of the test needs too.
if ! command -v jq >/dev/null 2>&1; then
  # GitHub's runners set CI. A skip there would hide in a passing check, and nothing else tests the updater.
  if [ -n "${CI:-}" ]; then
    echo "FAIL  tailscale-macos tests: jq is not installed" >&2
    exit 1
  fi
  echo "SKIP  tailscale-macos tests: jq is not installed"
  exit 0
fi

work="$(mktemp -d "$TMPDIR/tmp.XXXXXXXX")"
mkdir -p "$work/bin"
export WORK="$work" PATH="$work/bin:$PATH"
sed -e "s|^app=/Applications/Tailscale.app$|app=\"$work/Tailscale.app\"|" \
    -e "s|^brew_bin=/opt/homebrew/bin/brew$|brew_bin=\"$work/bin/brew\"|" \
    "$root/scripts/macos/tailscale-update.sh" > "$work/update.sh"
# Refuse to run the fixture if either real-machine path was not isolated.
grep -Fx "app=\"$work/Tailscale.app\"" "$work/update.sh" >/dev/null
grep -Fx "brew_bin=\"$work/bin/brew\"" "$work/update.sh" >/dev/null
cat > "$work/bin/brew" <<'BREW'
#!/usr/bin/env bash
echo "$*" >> "$WORK/brew-actions"
case "$*" in
  'update --quiet') [ "${BREW_ERROR:-no}" = no ] ;;
  'info --formula --json=v2 tailscale')
    [ "${CLI_ERROR:-no}" = no ] || exit 7
    case "$CLI" in absent) installed='[]'; outdated=false ;; current) installed='[{"version":"1.106.7"}]'; outdated=false ;; outdated) installed='[{"version":"1.104.7"}]'; outdated=true ;; esac
    if [ -n "${FORMULA_JSON:-}" ]; then printf '%s\n' "$FORMULA_JSON"; else printf '{"formulae":[{"name":"tailscale","installed":%s,"outdated":%s,"dependencies":[]}]}\n' "$installed" "$outdated"; fi ;;
  'list --cask tailscale-app') [ "$CASK" = yes ] ;;
  'info --cask --json=v2 tailscale-app') [ "${CASK_ERROR:-no}" = no ] || exit 7; if [ -n "${CASK_JSON:-}" ]; then printf '%s\n' "$CASK_JSON"; else printf '{"casks":[{"token":"tailscale-app","version":"%s","installed":"%s"}]}\n' "$CANDIDATE" "$RECEIPT"; fi ;;
  'upgrade --cask --greedy --skip-cask-deps tailscale-app'|'install --cask --skip-cask-deps tailscale-app'|'upgrade --formula --force-bottle tailscale') echo "$*" >> "$WORK/actions" ;;
  *) echo "Unexpected brew command: $*" >&2; exit 1 ;;
esac
BREW
cat > "$work/bin/defaults" <<'DEFAULTS'
#!/usr/bin/env bash
[ "$*" = "read $WORK/Tailscale.app/Contents/Info CFBundleShortVersionString" ]
cat "$WORK/app-version"
DEFAULTS
cat > "$work/bin/mas" <<'MAS'
#!/usr/bin/env bash
case "$*" in
  'upgrade 1475387142') echo 'mas upgrade 1475387142' >> "$WORK/actions"; if [ "${MAS_NO_UPDATE:-no}" = no ]; then printf '%s\n' "$STORE_VERSION" > "$WORK/app-version"; fi ;;
  *) exit 1 ;;
esac
MAS
cat > "$work/bin/curl" <<'CURL'
#!/usr/bin/env bash
[ "$*" = '--fail --silent --show-error --location https://itunes.apple.com/lookup?id=1475387142&entity=macSoftware' ] || exit 7
[ "${STORE_ERROR:-no}" = no ] || exit 7
if [ "${STORE_EMPTY:-no}" = yes ]; then printf '{"resultCount":0,"results":[]}\n'; exit; fi
if [ -n "${STORE_JSON:-}" ]; then printf '%s\n' "$STORE_JSON"; exit; fi
printf '{"resultCount":1,"results":[{"trackId":1475387142,"bundleId":"io.tailscale.ipn.macos","version":"%s"}]}\n' "$STORE_VERSION"
CURL
chmod +x "$work/bin/"*
export CASK=yes CLI=absent CANDIDATE=1.106.7 STORE_VERSION=1.106.6
versions=(1.104.7 1.106.7 1.108.0)
mkdir -p "$work/Tailscale.app/Contents"
for i in 0 1 2; do
  for j in 0 1 2; do
    printf '%s\n' "${versions[$i]}" > "$work/app-version"
    export RECEIPT="${versions[$j]}"
    : > "$work/actions"
    status=0
    bash "$work/update.sh" > /dev/null 2>&1 || status=$?
    if [ "$i" -eq 0 ] && [ "$j" -eq 0 ]; then
      [ "$status" -eq 0 ]
      [ "$(cat "$work/actions")" = 'upgrade --cask --greedy --skip-cask-deps tailscale-app' ]
    elif [ "$i" -eq 0 ]; then
      [ "$status" -ne 0 ]
      [ ! -s "$work/actions" ]
    else
      [ "$status" -eq 0 ]
      [ ! -s "$work/actions" ]
    fi
  done
done
printf '%s\n' 1.104.7 > "$work/app-version"
export RECEIPT=1.106.7 CLI=outdated
: > "$work/actions"
if bash "$work/update.sh" > /dev/null 2>&1; then exit 1; fi
[ "$(cat "$work/actions")" = 'upgrade --formula --force-bottle tailscale' ]
export CLI=absent
# Exercise an upgrade followed by a current-version deployment.
printf '%s\n' 1.104.7 > "$work/app-version"
export RECEIPT=1.104.7
: > "$work/actions"
bash "$work/update.sh" > /dev/null
printf '%s\n' 1.106.7 > "$work/app-version"
export RECEIPT=1.106.7
bash "$work/update.sh" > /dev/null
[ "$(cat "$work/actions")" = 'upgrade --cask --greedy --skip-cask-deps tailscale-app' ]
printf '%s\n' 1.106.4 > "$work/app-version"
export RECEIPT=1.104.7 CLI=outdated
mkdir -p "$work/Tailscale.app/Contents/_MASReceipt"
touch "$work/Tailscale.app/Contents/_MASReceipt/receipt"
: > "$work/actions"
bash "$work/update.sh" "$work/bin/mas" > /dev/null
[ "$(cat "$work/actions")" = "$(printf 'mas upgrade 1475387142\nupgrade --formula --force-bottle tailscale')" ]
[ "$(cat "$work/app-version")" = 1.106.6 ]
export CLI=current
: > "$work/actions"
bash "$work/update.sh" "$work/bin/mas" > /dev/null
[ ! -s "$work/actions" ]
printf '%s\n' 1.106.4 > "$work/app-version"
export MAS_NO_UPDATE=yes
if bash "$work/update.sh" "$work/bin/mas" > /dev/null 2>&1; then exit 1; fi
unset MAS_NO_UPDATE
export STORE_ERROR=yes CLI=outdated
: > "$work/actions"
if bash "$work/update.sh" "$work/bin/mas" > "$work/store-error" 2>&1; then exit 1; fi
grep -F 'The App Store lookup failed' "$work/store-error" >/dev/null
[ "$(cat "$work/actions")" = 'upgrade --formula --force-bottle tailscale' ]
unset STORE_ERROR
export STORE_EMPTY=yes
: > "$work/actions"
if bash "$work/update.sh" "$work/bin/mas" > "$work/store-error" 2>&1; then exit 1; fi
grep -F 'Tailscale App Store version unavailable' "$work/store-error" >/dev/null
[ "$(cat "$work/actions")" = 'upgrade --formula --force-bottle tailscale' ]
unset STORE_EMPTY
# A lookup for another app, even a newer one, must not be taken as Tailscale.
export STORE_JSON='{"resultCount":1,"results":[{"trackId":1475387142,"bundleId":"com.example.other","version":"1.200.0"}]}'
: > "$work/actions"
if bash "$work/update.sh" "$work/bin/mas" > "$work/store-error" 2>&1; then exit 1; fi
grep -F 'Tailscale App Store version unavailable' "$work/store-error" >/dev/null
[ "$(cat "$work/actions")" = 'upgrade --formula --force-bottle tailscale' ]
unset STORE_JSON
printf '%s\n' 1.106.4 > "$work/app-version"
export BREW_ERROR=yes CLI=outdated
: > "$work/actions"
: > "$work/brew-actions"
if bash "$work/update.sh" "$work/bin/mas" > /dev/null 2>&1; then exit 1; fi
[ "$(cat "$work/actions")" = 'mas upgrade 1475387142' ]
[ "$(cat "$work/brew-actions")" = 'update --quiet' ]
[ "$(cat "$work/app-version")" = 1.106.6 ]
unset BREW_ERROR
export CLI=current
if bash "$work/update.sh" > /dev/null 2>&1; then exit 1; fi
rm -rf "$work/Tailscale.app/Contents/_MASReceipt"
export CASK=yes CASK_ERROR=yes CLI=outdated
: > "$work/actions"
if bash "$work/update.sh" > /dev/null 2>&1; then exit 1; fi
[ "$(cat "$work/actions")" = 'upgrade --formula --force-bottle tailscale' ]
unset CASK_ERROR
export CASK=no CLI=absent
: > "$work/actions"
if bash "$work/update.sh" > /dev/null 2>&1; then exit 1; fi
[ ! -s "$work/actions" ]
rm -rf "$work/Tailscale.app"
export CASK=no CLI=absent
: > "$work/actions"
bash "$work/update.sh" > /dev/null
[ "$(cat "$work/actions")" = 'install --cask --skip-cask-deps tailscale-app' ]
export CLI_ERROR=yes
if bash "$work/update.sh" > /dev/null 2>&1; then exit 1; fi
# A Tailscale failure must not prevent either deployment's later setup steps.
mkdir -p "$work/apps/mac/src" "$work/scripts/macos"
printf '#!/usr/bin/env bash\nexit 9\n' > "$work/scripts/macos/tailscale-update.sh"
chmod +x "$work/scripts/macos/tailscale-update.sh"
for machine in andrew-mbp dorri-mbp; do
  source_file="$root/apps/$machine/src/setup.sh"
  awk '/^echo "==> Tailscale"/{f=1} /^echo "==> Step [34]:/{if (f) exit} f' "$source_file" > "$work/step.sh"
  printf "echo later-setup-ran > \"\$WORK/later\"\n" >> "$work/step.sh"
  awk '/^if \[ "\$\{tailscale_result:-0\}" -ne 0 \]; then/{f=1} f' "$source_file" >> "$work/step.sh"
  rm -f "$work/later"
  result=0
  SCRIPT_DIR="$work/apps/mac/src" MAS_BIN="$work/bin/mas" bash "$work/step.sh" > /dev/null 2>&1 || result=$?
  [ "$result" -eq 9 ]
  [ "$(cat "$work/later")" = later-setup-ran ]
done
# A cask answer that is not JSON, or lacks the version, stops the update before any change and says why.
mkdir -p "$work/Tailscale.app/Contents/MacOS"
cat > "$work/Tailscale.app/Contents/MacOS/Tailscale" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$STATUS_JSON"
STUB
chmod +x "$work/Tailscale.app/Contents/MacOS/Tailscale"
printf '%s\n' 1.104.7 > "$work/app-version"
export CLI=current CASK=yes RECEIPT=1.104.7
unset CLI_ERROR
rm -rf "$work/Tailscale.app/Contents/_MASReceipt"
# A healthy status keeps the daemon read from failing every run, so a cask failure is the only reason to stop.
export STATUS_JSON='{"Version":"1.104.7","BackendState":"Running"}'
for bad_cask in 'not json' '{"casks":[{"token":"tailscale-app","installed":"1.104.7"}]}'; do
  : > "$work/actions"
  if CASK_JSON="$bad_cask" bash "$work/update.sh" > "$work/cask-error" 2>&1; then exit 1; fi
  grep -Fq "Homebrew's Tailscale cask answer has no version" "$work/cask-error"
  [ ! -s "$work/actions" ]
done
: > "$work/actions"
if CASK_JSON='{"casks":[{"token":"tailscale-app","version":"1.106.7"}]}' bash "$work/update.sh" > "$work/cask-error" 2>&1; then exit 1; fi
grep -Fq "Homebrew's Tailscale cask answer has no installed receipt" "$work/cask-error"
[ ! -s "$work/actions" ]
unset STATUS_JSON
# With no jq on the PATH the updater must say so and stop before Homebrew runs. The stand-ins
# need a bash beside them, or the brew stub never runs and an unguarded call would go unseen.
nojq="$work/nojq"
mkdir -p "$nojq"
for tool in brew defaults curl mas; do ln -s "$work/bin/$tool" "$nojq/$tool"; done
ln -s "$(command -v bash)" "$nojq/bash"
: > "$work/brew-actions"
no_jq_out="$work/no-jq-out"
if env PATH="$nojq" "$nojq/bash" "$work/update.sh" > "$no_jq_out" 2>&1; then exit 1; fi
grep -Fq 'jq is not installed; the Tailscale update was not checked.' "$no_jq_out"
[ ! -s "$work/brew-actions" ]
# The formula answer must have the shape the updater reads, or the update stops with a message.
export CASK=no CLI=absent
export FORMULA_JSON='{"formulae":[{"name":"tailscale","installed":[],"outdated":"no","dependencies":[]}]}'
if bash "$work/update.sh" > "$work/formula-error" 2>&1; then exit 1; fi
grep -Fq 'Invalid Tailscale CLI formula state' "$work/formula-error"
unset FORMULA_JSON
# The daemon's status is read into one line; a status without a version and state stops with a message.
export CLI=current CASK=yes RECEIPT=1.106.7
printf '%s\n' 1.106.7 > "$work/app-version"
STATUS_JSON='{"Version":"1.106.7","BackendState":"Running"}' bash "$work/update.sh" > "$work/status-ok" 2>&1
grep -Fq 'Running daemon: 1.106.7, state: Running' "$work/status-ok"
if STATUS_JSON='{"Version":"1.106.7"}' bash "$work/update.sh" > "$work/status-error" 2>&1; then exit 1; fi
grep -Fq 'The running Tailscale daemon did not report a version and state.' "$work/status-error"
# A daemon that never answers must not hang the deploy (hosted macOS run showed the status call blocking).
mkdir -p "$work/Tailscale.app/Contents/MacOS"
printf "#!/usr/bin/env bash\nexec sleep 30\n" > "$work/Tailscale.app/Contents/MacOS/Tailscale"
chmod +x "$work/Tailscale.app/Contents/MacOS/Tailscale"
rm -rf "$work/Tailscale.app/Contents/_MASReceipt"
unset BREW_ERROR CLI_ERROR CASK_ERROR STORE_ERROR STORE_EMPTY MAS_NO_UPDATE
export CLI=current CASK=yes RECEIPT=1.106.7
printf '%s\n' 1.106.7 > "$work/app-version"
SECONDS=0
TAILSCALE_STATUS_TIMEOUT=1 bash "$work/update.sh" > "$work/hang-out" 2>&1 || { cat "$work/hang-out"; exit 1; }
[ "$SECONDS" -lt 15 ]
grep -Fq 'Unable to read the running Tailscale daemon.' "$work/hang-out"
# The second Mac's setup step hands jq to the updater through nix_tool. This runs that step's own
# line, with a nix_tool that answers as the real one does: jq as two store paths, jq.bin as one.
handoff="$work/handoff"
mkdir -p "$handoff/apps/dorri-mbp/src" "$handoff/scripts/macos" "$handoff/nix/jq-bin/bin"
printf '#!/usr/bin/env bash\ncommand -v jq > "%s/found-jq"\n' "$handoff" > "$handoff/scripts/macos/tailscale-update.sh"
chmod +x "$handoff/scripts/macos/tailscale-update.sh"
printf '#!/usr/bin/env bash\nexit 0\n' > "$handoff/nix/jq-bin/bin/jq"
chmod +x "$handoff/nix/jq-bin/bin/jq"
awk '/^jq_bin_dir=/{f=1} f{print} f&&/^PATH=/{exit}' "$root/apps/dorri-mbp/src/setup.sh" > "$handoff/step.sh"
(
  # shellcheck disable=SC2329 # the sourced step calls it; shellcheck cannot follow that call
  nix_tool() {
    case "$1" in
      jq) printf '%s\n' "$handoff/nix/jq-store" "$handoff/nix/jq-man-store" ;;
      jq.bin) printf '%s\n' "$handoff/nix/jq-bin" ;;
    esac
  }
  export SCRIPT_DIR="$handoff/apps/dorri-mbp/src"
  # shellcheck source=/dev/null
  . "$handoff/step.sh"
)
[ "$(cat "$handoff/found-jq")" = "$handoff/nix/jq-bin/bin/jq" ]
echo 'Tailscale channel checks passed (nine version combinations, Store update and rerun, bad JSON, missing jq, and error paths).'
