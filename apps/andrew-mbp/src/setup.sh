#!/usr/bin/env bash
#
# andrew-mbp - take a stock MacBook Pro to a fully configured machine.
#
# Safe to re-run: every step is idempotent and skips work that is already done.
# Updating the machine is `git pull` followed by re-running this script; there
# is no build or packaging step in between. The Tailscale updater lives in
# scripts/macos in the same checkout.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# devtools' README installs to ~/developer/repos/devtools. Honour REPO_HOME if
# devtools' own shell config has already set it, so a re-run on a configured
# machine reuses the existing checkout rather than making a second one.
DEVTOOLS_DIR="${REPO_HOME:-$HOME/developer/repos}/devtools"
DEVTOOLS_BRANCH="main"
DEVTOOLS_REMOTE="https://github.com/andrew-codes/devtools.git"

# Time Machine backs up to the NAS over SMB. NAS_HOST is the TrueNAS name or
# address. The share defaults to `tm-mbp-14`, the Time Machine share on TrueNAS
# for this Mac (purpose TIMEMACHINE_SHARE, dataset tank/backups/time-machine).
# NAS_SHARE overrides it.
NAS_SHARE="${NAS_SHARE:-tm-mbp-14}"

# A hash (never the password itself) of the last NAS password this script
# successfully applied. The destination-URL idempotency check below only knows
# the configured *pointer*, not whether the credential behind it is still
# right, so on its own a NAS password rotation would be read as "already
# configured" forever - the operator would have to notice backups failing and
# remove the destination by hand. This file closes that gap. Overridable so
# tests never touch the real path.
TM_CRED_HASH_FILE="${TM_CRED_HASH_FILE:-/Library/Preferences/com.home-ops.timemachine.nas-credential-hash}"

os_type="$OSTYPE"
arch_type="$(uname -m)"
[[ $OSTYPE == darwin* ]] && os_type="macos"
if [[ $os_type != "macos" || $arch_type != "arm64" ]]; then
  echo "Error: andrew-mbp supports macOS on Apple Silicon only." >&2
  echo "Detected: $os_type / $arch_type" >&2
  exit 1
fi

# Validate the NAS credentials up front, before anything has been installed or
# changed, so a missing variable costs nothing to recover from. Report every
# missing variable at once rather than failing on the first and making the user
# re-run three times. Never prompt, never guess a default: the Time Machine
# step configures a real backup destination, and a wrong guess there fails
# silently later.
#
# Deliberately no arrays: /bin/bash on macOS is still 3.2, and `set -u` with an
# empty array is an unbound-variable error there.
# The password check expands to "set", never the value: `bash -x` prints every
# test with its expansions.
missing=""
[ -n "${NAS_HOST:-}" ] || missing="$missing NAS_HOST"
[ -n "${NAS_USERNAME:-}" ] || missing="$missing NAS_USERNAME"
[ -n "${NAS_PASSWORD:+set}" ] || missing="$missing NAS_PASSWORD"
if [ -n "$missing" ]; then
  echo "Error: Time Machine needs the NAS credentials, but these environment" >&2
  echo "variables are not set:" >&2
  for var in $missing; do
    echo "  - $var" >&2
  done
  echo "" >&2
  echo "Set all three and re-run. Nothing has been changed on this machine." >&2
  echo "" >&2
  echo "  NAS_HOST      hostname or IP of the NAS" >&2
  echo "  NAS_USERNAME  NAS account Time Machine backs up as" >&2
  echo "  NAS_PASSWORD  that account's password" >&2
  echo "  NAS_SHARE     optional, defaults to '$NAS_SHARE'" >&2
  echo "" >&2
  echo "Keep NAS_PASSWORD out of your shell history - read it from your" >&2
  echo "password manager, e.g. NAS_PASSWORD=\"\$(op read op://...)\"." >&2
  exit 1
fi

