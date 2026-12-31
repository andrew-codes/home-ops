#!/bin/bash
# Stands in for Homebrew, sudo and the macOS programs that the unreal-tools tasks run, so the real tasks and the real
# checks of vars/main.yml run without a Mac. Every program is a link to this script, which acts by the name it was
# called by, on the state in $UNREAL_TOOLS_STAND_IN:
#   selected, license, first-launch, metal   the selected developer folder, and the Xcode version each was done for
#   applications                             a link to the folder that stands for /Applications
#   cask                                     there when Homebrew lists the launcher's cask
#   calls                                    each command that changes the Mac or opens an archive, and who ran it
#   stop-at                                  the start of a command line that fails here; with a file `hang`, it hangs
#
#   setup <root> [xcode=<version>] [license] [first-launch] [selected] [metal] [epic]   a Mac in that state, with
#     [replaced=<version>] an Xcode that a deploy moved aside, [epic-gone] or [epic-empty] a launcher that Homebrew
#     lists while its app is gone or has no program, [epic-moved] or [epic-foreign] an app of that name in the account's
#     own Applications folder that Epic or another developer signed, [epic-trashed] one in the account's Trash,
#     [finder-info] metadata of Finder on the moved app, and [no-command-line-tools] or, with a clang that runs and a
#     python3 that does not, [broken-python]. [python] is the finished Python environment, made by the real venv. Others
#     are what a deploy or devtools left there: [python-empty] a folder, [python-bare] no packages, [python-half] one of
#     them, [python-older] another version of one, [python-unloadable] a Pillow whose compiled part does not load,
#     [python-gone] a link to a Python that is no longer there, [python-replaced] packages for another Python,
#     [python-outside] both packages from another folder, [python-other] another Python that has both, [python-borrowed]
#     another Python that imports the environment's. [replaced-gone] is a link to a replaced Xcode that is not there
#   wheels <folder> <Pillow's version> <NumPy's version>        an index for pip with the two packages, with no content
#   archive <file> <apple|developer|unsigned> <app> <version>                           an .xip archive
set -u
S="${UNREAL_TOOLS_STAND_IN:-}"
name="$(basename "$0")"
self="$(readlink -f "$0")"

make_plist() { # <app folder> <key> <value>
  printf '<plist version="1.0"><dict>\n<key>%s</key>\n<string>%s</string>\n</dict></plist>\n' "$2" "$3" \
    > "$1/Contents/Info.plist"
}
make_app() { # <app folder> <version>
  mkdir -p "$1/Contents/Developer/usr/bin"
  ln -s "$self" "$1/Contents/Developer/usr/bin/xcodebuild"
  make_plist "$1" CFBundleShortVersionString "$2"
}
make_launcher() { # <app folder> [signer's team]
  mkdir -p "$1/Contents/MacOS" "$1/Contents/_CodeSignature"
  make_plist "$1" CFBundleExecutable EpicGamesLauncher
  ln -s "$self" "$1/Contents/MacOS/EpicGamesLauncher"
  echo "${2:-96DBZ92D3Y}" > "$1/Contents/_CodeSignature/CodeResources"
}
make_command_line_tools() { # <root of the Mac>
  mkdir -p "$1/CommandLineTools/usr/bin"
  ln -sf "$self" "$1/CommandLineTools/usr/bin/clang"
  ln -sf "$self" "$1/CommandLineTools/usr/bin/python3"
}
make_wheel() { # <folder> <distribution> <version> <package> [module]
  local work
  work="$(mktemp -d)"
  mkdir -p "$work/$4" "$work/$2-$3.dist-info"
  echo "__version__ = '$3'" > "$work/$4/__init__.py"
  [ -z "${5:-}" ] || touch "$work/$4/$5.py"
  printf 'Metadata-Version: 2.1\nName: %s\nVersion: %s\n' "$2" "$3" > "$work/$2-$3.dist-info/METADATA"
  printf 'Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n' > "$work/$2-$3.dist-info/WHEEL"
  touch "$work/$2-$3.dist-info/RECORD"
  mkdir -p "$1/$2"
  python3 -m zipfile -c "$1/$2/$2-$3-py3-none-any.whl" "$work"/*
  echo "<a href=\"$2-$3-py3-none-any.whl\">$2-$3-py3-none-any.whl</a>" >> "$1/$2/index.html"
  rm -r "$work"
}
make_wheels() { # <folder> <Pillow's version> <NumPy's version>
  make_wheel "$1" pillow "$2" PIL Image
  make_wheel "$1" numpy "$3" numpy
}
make_python() { # <root of the Mac>
  local environment="$1/home/.local/share/mac-mini/python" wheel
  "$1/devtools/python3" -m venv --without-pip "$environment"
  for wheel in "$1/packages"/*/{pillow-13.0.0,numpy-2.5.5}-*.whl; do
    python3 -m zipfile -e "$wheel" "$environment"/lib/python3.*/site-packages
  done
}
value_of() { sed -n "/<key>$2<\/key>/{n;s/^<string>\(.*\)<\/string>\$/\1/p;}" "$1/Contents/Info.plist"; }
version_of() { value_of "$1" CFBundleShortVersionString; }

