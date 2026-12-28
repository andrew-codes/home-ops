#!/bin/bash
# Stands in for the programs the crew-tools tasks run, so the real tasks and the real checks of
# vars/main.yml run without npm, Homebrew, a browser or Docker. `setup <root>` lays out a Mac that has
# devtools and none of the tools: every program is a link to this script, which acts by the name it was
# called by. An installer puts its tool's link in place; $S/calls records each installer and launchctl call,
# and each download.
set -u
S="${CREW_TOOLS_STAND_IN:-}"
name="$(basename "$0")"

if [ "${1:-}" = setup ]; then
  root="$2"
  self="$(cd "$(dirname "$0")" && pwd)/$name"
  mkdir -p "$root/state/corepack-cache" "$root/home/.local/bin" "$root/home/.volta/bin" \
    "$root/home/Library/LaunchAgents" "$root/bin"
  touch "$root/state/calls"
  for program in brew docker launchctl npm npx; do ln -s "$self" "$root/bin/$program"; done
  printf '#!/bin/bash\n[ "$1 $2" = "-l -c" ] || exit 64\nexport HOME=%q CREW_TOOLS_STAND_IN=%q PATH=%q\nexec /bin/bash -c "$3"\n' \
    "$root/home" "$root/state" "$root/home/.local/bin:$root/home/.volta/bin:$root/bin:/usr/bin:/bin" > "$root/shell"
  chmod 755 "$root/shell"
  exit 0
fi

record() { echo "$name $*" >> "$S/calls"; }

# Corepack downloads a release it does not hold, unless its network is off.
fetch() {
  [ -e "$S/corepack-cache/$1" ] && return
  if [ "${COREPACK_ENABLE_NETWORK:-1}" = 0 ]; then
    echo "Network access disabled by the environment; can't reach https://registry.npmjs.org/$1" >&2
    exit 1
  fi
  echo "corepack download $1" >> "$S/calls"
  touch "$S/corepack-cache/$1"
}
# A project's own release when the folder names one, or else the default the installer set.
release() {
  local version
  if [ -e package.json ]; then version="$(sed -E "s/.*\"$1@([^\"]*)\".*/\1/" package.json)"; else version="$(cat "$S/default-$1")" || exit 1; fi
  fetch "$1@$version"
  echo "$version"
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
  "corepack yarn@4.16.0 --version" | "corepack pnpm@11.1.2 --version") fetch "$1" ;;
  "corepack install --global yarn@4") echo 4.19.0 > "$S/default-yarn"; fetch yarn@4.19.0 ;;
  "corepack install --global pnpm@11") echo 11.31.0 > "$S/default-pnpm"; fetch pnpm@11.31.0 ;;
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
  "npm install --prefix $HOME/.local/share/mac-mini/playwright --ignore-scripts --no-audit --no-fund playwright@"*)
    record install "$7"
    echo "${7#playwright@}" > "$S/playwright"
    mkdir -p "$3/node_modules/.bin" && ln -sf "$0" "$3/node_modules/.bin/playwright" ;;
  "playwright --version") echo "Version $(cat "$S/playwright")" ;;
  "playwright install chromium webkit")
    record "$*"
    mkdir -p "$S/browsers/ffmpeg-1011" && touch "$S/browsers/chromium" "$S/browsers/webkit"
    ln -sf "$0" "$S/browsers/ffmpeg-1011/ffmpeg-mac" ;;
  "playwright screenshot --browser "*" about:blank "*) [ -e "$S/browsers/$3" ] && echo picture > "$5" ;;
  # The lines Playwright 1.62.1 prints.
  "playwright install --dry-run ffmpeg")
    printf 'FFmpeg (playwright ffmpeg v1011)\n  Install location:    %s\n  Download url:        https://cdn.playwright.dev/ffmpeg-mac-arm64.zip\n\n' "$S/browsers/ffmpeg-1011" ;;
  "ffmpeg-mac -version") echo "ffmpeg version n7.0.1" ;;
  # Another engine is selected and answers. Only Docker Desktop's own socket tells whether it runs.
  "docker info") printf 'Server:\n Server Version: 28.0.0\n Name: another-engine\n' ;;
  "docker --host unix://$HOME/.docker/run/docker.sock info")
    if [ -e "$S/docker-running" ]; then
      printf 'Client:\n Version:    29.10.2\nServer:\n Server Version: 29.10.2\n'
    else
      echo "Cannot connect to the Docker daemon at $2. Is the docker daemon running?" >&2
      exit 1
    fi ;;
  # launchd: a session unless $S/signed-out, and an item that starts Docker when it loads or is started. Like
  # the real one it keeps the item it loaded ($S/loaded-item) when the file changes later, and prints it in the
  # form of macOS 27.3.
  "launchctl print gui/"*/*)
    [ -e "$S/loaded-item" ] || exit 113
    printf '%s = {\n\tactive count = 0\n\ttype = LaunchAgent\n\tstate = not running\n\n\targuments = {\n' "$2"
    sed -n '/<array>/,/<\/array>/s/^ *<string>\(.*\)<\/string>$/\t\t\1/p' "$S/loaded-item"
    printf '\t}\n\n\tlast exit code = 0\n\n\tproperties = %sinferred program\n}\n' \
      "$(grep -q RunAtLoad "$S/loaded-item" && echo 'runatload | ')" ;;
  "launchctl print gui/"*) [ ! -e "$S/signed-out" ] ;;
  "launchctl bootstrap gui/"*)
    record bootstrap "$(basename "$3")"
    [ -e "$S/loaded-item" ] && exit 5
    cp "$3" "$S/loaded-item" && touch "$S/docker-running" ;;
  "launchctl bootout gui/"*)
    [ -e "$S/loaded-item" ] || exit 3
    record bootout; rm "$S/loaded-item" ;;
  "launchctl kickstart gui/"*) record kickstart; [ -e "$S/loaded-item" ] && touch "$S/docker-running" ;;
  *) echo "No stand-in for: $name $*" >&2; exit 64 ;;
esac
