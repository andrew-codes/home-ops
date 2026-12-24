#!/usr/bin/env bash
set -euo pipefail

app=/Applications/Tailscale.app
brew_bin=/opt/homebrew/bin/brew
export HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_INSTALL_CLEANUP=1 HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK=1

brew_ready=yes
if ! "$brew_bin" update --quiet; then
  echo 'Homebrew refresh failed; Homebrew Tailscale updates were not checked.' >&2
  brew_ready=no
fi

# A cask receipt can lag the app's own updater, so compare the actual app too.
newer() {
  /usr/bin/ruby -e '
    versions = ARGV.map { |v| abort "Unrecognized Tailscale version: #{v}" unless v.match?(/\A\d+(?:\.\d+)*\z/); v.split(".").map(&:to_i) }
    a, b = versions
    n = [a.length, b.length].max
    puts((a.fill(0, a.length...n) <=> b.fill(0, b.length...n)) == 1 ? "yes" : "no")
  ' "$1" "$2"
}

update_app() {
  if [ -e "$app/Contents/_MASReceipt/receipt" ]; then
    echo 'Tailscale uses the App Store; the Homebrew cask will not replace it.'
    if [ -z "${1:-}" ]; then
      echo 'The App Store update was not checked: mas is unavailable.' >&2
      return 1
    else
      mas_bin="$1"
      installed="$(defaults read "$app/Contents/Info" CFBundleShortVersionString)" || return 1
      store_info="$(curl --fail --silent --show-error --location 'https://itunes.apple.com/lookup?id=1475387142&entity=macSoftware')" || {
        echo 'The App Store lookup failed; the update was not checked.' >&2
        return 1
      }
      candidate="$(printf '%s\n' "$store_info" | /usr/bin/ruby -rjson -e 'j = JSON.parse(STDIN.read); apps = j.fetch("results"); abort "Tailscale App Store version unavailable" unless j.fetch("resultCount") == 1 && apps.length == 1 && apps[0].fetch("trackId") == 1475387142 && apps[0].fetch("bundleId") == "io.tailscale.ipn.macos"; puts apps[0].fetch("version")')" || return 1
      store_newer="$(newer "$candidate" "$installed")" || return 1
      if [ "$store_newer" = yes ]; then
        echo "Updating Tailscale through the App Store from $installed to $candidate."
        "$mas_bin" upgrade 1475387142 || return 1
        installed_after="$(defaults read "$app/Contents/Info" CFBundleShortVersionString)" || return 1
        still_older="$(newer "$candidate" "$installed_after")" || return 1
        if [ "$still_older" = yes ]; then
          echo 'The App Store update was not confirmed; check the App Store and re-run.' >&2
          return 1
        fi
      else
        echo "Tailscale app $installed is at least as new as App Store $candidate."
      fi
    fi
  elif [ "$brew_ready" = no ]; then
    return 1
  elif "$brew_bin" list --cask tailscale-app >/dev/null 2>&1; then
    if [ ! -d "$app" ]; then
      echo 'Tailscale cask is registered but its app is missing; refusing to replace it.' >&2
      return 1
    else
      installed="$(defaults read "$app/Contents/Info" CFBundleShortVersionString)" || return 1
      info="$("$brew_bin" info --cask --json=v2 tailscale-app)" || return 1
      candidate="$(printf '%s' "$info" | /usr/bin/ruby -rjson -e 'puts JSON.parse(STDIN.read).fetch("casks").fetch(0).fetch("version")')" || return 1
      receipt="$(printf '%s' "$info" | /usr/bin/ruby -rjson -e 'puts JSON.parse(STDIN.read).fetch("casks").fetch(0).fetch("installed")')" || return 1
      app_older="$(newer "$candidate" "$installed")" || return 1
      receipt_older="$(newer "$candidate" "$receipt")" || return 1
      if [ "$app_older" = yes ] && [ "$receipt_older" = yes ]; then
        echo "Upgrading the Tailscale app from $installed to $candidate."
        "$brew_bin" upgrade --cask --greedy --skip-cask-deps tailscale-app || return 1
      elif [ "$app_older" = yes ]; then
        echo "Tailscale app $installed is older than Homebrew $candidate, but its cask receipt is $receipt; not replacing it." >&2
        return 1
      else
        echo "Tailscale app $installed is at least as new as Homebrew $candidate."
      fi
    fi
  elif [ -e "$app" ]; then
    echo 'Tailscale is not managed by Homebrew; its update was not checked. Leaving the existing app in place.' >&2
    return 1
  else
    echo 'Installing the Tailscale app from Homebrew.'
    "$brew_bin" install --cask --skip-cask-deps tailscale-app || return 1
  fi
}

result=0
[ "$brew_ready" = yes ] || result=1
update_app "$@" || result=$?

if [ "$brew_ready" = yes ]; then
  formula_info="$("$brew_bin" info --formula --json=v2 tailscale)"
  formula_state="$(printf '%s' "$formula_info" | /usr/bin/ruby -rjson -e '
    f = JSON.parse(STDIN.read).fetch("formulae").fetch(0)
    installed = f.fetch("installed")
    outdated = f.fetch("outdated")
    abort "Invalid formula state" unless [true, false].include?(outdated) && installed.is_a?(Array)
    puts installed.empty? ? "absent" : (outdated ? "outdated" : "current")
    puts f.fetch("dependencies").length
  ')"
  formula_status="$(printf '%s\n' "$formula_state" | sed -n '1p')"
  formula_dependencies="$(printf '%s\n' "$formula_state" | sed -n '2p')"
  if [ "$formula_status" = outdated ]; then
    if [ "$formula_dependencies" != 0 ]; then
      echo 'The Tailscale CLI now has dependencies; refusing to upgrade unrelated packages.' >&2
      result=1
    else
      echo 'Upgrading the separate Tailscale CLI formula from a bottle.'
      "$brew_bin" upgrade --formula --force-bottle tailscale
    fi
  elif [ "$formula_status" = current ]; then
    echo 'The separate Tailscale CLI formula is current.'
  fi
fi

if [ -x "$app/Contents/MacOS/Tailscale" ]; then
  app_version="$(defaults read "$app/Contents/Info" CFBundleShortVersionString)"
  echo "Installed Tailscale app: $app_version"
  # The status call waits forever when no daemon answers, and a hung deploy is worse than a missing reading.
  if status="$(/usr/bin/perl -e 'alarm shift; exec @ARGV' "${TAILSCALE_STATUS_TIMEOUT:-20}" "$app/Contents/MacOS/Tailscale" status --json 2>/dev/null)"; then
    printf '%s' "$status" | /usr/bin/ruby -rjson -e 's = JSON.parse(STDIN.read); puts "Running daemon: #{s.fetch("Version")}, state: #{s.fetch("BackendState")}"'
  else
    echo 'Unable to read the running Tailscale daemon.' >&2
  fi
fi

exit "$result"
