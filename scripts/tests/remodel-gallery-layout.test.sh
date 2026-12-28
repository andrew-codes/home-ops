#!/usr/bin/env bash
#
# Serves the remodel gallery the way visitors get it, through the remodel site's front Caddy
# with its shared navigation bar, and checks in headless Chrome that the bar covers nothing:
# the viewer's Close and Download original buttons work, the album area fills the space
# beside the sidebar, and a scrolled album keeps its title row and album list in view.
# The page alone looks right without the bar, so it is always tested behind it.
# It also changes the served files between two visits, as a deploy does, and checks that the
# second visit uses the new ones.
# Nothing outside a temp directory is touched; the real captures volume is never involved.
#
#   scripts/tests/remodel-gallery-layout.test.sh
#
# Requires python3, docker, curl, node and Chrome. When one of the last four is missing, the test
# is skipped, or fails when CI is nonempty. When the daemon is down, it is skipped.
# GALLERY_SITE names another copy of the page to test, such as an older version.

set -uo pipefail

TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOYMENTS="$(cd "$TESTS_DIR/../../deployments/production" && pwd)"
SITE="${GALLERY_SITE:-$DEPLOYMENTS/remodel-gallery/site}"
IMAGE="${CADDY_IMAGE:-caddy:2.11.9-alpine}"
. "$TESTS_DIR/../../packages/test-leftovers/leftovers.sh"
WORK="$(mktemp -d "$TMPDIR/tmp.XXXXXXXX")"
NAME="gallery-layout-test-$$"

skip() { echo "SKIP  remodel-gallery-layout tests: $1"; exit 0; }
missing() {
  # GitHub's runners set CI. A skip there would hide in a passing check, and nothing else tests the layout.
  if [ -n "${CI:-}" ]; then
    echo "FAIL  remodel-gallery-layout tests: $1 is not installed" >&2
    exit 1
  fi
  skip "$1 is not installed"
}
for t in docker curl node; do
  command -v "$t" >/dev/null 2>&1 || missing "$t"
done
CHROME="${CHROME_PATH:-$(command -v google-chrome || command -v chromium || true)}"
[ -n "$CHROME" ] || [ ! -x "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" ] ||
  CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
[ -n "$CHROME" ] || missing Chrome
docker info >/dev/null 2>&1 || skip "docker daemon is not running"

# The files are not real images: the tiles and the viewer keep their size without them.
CAP="$WORK/captures"
mkdir -p "$CAP/Game room" "$CAP/Long"
printf 'x' >"$CAP/Game room/photo.jpg"
printf '%s' '{"title":"Tour","iframe":"https://test.cloudflarestream.com/v/iframe","thumbnail":"https://test.cloudflarestream.com/v/thumbnail.jpg"}' \
  >"$CAP/Game room/tour.stream.json"
for i in $(seq 1 60); do printf 'x' >"$CAP/Long/$i.jpg"; done
# The front Caddy serves its whole root, so it gets the published files only, as in the cluster.
mkdir "$WORK/front"
cp "$DEPLOYMENTS/remodel/index.html" "$DEPLOYMENTS/remodel/nav.js" "$DEPLOYMENTS/remodel/nav.css" "$WORK/front/"
cp -R "$SITE" "$WORK/gallery"
chmod -R a+rX "$WORK"

# The front Caddyfile reaches the gallery by its Service name, remodel-gallery.
serve() {
  docker network create "$NAME" >/dev/null &&
    docker run -d --rm --name "$NAME-gallery" --network "$NAME" --network-alias remodel-gallery \
      -v "$DEPLOYMENTS/remodel-gallery/Caddyfile:/etc/caddy/Caddyfile:ro" -v "$WORK/gallery:/srv/site:ro" -v "$CAP:/captures:ro" \
      "$IMAGE" >/dev/null &&
    docker run -d --rm --name "$NAME-front" --network "$NAME" -p 127.0.0.1::80 \
      -v "$DEPLOYMENTS/remodel/Caddyfile:/etc/caddy/Caddyfile:ro" -v "$WORK/front:/srv:ro" \
      "$IMAGE" >/dev/null
}
serve || { echo "could not start caddy"; exit 1; }
PORT="$(docker port "$NAME-front" 80/tcp | sed 's/.*://')"
URL="http://127.0.0.1:$PORT/"
for _ in $(seq 1 50); do curl -fs "${URL}gallery/" >/dev/null 2>&1 && break; sleep 0.2; done

node "$TESTS_DIR/remodel-gallery-layout.mjs" "$CHROME" "$URL" "$WORK/front" "$WORK/gallery"
