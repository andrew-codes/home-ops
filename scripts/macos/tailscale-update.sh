#!/usr/bin/env bash
set -euo pipefail

app=/Applications/Tailscale.app
brew_bin=/opt/homebrew/bin/brew
export HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_INSTALL_CLEANUP=1 HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK=1

"$brew_bin" update --quiet

# A cask receipt can lag the app's own updater, so compare the actual app too.
newer() {
  /usr/bin/ruby -e '
    versions = ARGV.map { |v| abort "Unrecognized Tailscale version: #{v}" unless v.match?(/\A\d+(?:\.\d+)*\z/); v.split(".").map(&:to_i) }
    a, b = versions
    n = [a.length, b.length].max
    puts((a.fill(0, a.length...n) <=> b.fill(0, b.length...n)) == 1 ? "yes" : "no")
  ' "$1" "$2"
}

if [ -e "$app/Contents/_MASReceipt/receipt" ]; then
  echo 'Tailscale uses the App Store; the Homebrew cask will not replace it.'
  if [ "${1:-}" != "" ]; then
    mas_bin="$1"
    outdated="$("$mas_bin" outdated)"
    if printf '%s\n' "$outdated" | grep -q '^1475387142 '; then
      echo 'Updating Tailscale through the App Store.'
      "$mas_bin" upgrade 1475387142
    fi
  fi
elif "$brew_bin" list --cask tailscale-app >/dev/null 2>&1; then
  if [ ! -d "$app" ]; then
    echo 'Tailscale cask is registered but its app is missing; refusing to replace it.' >&2
    exit 1
  fi
  installed="$(defaults read "$app/Contents/Info" CFBundleShortVersionString)"
  info="$("$brew_bin" info --cask --json=v2 tailscale-app)"
  candidate="$(printf '%s' "$info" | /usr/bin/ruby -rjson -e 'puts JSON.parse(STDIN.read).fetch("casks").fetch(0).fetch("version")')"
  receipt="$(printf '%s' "$info" | /usr/bin/ruby -rjson -e 'puts JSON.parse(STDIN.read).fetch("casks").fetch(0).fetch("installed")')"
  app_older="$(newer "$candidate" "$installed")"
  receipt_older="$(newer "$candidate" "$receipt")"
  if [ "$app_older" = yes ] && [ "$receipt_older" = yes ]; then
    echo "Upgrading the Tailscale app from $installed to $candidate."
    "$brew_bin" upgrade --cask --greedy --skip-cask-deps tailscale-app
  elif [ "$app_older" = yes ]; then
    echo "Tailscale app $installed is older than Homebrew $candidate, but its cask receipt is $receipt; not replacing it." >&2
    exit 1
  else
    echo "Tailscale app $installed is at least as new as Homebrew $candidate."
  fi
elif [ -e "$app" ]; then
  echo 'Tailscale is not managed by Homebrew; leaving its existing app in place.'
else
  echo 'Installing the Tailscale app from Homebrew.'
  "$brew_bin" install --cask --skip-cask-deps tailscale-app
fi

if "$brew_bin" list --formula tailscale >/dev/null 2>&1; then
  if [ -n "$("$brew_bin" outdated --formula --quiet tailscale)" ]; then
    dependencies="$("$brew_bin" info --formula --json=v2 tailscale | /usr/bin/ruby -rjson -e 'puts JSON.parse(STDIN.read).fetch("formulae").fetch(0).fetch("dependencies").length')"
    if [ "$dependencies" != 0 ]; then
      echo 'The Tailscale CLI now has dependencies; refusing to upgrade unrelated packages.' >&2
      exit 1
    fi
    echo 'Upgrading the separate Tailscale CLI formula.'
    "$brew_bin" upgrade --formula tailscale
  else
    echo 'The separate Tailscale CLI formula is current.'
  fi
fi

if [ -x "$app/Contents/MacOS/Tailscale" ]; then
  app_version="$(defaults read "$app/Contents/Info" CFBundleShortVersionString)"
  echo "Installed Tailscale app: $app_version"
  if status="$("$app/Contents/MacOS/Tailscale" status --json 2>/dev/null)"; then
    printf '%s' "$status" | /usr/bin/ruby -rjson -e 's = JSON.parse(STDIN.read); puts "Running daemon: #{s.fetch("Version")}, state: #{s.fetch("BackendState")}"'
  else
    echo 'Unable to read the running Tailscale daemon.' >&2
  fi
fi