if [ "$name $1" = "unreal-tools-stand-in.sh setup" ]; then
  root="$2"
  shift 2
  mkdir -p "$root/state" "$root/bin" "$root/home/Library/Caches" "$root/tmp" "$root/Applications" "$root/devtools"
  ln -s "$(command -v python3)" "$root/devtools/python3"
  make_wheels "$root/packages" 13.0.0 2.5.5
  # Newer ones, which pip takes when a deploy does not name its versions.
  make_wheels "$root/packages" 13.0.1 2.6.0
  # PyPI has a newer pip too, and pip notes in its cache that it saw one.
  make_wheel "$root/packages" pip 99.0 pip
  printf '[install]\ntarget = %s\n' "$root/shared" > "$root/pip.conf"
  make_command_line_tools "$root"
  ln -s "$root/Applications" "$root/state/applications"
  echo "$root/CommandLineTools" > "$root/state/selected"
  touch "$root/state/calls"
  for program in brew codesign mv pkgutil plutil softwareupdate sudo xcode-select xcrun xip; do
    [ -e "$root/bin/$program" ] || ln -s "$self" "$root/bin/$program"
  done
  # macOS's own python3 comes from the selected tools, and Ansible runs every task with it.
  cat > "$root/python3" <<PYTHON
#!/bin/bash
export UNREAL_TOOLS_STAND_IN="$root/state" TMPDIR="$root/tmp" PATH="$root/bin:\$PATH"
# The account's own settings and cache of pip, which the deploy must not follow or fill.
export PIP_TARGET="$root/shared" PIP_CONFIG_FILE="\${PIP_CONFIG_FILE-$root/pip.conf}" XDG_CACHE_HOME="$root/shared"
xcrun python3 && exec $(command -v python3) "\$@"
PYTHON
  chmod 755 "$root/python3"
  version=
  python="$root/home/.local/share/mac-mini/python"
  for word in "$@"; do
    case "$word" in
      xcode=*) version="${word#xcode=}"; make_app "$root/Applications/Xcode.app" "$version" ;;
      license | first-launch | metal) echo "$version" > "$root/state/$word" ;;
      selected) echo "$root/Applications/Xcode.app/Contents/Developer" > "$root/state/selected" ;;
      replaced=*) make_app "$root/Applications/.Xcode.app.replaced" "${word#replaced=}" ;;
      replaced-gone) ln -s "$root/gone" "$root/Applications/.Xcode.app.replaced" ;;
      epic) make_launcher "$root/Applications/Epic Games Launcher.app"; touch "$root/state/cask" ;;
      epic-gone) touch "$root/state/cask" ;;
      epic-empty) mkdir "$root/Applications/Epic Games Launcher.app"; touch "$root/state/cask" ;;
      epic-moved) make_launcher "$root/home/Applications/Epic Games Launcher.app"; touch "$root/state/cask" ;;
      epic-foreign) make_launcher "$root/home/Applications/Epic Games Launcher.app" OTHERTEAM1 ;;
      epic-trashed) make_launcher "$root/home/.Trash/Epic Games Launcher.app"; touch "$root/state/cask" ;;
      finder-info) touch "$root/home/Applications/Epic Games Launcher.app/finder-info" ;;
      python-empty) mkdir -p "$python" ;;
      python | python-*)
        make_python "$root"
        case "$word" in
          python-bare) rm -r "$python"/lib/python3.*/site-packages/* ;;
          python-half) rm -r "$python"/lib/python3.*/site-packages/numpy* ;;
          python-older) echo "__version__ = '2.5.4'" > "$(echo "$python"/lib/python3.*/site-packages)/numpy/__init__.py" ;;
          python-unloadable) echo "raise ImportError" > "$(echo "$python"/lib/python3.*/site-packages)/PIL/Image.py" ;;
          python-gone) ln -sfn "$root/gone" "$python/bin/python3" ;;
          python-replaced) mv "$python"/lib/python3.* "$python/lib/python3.0" ;;
          python-outside)
            mkdir "$root/outside"
            mv "$python"/lib/python3.*/site-packages/* "$root/outside"
            echo "$root/outside" > "$(echo "$python"/lib/python3.*/site-packages)/outside.pth" ;;
          python-other | python-borrowed)
            "$root/devtools/python3" -m venv --without-pip "$root/other"
            own="$(echo "$python"/lib/python3.*/site-packages)" other="$(echo "$root"/other/lib/python3.*/site-packages)"
            if [ "$word" = python-other ]; then mv "$own"/* "$other"; else echo "$own" > "$other/borrowed.pth"; fi
            rm "$python/bin/python3"
            printf '#!/bin/sh\nexec "%s" "$@"\n' "$root/other/bin/python3" > "$python/bin/python3"
            chmod 755 "$python/bin/python3" ;;
        esac ;;
      no-command-line-tools) rm -r "$root/CommandLineTools" ;;
      # Apple's python3 is a link to a framework beside it.
      broken-python) ln -sf ../../Library/gone "$root/CommandLineTools/usr/bin/python3" ;;
      *) exit 64 ;;
    esac
  done
  exit 0
fi
if [ "$name $1" = "unreal-tools-stand-in.sh wheels" ]; then
  make_wheels "$2" "$3" "$4"
  exit 0
fi
if [ "$name $1" = "unreal-tools-stand-in.sh archive" ]; then
  echo "$3 $4 $5" > "$2"
  exit 0
fi

by="admin"
[ -z "${UNREAL_TOOLS_ROOT:-}" ] || by="root"
record() { echo "$by: $name $*" >> "$S/calls"; }
need() { [ "$by" = "$1" ] || { echo "$name: must be run as $1" >&2; exit 77; }; }
# A program that clang builds prints what its source gives to puts.
build() { # clang -o <program> <source>
  [ "$1 ${2:-}" = "clang -o" ] || return 0
  printf '#!/bin/sh\necho "%s"\n' "$(sed -n 's/.*puts("\([^"]*\)").*/\1/p' "$4")" > "$3"
  chmod 755 "$3"
}
done_for() { [ "$(cat "$S/$1" 2>/dev/null)" = "$2" ]; }
if [ -e "$S/stop-at" ] && [[ "$name $*" == "$(cat "$S/stop-at")"* ]]; then
  record "$*"
  [ "$name" != xip ] || make_app "$PWD/Xcode.app" half
  [ ! -e "$S/hang" ] || exec sleep 60
  echo "$name stopped" >&2
  exit 1
