# Applications this machine gets on top of the devtools baseline.
#
# `homebrew.casks` is a list option, so these merge with the casks devtools
# already declares rather than replacing them. devtools sets
# `homebrew.onActivation.cleanup = "none"`, so anything installed out of band
# is left alone here too.
#
# Every token below was verified against the live Homebrew cask index
# (https://formulae.brew.sh/api/cask/<token>.json) rather than guessed -- a
# wrong token is a silent no-op on a real machine.
#
# Deliberately NOT listed:
#   lens  - devtools already installs it in its own `homebrew.casks`.
#           Adding it here would declare the same cask twice.
#
# Mac App Store apps are not here either; see mas-apps.nix for why they
# cannot be installed from inside activation.
{ config, pkgs, ... }:

let
  # Nightjar (https://github.com/RamazanKara/nightjar), the Rubylight streaming
  # client. Neither a Homebrew cask nor a nixpkgs package exists for it, so the
  # macOS universal desktop DMG from the GitHub release is packaged here, pinned
  # by version and sha256 (the asset digest from the release, re-checked against
  # a real download). Releases before 7.4.0 shipped a per-arch arm64 zip; the DMG
  # is the only macOS asset now. The bundle is ad-hoc signed and fetchurl adds no
  # quarantine attribute, so Gatekeeper does not block it. To upgrade, bump
  # `version` and `hash`:
  #   gh release view v<version> -R RamazanKara/nightjar --json assets
  nightjar = pkgs.stdenvNoCC.mkDerivation rec {
    pname = "nightjar";
    version = "7.8.2";

    src = pkgs.fetchurl {
      url = "https://github.com/RamazanKara/nightjar/releases/download/v${version}/nightjar-desktop-${version}-macos-universal.dmg";
      hash = "sha256-fiVm6+82UH6ZCk5LjjRkQSpjYp1vzMccOGuLYwFH22Q=";
    };

    # The DMG is APFS, which undmg cannot read (HFS only); 7zip can. `-snld`
    # keeps the /Applications symlink in the image as a link instead of
    # following it. Only Nightjar.app is copied out below.
    nativeBuildInputs = [ pkgs._7zz ];
    unpackCmd = "7zz x -snld $curSrc";
    sourceRoot = ".";
    # Copying (not unpacking in place) keeps the ad-hoc code signature intact.
    installPhase = ''
      runHook preInstall
      mkdir -p $out/Applications
      cp -R Nightjar.app $out/Applications/
      runHook postInstall
    '';
    dontFixup = true;
  };
in

{
  # nix-darwin links the .app bundles of systemPackages into /Applications/Nix Apps.
  environment.systemPackages = [ nightjar ];

  # Moonlight was replaced by Nightjar. devtools sets
  # `homebrew.onActivation.cleanup = "none"`, so dropping the cask from the list
  # below would leave it installed; uninstall it explicitly instead of turning
  # cleanup on for every other unlisted package. `--zap` also removes its
  # preferences and caches. Runs brew as the primary user because Homebrew
  # refuses root. Idempotent: a no-op once the cask is absent.
  system.activationScripts.preActivation.text = ''
    brew() {
      sudo --user=${config.system.primaryUser} --set-home /opt/homebrew/bin/brew "$@"
    }
    if brew list --cask moonlight &>/dev/null; then
      brew uninstall --cask --zap moonlight
    fi
  '';

  homebrew.casks = [
    "discord"
    "loom" # Atlassian Loom
    # Office is installed per-app on purpose. The `microsoft-office` cask is a
    # single bundle installer that also lays down OneNote, Outlook and Teams
    # with no supported way to exclude them; the individual casks are the only
    # way to get Word/Excel/PowerPoint alone.
    "microsoft-excel"
    "microsoft-powerpoint"
    "microsoft-word"
    "onedrive"
    "snagit"
    "steam"
    # `tailscale` is now the CLI-only formula; `tailscale-app` is the GUI app.
    "tailscale-app"
    # Dia browser, from The Browser Company. setup.sh makes it the default
    # http/https handler after activation -- that cannot happen here, because
    # LaunchServices defaults are per-user and activation does not run inside
    # the user's launchd session.
    "thebrowsercompany-dia"
    "zed"
    "zoom"
  ];
}