echo "==> Step 1: devtools ($DEVTOOLS_BRANCH branch)"
# devtools is the baseline this machine extends: it installs Nix itself, the
# shell, the dotfiles, the CLI toolchain and the agent harness. Rather than
# reimplement any of that, run devtools' own documented install procedure
# (clone, then ./setup.sh) exactly as its README describes.
#
# This also has to happen before anything else, because devtools' setup script
# is what bootstraps Nix on a machine that has none.
if [ -d "$DEVTOOLS_DIR/.git" ]; then
  echo "    checkout exists, fetching $DEVTOOLS_BRANCH"
  git -C "$DEVTOOLS_DIR" fetch --quiet origin "$DEVTOOLS_BRANCH"
  # Only fast-forward. Never discard uncommitted local work: devtools is a
  # working checkout the captain edits in place (its configs are symlinked out
  # of it), so a hard reset here would throw away real changes. The check comes
  # before the checkout because `git checkout` itself refuses to run when local
  # edits would be overwritten, and that refusal is fatal under `set -e`.
  if git -C "$DEVTOOLS_DIR" diff --quiet && git -C "$DEVTOOLS_DIR" diff --cached --quiet; then
    git -C "$DEVTOOLS_DIR" checkout --quiet "$DEVTOOLS_BRANCH"
    git -C "$DEVTOOLS_DIR" merge --quiet --ff-only "origin/$DEVTOOLS_BRANCH" \
      || echo "    WARNING: could not fast-forward $DEVTOOLS_BRANCH; leaving the checkout as-is."
  else
    echo "    WARNING: $DEVTOOLS_DIR has uncommitted changes; skipping update."
  fi
else
  echo "    cloning into $DEVTOOLS_DIR"
  mkdir -p "$(dirname "$DEVTOOLS_DIR")"
  git clone --branch "$DEVTOOLS_BRANCH" "$DEVTOOLS_REMOTE" "$DEVTOOLS_DIR"
fi

echo "    running devtools' setup.sh"
# devtools' setup.sh installs Determinate Nix if missing, symlinks the checkout
# to ~/.dotfiles, offers to match the configured username to this account,
# trusts Homebrew taps, acquires devtools' own Mac App Store apps, and runs the
# first darwin-rebuild switch. It may prompt: for sudo, and for the username
# rewrite if this account is not the one devtools' flake.nix names.
#
# Step 3 below then re-switches to the andrew-mbp configuration, which is that
# same configuration plus this repo's applications. On a first run that is one
# extra switch; on a re-run both are near no-ops.
"$DEVTOOLS_DIR/setup.sh"

# Everything past here needs nix on PATH. On a first-ever run devtools' setup
# just installed it into this shell's environment without re-execing, so pick
# up the daemon profile if the current shell has not seen it yet.
if ! command -v nix >/dev/null 2>&1; then
  # shellcheck disable=SC1091
  . /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh
fi
NIX_BIN="$(command -v nix)"

# Build a tool from devtools' *locked* nixpkgs rather than a floating
# `nixpkgs#...`, so these helpers are pinned alongside everything else on the
# machine and cost no extra download. Mirrors how devtools obtains `mas`.
#
# `path:` for the same reason as step 3 below: a bare path makes nix read the
# git tree and reject anything git does not track, which would break on a
# checkout that merely has an untracked file lying around in it.
nix_tool() {
  "$NIX_BIN" build --no-link --print-out-paths --impure --expr \
    "let f = builtins.getFlake \"path:$DEVTOOLS_DIR\"; \
     in f.inputs.nixpkgs.legacyPackages.aarch64-darwin.$1"
}

echo "==> Step 2: Mac App Store apps"
# See mas-apps.nix: nix-darwin's `homebrew.masApps` cannot install from inside
# activation, so these are acquired here, as the real user, in the real
# per-user launchd session where `mas` can reach StoreAgent.
MAS_BIN="$(nix_tool mas)/bin/mas"