fi

case "$name $*" in
  "sudo "*)
    export UNREAL_TOOLS_ROOT=1
    while [ $# -gt 0 ]; do case "$1" in -u) shift 2 ;; -*) shift ;; *) break ;; esac; done
    exec "$@" ;;
  # Homebrew leaves a cask it lists as it is, also when its app is gone.
  "brew install --cask epic-games" | "brew reinstall --cask --force epic-games")
    need admin
    record "$*"
    [ "$1" = reinstall ] || [ ! -e "$S/cask" ] || exit 0
    rm -rf "$S/applications/Epic Games Launcher.app"
    make_launcher "$S/applications/Epic Games Launcher.app"
    touch "$S/cask" ;;
  "mv "*) exec /bin/mv "$@" ;;
  # The answers of the real codesign for the launchers on the Mac: 1 for the strict check of an app with metadata of
  # Finder, and 3 for a good signature of another team than the requirement names.
  "codesign --verify --strict -R ="* | "codesign --verify --ignore-resources -R ="*)
    if [ "$2" = --strict ] && [ -e "$5/finder-info" ]; then
      echo "$5: resource fork, Finder information, or similar detritus not allowed" >&2
      exit 1
    fi
    team="$(cat "$5/Contents/_CodeSignature/CodeResources")" || exit 1
    [ "$4" = "=anchor apple generic and certificate leaf[subject.OU] = \"$team\"" ] || exit 3 ;;
  "softwareupdate -l")
    [ ! -e "$S/../tmp/command-line-tools-marker" ] || printf '* Label: Command Line Tools for Xcode 27.3-27.3\n' ;;
  "softwareupdate -i Command Line Tools"*)
    need root
    record -i "$2"
    make_command_line_tools "$S/.." ;;
  # The status lines macOS prints. A developer's package also exits 0.
  "pkgutil --check-signature "*)
    read -r signer _ < "$2" || exit 1
    printf 'Package "%s":\n' "$(basename "$2")"
    case "$signer" in
      apple) printf '   Status: signed Apple Software\n   Certificate Chain:\n    1. Software Update\n' ;;
      developer) printf '   Status: signed by a developer certificate issued by Apple for distribution\n' ;;
      *) printf '   Status: no signature\n'; exit 1 ;;
    esac ;;
  "xip --expand "*)
    need admin
    record --expand "$(basename "$2")"
    read -r _ app version < "$2"
    make_app "$PWD/$app" "$version" ;;
  "plutil -extract CFBundle"*" raw -o - "*)
    [ -e "$6" ] || { echo "$6: file does not exist or is not readable" >&2; exit 1; }
    value_of "${6%/Contents/Info.plist}" "$2" ;;
  "xcode-select -p") cat "$S/selected" ;;
  "xcode-select --switch "*)
    need root
    [ -d "$2" ] || { echo "xcode-select: error: invalid developer directory '$2'" >&2; exit 1; }
    record --switch "$(case "$2" in *Xcode.app*) echo Xcode ;; *) echo CommandLineTools ;; esac)"
    echo "$2" > "$S/selected" ;;
  # The tools of the command line tools need no license. Xcode's refuse until the license of that Xcode is accepted.
  # DEVELOPER_DIR comes before the selected folder.
  "xcrun "*)
    selected="${DEVELOPER_DIR:-$(cat "$S/selected")}"
    app="${selected%/Contents/Developer}"
    if [ "$app" = "$selected" ]; then
      [ -d "$selected" ] || { echo "xcrun: error: invalid active developer path ($selected)" >&2; exit 1; }
      [ "$1" != --sdk ] || { echo 'xcrun: error: unable to find utility "metal", not a developer tool or in PATH' >&2; exit 72; }
      [ -x "$selected/usr/bin/$1" ] || { echo "xcrun: error: unable to find utility \"$1\", not a developer tool or in PATH" >&2; exit 72; }
      build "$@"
      exit 0
    fi
    version="$(version_of "$app")" || exit 1
    done_for license "$version" || {
      echo "You have not agreed to the Xcode license agreements. Please run 'sudo xcodebuild -license'" >&2
      exit 69
    }
    [ "$1" = --sdk ] || { build "$@"; exit 0; }
    [ "$2 $3 $4 $6" = "macosx metal -c -o" ] && grep -q '^kernel void' "$5" || exit 64
    done_for metal "$version" || {
      echo "error: cannot execute tool 'metal' due to missing Metal Toolchain; use: xcodebuild -downloadComponent MetalToolchain" >&2
      exit 1
    }
    echo air > "$7" ;;
  "xcodebuild "*)
    version="$(version_of "${0%/Contents/Developer/usr/bin/xcodebuild}")"
    case "$*" in
      "-checkFirstLaunchStatus") done_for first-launch "$version" || exit 69 ;;
      "-license accept") need root; record "$*"; echo "$version" > "$S/license" ;;
      "-runFirstLaunch") need root; record "$*"; echo "$version" > "$S/first-launch" ;;
      "-downloadComponent MetalToolchain") need admin; record "$*"; echo "$version" > "$S/metal" ;;
      *) exit 64 ;;
    esac ;;
  *) echo "No stand-in for: $name $*" >&2; exit 64 ;;
esac
