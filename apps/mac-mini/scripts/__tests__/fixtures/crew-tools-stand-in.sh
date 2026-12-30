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
  mkdir -p "$root/state" "$root/home/.local/bin" "$root/home/.volta/bin" \
    "$root/home/Library/LaunchAgents" "$root/bin"
  touch "$root/state/calls"
  for program in brew docker launchctl npm; do ln -s "$self" "$root/bin/$program"; done
  # A login shell: nothing of the caller's environment, and then what the admin's own profile sets.
  cat > "$root/shell" <<SHELL
#!/bin/bash
[ "\$1 \$2" = "-l -c" ] || exit 64
exec env -i HOME="$root/home" CREW_TOOLS_STAND_IN="$root/state" TMPDIR="\${TMPDIR:-/tmp}" \\
  PATH="$root/home/.local/bin:$root/home/.volta/bin:$root/bin:/usr/bin:/bin" \\
  /bin/bash -c '[ ! -e ~/.profile ] || . ~/.profile; eval "\$0"' "\$3"
SHELL
  chmod 755 "$root/shell"
  exit 0
fi

record() { echo "$name $*" >> "$S/calls"; }

# Corepack 0.37.0 downloads a release it does not hold. With its network off it refuses, after it made a folder
# in its cache that it leaves there.
corepack_home="${COREPACK_HOME-${XDG_CACHE_HOME-${LOCALAPPDATA-${HOME:-}/.cache}}/node/corepack}"
fetch() {
  local release="$corepack_home/v1/${1%@*}/${1#*@}" folder="$corepack_home/v1/corepack-$$"
  [ -e "$release" ] && return
  mkdir -p "$folder"
  if [ "${COREPACK_ENABLE_NETWORK:-1}" = 0 ]; then
    echo "Network access disabled by the environment; can't reach https://registry.npmjs.org/$1" >&2
    exit 1
  fi
  echo "corepack download $1" >> "$S/calls"
  mkdir -p "$(dirname "$release")" && mv "$folder" "$release"
}
set_default() { fetch "$1@$2"; echo "  \"$1\": \"$2\"" >> "$corepack_home/lastKnownGood.json"; }
# A project's own release when the folder names one, or else the default the installer set.
release() {
  local version
  if [ -e package.json ]; then version="$(sed -E "s/.*\"$1@([^\"]*)\".*/\1/" package.json)"; else version="$(sed -n "s/^  \"$1\": \"\(.*\)\"$/\1/p" "$corepack_home/lastKnownGood.json" | tail -1)"; fi
  [ -n "$version" ] || exit 1
  fetch "$1@$version"
  echo "$version"
}