# Emit "<id> <name>" per line; empty when mas-apps.nix is an empty set.
# shellcheck disable=SC2016  # ${n} below is Nix, not shell; it must not expand
"$NIX_BIN" eval --raw --file "$SCRIPT_DIR/mas-apps.nix" \
  --apply 'apps: builtins.concatStringsSep "\n"
    (map (n: (toString apps.${n}) + " " + n) (builtins.attrNames apps))' \
  | while read -r id name || [ -n "$id" ]; do
      # `|| [ -n "$id" ]`: the nix eval output has no trailing newline, so a
      # plain `read` would discard the final (often only) entry.
      [ -n "$id" ] || continue
      echo "    $name ($id)"
      # Run as the invoking user, NOT under sudo -- that is the whole reason
      # this step exists. mas escalates by itself when it has real work to do.
      # Not fatal on failure; setup should still finish.
      #
      # </dev/null on every command in this loop body: the loop's stdin is the
      # `nix eval` pipe, so anything in here that read from stdin would swallow
      # the remaining app entries and silently skip them with no error.
      #
      # Match on id, not name: the store's display name often differs from the
      # name used here.
      if "$MAS_BIN" list </dev/null 2>/dev/null | grep -q "^$id "; then
        echo "      already installed"
      elif ! "$MAS_BIN" get "$id" </dev/null; then
        # Nothing was acquired, so there is nothing to wait for. Warn and move
        # on rather than sleeping out the full wait below for every app - not
        # being signed in to the App Store is the common case here.
        echo "    WARNING: could not acquire $name. Check that the App Store is signed in (mas needs an admin password here)."
      else
        # `mas get` hands the download to the App Store and can return before
        # the app is on disk, so wait for it to land rather than reporting
        # success on a download still in flight.
        for _ in $(seq 1 60); do
          "$MAS_BIN" list </dev/null 2>/dev/null | grep -q "^$id " && break
          sleep 5
        done
        "$MAS_BIN" list </dev/null 2>/dev/null | grep -q "^$id " \
          || echo "    WARNING: $name still not installed after 5 minutes."
      fi
    done

echo "==> Step 3: apply the andrew-mbp configuration"
# devtools' setup already switched this machine to devtools' own configuration.
# Switch again to the andrew-mbp configuration, which is that configuration
# extended with applications.nix -- a superset, so nothing devtools installed
# is removed.
#
# --override-input points the flake's `devtools` input at the working checkout
# that ~/.dotfiles resolves to, so the modules evaluated here and the dotfiles
# devtools symlinks out of ~/.dotfiles come from one and the same tree. Without
# it the flake would evaluate the revision pinned in flake.lock while the
# symlinks resolved through the checkout, and the two could drift.
#
# Both flake refs are `path:` on purpose. A bare path inside a git working
# tree makes nix read the *git* tree rather than the directory as it is on
# disk, so an uncommitted edit to applications.nix would be silently ignored
# and the switch would apply the last committed version instead. Since the
# update path here is "edit, or git pull, then re-run", that silent staleness
# is exactly the wrong behaviour. `path:` reads the working tree, and is also
# what makes the devtools override pick up local edits to that checkout.
DARWIN_REBUILD="$(command -v darwin-rebuild || echo /run/current-system/sw/bin/darwin-rebuild)"
sudo "$DARWIN_REBUILD" switch \
  --flake "path:$SCRIPT_DIR#andrew-mbp" \
  --override-input devtools "path:$DEVTOOLS_DIR"

echo "==> Tailscale"
tailscale_result=0
"$SCRIPT_DIR/../../../scripts/macos/tailscale-update.sh" "$MAS_BIN" || tailscale_result=$?

echo "==> Step 4: default browser"
# LaunchServices handler defaults are per-user and live in the user's launchd
# session, so this cannot be an activation script -- nix-darwin activation runs
# as root, outside that session. It has to happen here, as the invoking user.
#
# macOS shows a one-time confirmation dialog when an application other than the
# current default asks to become the default browser. That prompt cannot be
# suppressed, and is not faked here: if it is dismissed or ignored, the check
# below reports it and the machine is left on its existing browser.
DEFAULTBROWSER_BIN="$(nix_tool defaultbrowser)/bin/defaultbrowser"
current_browser() { "$DEFAULTBROWSER_BIN" | awk '/^\*/ { print $2 }'; }

if [ "$(current_browser)" = "dia" ]; then
  echo "    Dia is already the default browser"
elif ! "$DEFAULTBROWSER_BIN" | grep -qE '^[* ] dia$'; then
  echo "    WARNING: Dia is not registered as an http handler yet."
  echo "    Launch Dia once so macOS registers it, then re-run this script."
