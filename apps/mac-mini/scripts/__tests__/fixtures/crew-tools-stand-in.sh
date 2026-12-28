#!/bin/bash
# Stands in for the programs the crew-tools tasks run, so the real tasks and the real checks of
# vars/main.yml run without npm, Homebrew, a browser or Docker. `setup <root>` lays out a Mac that has
# devtools and none of the tools: every program is a link to this script, which acts by the name it was
# called by. An installer puts its tool's link in place; $S/calls records each installer and launchctl call.
set -u
S="${CREW_TOOLS_STAND_IN:-}"
name="$(basename "$0")"

if [ "${1:-}" = setup ]; then
  root="$2"
  self="$(cd "$(dirname "$0")" && pwd)/$name"
  mkdir -p "$root/state" "$root/home/.local/bin" "$root/home/.volta/bin" "$root/bin"
  touch "$root/state/calls"
  for program in brew docker launchctl npm npx; do ln -s "$self" "$root/bin/$program"; done
  printf '#!/bin/bash\n[ "$1 $2" = "-l -c" ] || exit 64\nexport HOME=%q CREW_TOOLS_STAND_IN=%q PATH=%q\nexec /bin/bash -c "$3"\n' \
    "$root/home" "$root/state" "$root/home/.local/bin:$root/home/.volta/bin:$root/bin:/usr/bin:/bin" > "$root/shell"
  chmod 755 "$root/shell"
  exit 0
fi
# Puts every tool in place, for a test that starts from a provisioned Mac.
if [ "${1:-}" = provision ]; then
  "$2/shell" -l -c '
    npm install --global --ignore-scripts corepack@0.37.0 &&
    corepack enable --install-directory "$HOME/.local/bin" yarn && corepack install --global yarn@4 &&
    corepack enable --install-directory "$HOME/.local/bin" pnpm && corepack install --global pnpm@11 &&
    brew install --formula goimports &&
    npx --yes --ignore-scripts -- cypress@16.1.0 install &&
    npx --yes -- playwright@1.62.1 install chromium webkit &&
    touch "$CREW_TOOLS_STAND_IN/docker-running"'
  exit
fi

record() { echo "$name $*" >> "$S/calls"; }
# A project's own release when the folder names one, or else the default the installer set.
release() {
  if [ -e package.json ]; then sed -E "s/.*\"$1@([^\"]*)\".*/\1/" package.json; else cat "$S/default-$1" 2>/dev/null || exit 1; fi
}

case "$name $*" in
  "npm install --global --ignore-scripts corepack@"*)
    record "$*"
    echo "${4#corepack@}" > "$S/corepack"
    ln -sf "$0" "$HOME/.volta/bin/corepack" ;;
  "corepack --version") cat "$S/corepack" ;;
  "corepack enable --install-directory $HOME/.local/bin "*)
    record enable "${4}"
    ln -sf "$0" "$3/$4" ;;
  "corepack install --global yarn@4") record install yarn@4; echo 4.19.0 > "$S/default-yarn" ;;
  "corepack install --global pnpm@11") record install pnpm@11; echo 11.31.0 > "$S/default-pnpm" ;;
  "yarn --version") release yarn ;;
  "pnpm --version") release pnpm ;;
  "brew install --formula goimports")
    record "$*"
    [ -e "$S/brew-does-nothing" ] || ln -sf "$0" "$HOME/../bin/goimports" ;;
  "goimports ") sed 's/^package a$/package a\n\nimport "fmt"/' ;;
  "npx --yes --ignore-scripts -- cypress@"*" install")
    record "$*"
    version="${4#cypress@}"
    app="$HOME/Library/Caches/Cypress/$version/Cypress.app/Contents/MacOS"
    mkdir -p "$app" && ln -sf "$0" "$app/Cypress" ;;
  "Cypress --smoke-test --ping="*) echo "${2#--ping=}" ;;
  "npx --yes -- playwright@"*" install chromium webkit")
    record "$*"
    echo "${3#playwright@}" > "$S/playwright"
    mkdir -p "$S/browsers/ffmpeg-1011" && touch "$S/browsers/chromium" "$S/browsers/webkit"
    ln -sf "$0" "$S/browsers/ffmpeg-1011/ffmpeg-mac" ;;
  "npx --no -- playwright@"*" screenshot --browser "*" about:blank "*)
    [ "${3#playwright@}" = "$(cat "$S/playwright" 2>/dev/null)" ] && [ -e "$S/browsers/$6" ] && echo picture > "$8" ;;
  # The lines Playwright 1.62.1 prints.
  "npx --no -- playwright@"*" install --dry-run ffmpeg")
    printf 'FFmpeg (playwright ffmpeg v1011)\n  Install location:    %s\n  Download url:        https://cdn.playwright.dev/ffmpeg-mac-arm64.zip\n\n' "$S/browsers/ffmpeg-1011" ;;
  "ffmpeg-mac -version") echo "ffmpeg version n7.0.1" ;;
  "docker info")
    if [ -e "$S/docker-running" ]; then
      printf 'Client:\n Version:    29.10.2\nServer:\n Server Version: 29.10.2\n'
    else
      echo "Cannot connect to the Docker daemon at unix:///Users/andrew/.docker/run/docker.sock. Is the docker daemon running?" >&2
      exit 1
    fi ;;
  # launchd: a session unless $S/signed-out, and an item that starts Docker when it loads or is started.
  "launchctl print gui/"*/*) [ -e "$S/item-loaded" ] ;;
  "launchctl print gui/"*) [ ! -e "$S/signed-out" ] ;;
  "launchctl bootstrap gui/"*)
    record bootstrap "$(basename "$3")"
    [ -e "$3" ] && touch "$S/item-loaded" "$S/docker-running" ;;
  "launchctl bootout gui/"*) record bootout; rm "$S/item-loaded" ;;
  "launchctl kickstart gui/"*) record kickstart; [ -e "$S/item-loaded" ] && touch "$S/docker-running" ;;
  *) echo "No stand-in for: $name $*" >&2; exit 64 ;;
esac