# Cypress 16.1.0 and Playwright 1.62.1 look for their browsers by these rules, a relative folder from where they run.
own="${HOME:-}/.local/share/mac-mini"
cypress_cache="${CYPRESS_CACHE_FOLDER-${npm_config_cypress_cache_folder-}}"
cypress_cache="${cypress_cache/#\~\//$HOME/}"
case "$cypress_cache" in "") cypress_cache="${HOME:-}/Library/Caches/Cypress" ;; /*) ;; *) cypress_cache="$PWD/$cypress_cache" ;; esac
browsers="${PLAYWRIGHT_BROWSERS_PATH-${npm_config_playwright_browsers_path-}}"
case "$browsers" in "") browsers="$S/browsers" ;; 0) browsers="$own/playwright/node_modules/playwright-core/.local-browsers" ;; /*) ;; *) browsers="$PWD/$browsers" ;; esac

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
  "corepack install --global yarn@4") set_default yarn 4.19.0 ;;
  "corepack install --global pnpm@11") set_default pnpm 11.31.0 ;;
  "yarn --version") release yarn ;;
  "pnpm --version") release pnpm ;;
  "brew list --versions git-lfs") echo 'git-lfs 3.0' ;;
  "brew install --formula goimports")
    record "$*"
    [ -e "$S/brew-does-nothing" ] || ln -sf "$0" "$HOME/../bin/goimports" ;;
  "goimports ") sed 's/^package a$/package a\n\nimport "fmt"/' ;;
  "npm install --prefix $own/cypress --ignore-scripts --no-audit --no-fund cypress@"*)
    record install "$7"
    echo "${7#cypress@}" > "$S/cypress"
    mkdir -p "$3/node_modules/.bin" && ln -sf "$0" "$3/node_modules/.bin/cypress" ;;
  "cypress cache path") echo "$cypress_cache" ;;
  "cypress install")
    record "$*"
    app="$cypress_cache/$(cat "$S/cypress")/Cypress.app/Contents/MacOS"
    mkdir -p "$app" && ln -sf "$0" "$app/Cypress" ;;
  "Cypress --smoke-test --ping="*) echo "${2#--ping=}" ;;
  "npm install --prefix $own/playwright --ignore-scripts --no-audit --no-fund playwright@"*)
    record install "$7"
    echo "${7#playwright@}" > "$S/playwright"
    mkdir -p "$3/node_modules/.bin" && ln -sf "$0" "$3/node_modules/.bin/playwright" ;;
  "playwright --version") echo "Version $(cat "$S/playwright")" ;;
  "playwright install chromium webkit")
    record "$*"
    mkdir -p "$browsers/ffmpeg-1011" && touch "$browsers/chromium" "$browsers/webkit"
    ln -sf "$0" "$browsers/ffmpeg-1011/ffmpeg-mac" ;;
  "playwright screenshot --browser "*" about:blank "*) [ -e "$browsers/$3" ] && echo picture > "$5" ;;
  # The lines Playwright 1.62.1 prints.
  "playwright install --dry-run ffmpeg")
    printf 'FFmpeg (playwright ffmpeg v1011)\n  Install location:    %s\n  Download url:        https://cdn.playwright.dev/ffmpeg-mac-arm64.zip\n\n' "$browsers/ffmpeg-1011" ;;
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
  # the real one it keeps the item it loaded ($S/loaded-item) when the file changes later or the item is turned
  # off ($S/turned-off), loads no item that is off, and prints in the form of macOS 27.3. $S/off-list-changes
  # holds how many more times its list stays as it is, and the state that comes then.
  "launchctl print-disabled gui/"*)
    if [ -e "$S/off-list-changes" ]; then
      read -r left next < "$S/off-list-changes"
      if [ "$left" = 0 ]; then touch "$S/$next"; else echo "$((left - 1)) $next" > "$S/off-list-changes"; fi
    fi
    if [ -e "$S/off-list-unreadable" ]; then echo "Could not find domain for user gui: 501" >&2; exit 112; fi
    printf '\tdisabled services = {\n\t\t"com.docker.helper" => enabled\n'
    [ ! -e "$S/turned-off" ] || printf '\t\t"com.mac-mini.docker-desktop" => disabled\n'
    printf '\t}\n' ;;
  "launchctl print gui/"*/*)
    [ -e "$S/loaded-item" ] || exit 113
    printf '%s = {\n\tactive count = 0\n\ttype = LaunchAgent\n\tstate = not running\n\n\targuments = {\n' "$2"
    sed -n '/<array>/,/<\/array>/s/^ *<string>\(.*\)<\/string>$/\t\t\1/p' "$S/loaded-item"
    printf '\t}\n\n\tlast exit code = 0\n\n\tproperties = %sinferred program\n}\n' \
      "$(grep -q RunAtLoad "$S/loaded-item" && echo 'runatload | ')" ;;
  "launchctl print gui/"*) [ ! -e "$S/signed-out" ] ;;
  "launchctl bootstrap gui/"*)
    record bootstrap "$(basename "$3")"
    { [ -e "$S/loaded-item" ] || [ -e "$S/turned-off" ]; } && exit 5
    cp "$3" "$S/loaded-item" && touch "$S/docker-running" ;;
  "launchctl bootout gui/"*)
    [ -e "$S/loaded-item" ] || exit 3
    record bootout; rm "$S/loaded-item" ;;
  "launchctl kickstart gui/"*) record kickstart; [ -e "$S/loaded-item" ] && touch "$S/docker-running" ;;
  *) echo "No stand-in for: $name $*" >&2; exit 64 ;;
esac