else
  echo "    setting Dia as the default browser (macOS will ask you to confirm)"
  "$DEFAULTBROWSER_BIN" dia || true
  if [ "$(current_browser)" = "dia" ]; then
    echo "    Dia is now the default browser"
  else
    echo "    WARNING: default browser is still '$(current_browser)'."
    echo "    macOS requires confirming this change by hand:"
    echo "      System Settings > Desktop & Dock > Default web browser > Dia"
  fi
fi

echo "==> Step 5: Time Machine backups to the NAS"
# Every setting below was verified against a live macOS 26.5.2 configuration
# (`defaults read /Library/Preferences/com.apple.TimeMachine`) rather than
# recalled, because these keys have moved across releases.
#
# tmutil requires root, and also Full Disk Access for the process invoking it -
# see the README. Failures here are surfaced, never swallowed.
TM_URL="smb://${NAS_USERNAME}@${NAS_HOST}/${NAS_SHARE}"

# Turn off xtrace for the whole credential path, so running this under
# `bash -x` cannot dump the password into a terminal or a log.
tm_xtrace=""
case "$-" in
  *x*) tm_xtrace=1; set +x ;;
esac

# destinationinfo needs no privileges, so re-runs cost nothing when the
# destination is already set.
#
# Match on "user@host" and the share, not on the whole URL. macOS reports the
# host back in its Bonjour form, so a destination set as <host> reads back as
# <host>._smb._tcp.local. and an exact URL comparison would never match,
# reconfiguring on every single run. Tolerating that suffix still catches a
# host change - which matters, because ignoring the host entirely would leave a
# moved or corrected NAS silently backing up to the old destination forever,
# the exact silent failure this step exists to prevent.
#
# One anchored match, not three independent substring searches: user, host and
# share all have to come from the same URL, and the share is bounded at the end
# so a stale ".../backup-old" is not read as a configured ".../backup". With
# several destinations configured, an unbounded search could otherwise take the
# user@host from one and the share from another and skip on a match that exists
# nowhere.
#
# The host is bounded too, and the only suffix tolerated is the Bonjour form
# itself, spelled out literally rather than as "any dot-suffix": NAS_HOST=nas-01
# matches nas-01, nas-01.local and nas-01._smb._tcp.local. but not a different
# host called nas-011, and not a stale nas-01.old-site.example.com, which a
# wildcard suffix would wave through as already configured. NAS_HOST=192.168.1.5
# does not match a stale 192.168.1.50 either.
#
# The user is bounded on the left by the literal scheme for the same reason:
# without it, NAS_USERNAME=tmuser matches a stale smb://old-tmuser@nas-01/backup
# and the moved-account case is skipped silently.
#
# The NAS_* values are user-supplied, so escape any regex metacharacters in
# them before they are interpolated into an extended regular expression.
tm_re_escape() { printf '%s' "$1" | sed 's#[][^$.*+?(){}|\\/]#\\&#g'; }
tm_pattern="smb://$(tm_re_escape "$NAS_USERNAME")@$(tm_re_escape "$NAS_HOST")"
tm_pattern="$tm_pattern"'(\._smb\._tcp)?(\.local\.?)?/'"$(tm_re_escape "$NAS_SHARE")"'([[:space:]]|$)'

tm_existing="$(tmutil destinationinfo 2>/dev/null || true)"

# The URL match above only proves the *pointer* is right; it says nothing
# about whether the password behind it still is. Time Machine's own state has
# no way to reveal a NAS password rotation from here - the keychain entry it
# manages is opaque to this script - so a stale credential would otherwise
# pass the check above forever. Guard the same way as the URL: keep a hash of
# the last password this script successfully applied, and require it to match
# too before skipping.
tm_password_hash="$(printf '%s' "$NAS_PASSWORD" | shasum -a 256 | awk '{print $1}')"
tm_stored_hash="$(cat "$TM_CRED_HASH_FILE" 2>/dev/null || true)"

tm_url_matches=0
printf '%s\n' "$tm_existing" | grep -qE "$tm_pattern" && tm_url_matches=1

if [ "$tm_url_matches" = 1 ] && [ "$tm_password_hash" = "$tm_stored_hash" ]; then
  echo "    destination already configured, leaving it alone"
else
  if [ "$tm_url_matches" = 1 ]; then
    echo "    destination already points at the NAS, but its stored password"
    echo "    has changed since the last run - re-applying the credential"
  else
    echo "    configuring destination smb://${NAS_USERNAME}@${NAS_HOST}/${NAS_SHARE}"
    echo "    (this REPLACES the destination list; the NAS becomes the only one)"
  fi
  # The helper below calls `tmutil setdestination` without -a, which replaces
  # the whole destination list rather than appending to it. Appending would
  # leave a superseded destination in the list for Time Machine to keep
  # choosing from, so a moved NAS would go on receiving backups - the silent
  # stale-destination failure the check above exists to prevent. Any other
  # destination, a local backup disk included, is dropped; see the README.
  #
  # Resolve expect BEFORE the pipeline below, never inside it. A command
  # substitution inside that pipeline would inherit the password pipe as its
  # own stdin, handing it to `nix build` and everything nix spawns, and its
  # progress output would interleave with the credential path. Only `sudo
  # expect` may ever see that stdin.
  EXPECT_BIN="$(nix_tool expect)/bin/expect"

  # The password goes over a pipe into expect, which hands it to tmutil's
  # non-echoing prompt. It is never a command-line argument, so it never
  # appears in `ps`; it is never written to disk; and tmutil itself stores it
  # in the system keychain, which is what lets backupd remount the share
  # unattended after a reboot or a network drop.
  #
  # `printf` is a bash builtin, so even this does not fork a process carrying
  # the password in its arguments. sudo reads its own password from /dev/tty
  # rather than stdin, so it does not consume the pipe.
  #
  # The remedy is named here rather than only in the closing summary, which an
  # aborting run never reaches.
  if ! printf '%s\n' "$NAS_PASSWORD" \
    | sudo "$EXPECT_BIN" -f \
      "$SCRIPT_DIR/set-time-machine-destination.tcl" "$TM_URL"; then
    echo "" >&2
    echo "ERROR: could not set the Time Machine destination." >&2
    echo "The usual cause is the terminal running this script not having" >&2
    echo "Full Disk Access (System Settings > Privacy & Security)." >&2
    echo "Grant it, then re-run. tmutil's own message, if it printed one," >&2
    echo "is above." >&2
    exit 1
  fi

  # Record what was just applied so a re-run with the same password can skip
  # again, and a re-run with a different one cannot mistake this destination
  # for still being configured with it. Never the password itself - only a
  # one-way hash of it, which is enough to detect a change.
  printf '%s\n' "$tm_password_hash" | sudo dd of="$TM_CRED_HASH_FILE" status=none
fi

# Plain `[ -n "$tm_xtrace" ] && set -x` would return non-zero when xtrace was
# never on, and `set -e` would abort the script on it.
if [ -n "$tm_xtrace" ]; then
  set -x
fi

echo "    enabling automatic hourly backups, on battery as well as AC"
sudo tmutil enable
# AutoBackupInterval is in seconds; 3600 is hourly and is Time Machine's own
# default, set explicitly so the value is declared rather than assumed.
sudo defaults write /Library/Preferences/com.apple.TimeMachine \
  AutoBackupInterval -int 3600
# Without this macOS defers backups until the machine is on mains power.
sudo defaults write /Library/Preferences/com.apple.TimeMachine \
  RequiresACPower -bool false

# No exclusions are added here, and none are removed: everything this script
# configures is included by default, so there is nothing of ours to take back
# out. macOS enforces its own exclusions (the sealed system volume, swap,
# caches) which cannot be removed by any tool - see the README. Print the
# current verdict for a couple of representative paths so the outcome is
# visible rather than asserted.
echo "    exclusions (none added by this script; macOS enforces its own):"
tmutil isexcluded / /Users /System 2>/dev/null | sed 's/^/      /' || true

echo "==> Setup steps complete."

if [ "${tailscale_result:-0}" -ne 0 ]; then
  echo "Tailscale update was not completed; review the messages above." >&2
  exit "$tailscale_result"
fi
