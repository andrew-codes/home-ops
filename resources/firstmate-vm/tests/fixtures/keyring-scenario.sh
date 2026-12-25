#!/bin/bash
# Runs inside the Ubuntu 24.04 test container (tests/test_keyring_credential.py).
#   $1 keyring state: unlocked, locked (a fresh daemon over the stored, password-protected
#      keyring, as after a restart, with a display for the unlock prompt), missing (no item),
#      race (unlocked, but the first search gets the error gnome-keyring gives a caller it has
#      not recorded yet) or no-bus (unlocked, but no session bus answers)
#   $2 what to run: helper (the credential helper alone) or kubectl (`kubectl auth whoami`
#      with the README's kubeconfig against a stand-in API server)
set -eu
# The display comes before the bus: gnome-keyring-daemon and gcr-prompter are started by the
# bus and take its environment, so only a DISPLAY set here lets an unlock prompt appear.
Xvfb :99 >/dev/null 2>&1 &
export DISPLAY=:99
for _ in $(seq 50); do [ -S /tmp/.X11-unix/X99 ] && break; sleep 0.2; done
[ -S /tmp/.X11-unix/X99 ] || { echo "Xvfb did not start" >&2; exit 1; }
# shellcheck disable=SC2016  # the inner script is expanded by the inner bash
exec dbus-run-session -- bash -c '
  set -eu
  state=$0 target=$1
  printf %s "throwaway-keyring-password" | gnome-keyring-daemon --unlock --components=secrets >/dev/null
  # Wait for the daemon started by --unlock to own the Secret Service name. NameHasOwner starts
  # nothing; a call to the service itself would make the bus start a second daemon if the first
  # had not claimed the name yet, and with a display that one shows an unlock prompt.
  owned=
  for _ in $(seq 50); do
    owned=$(timeout 10 gdbus call --session --dest org.freedesktop.DBus --object-path /org/freedesktop/DBus \
      --method org.freedesktop.DBus.NameHasOwner org.freedesktop.secrets 2>/dev/null) || owned=
    [ "$owned" = "(true,)" ] && break
    sleep 0.2
  done
  [ "$owned" = "(true,)" ] || { echo "the Secret Service never appeared on the bus" >&2; exit 1; }
  token=test-token-0123456789
  if [ "$state" != missing ]; then
    printf %s "$token" |
      timeout 10 secret-tool store --label="Kubernetes home-ops firstmate" service kubernetes cluster home-ops user firstmate ||
      { echo "setup: storing the token failed or waited for a prompt" >&2; exit 1; }
  fi
  if [ "$state" = locked ]; then
    # Restart: stop the daemon (the login keyring file stays) and let the next request start a
    # new one, which has no password and so leaves the keyring locked. With the display set, a
    # lookup that asks to unlock would show a prompt nobody answers.
    pkill -x gnome-keyring-d
    while pgrep -x gnome-keyring-d >/dev/null; do sleep 0.1; done
  fi
  if [ "$state" = race ]; then
    # The real daemon loses this race too rarely for a test. Only the first call is answered here.
    cat >/usr/local/bin/gdbus <<"EOF"
#!/bin/sh
if mkdir /tmp/first-search 2>/dev/null; then
  echo "Error: GDBus.Error:org.freedesktop.DBus.Error.UnknownMethod: Method SearchItems is not implemented on interface org.freedesktop.Secret.Service" >&2
  exit 1
fi
exec /usr/bin/gdbus "$@"
EOF
    chmod +x /usr/local/bin/gdbus
  fi
  if [ "$state" = no-bus ]; then export DBUS_SESSION_BUS_ADDRESS=unix:path=/nowhere; fi
  start=$(date +%s.%N)
  set +e
  if [ "$target" = kubectl ]; then
    printf %s "$token" >/tmp/expected-token
    openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=fake-apiserver -addext "subjectAltName=IP:127.0.0.1" \
      -keyout /tmp/key.pem -out /tmp/cert.pem 2>/dev/null
    python3 /fake-apiserver.py 6443 /tmp/cert.pem /tmp/key.pem /tmp/expected-token &
    for _ in $(seq 50); do (exec 3<>/dev/tcp/127.0.0.1/6443) 2>/dev/null && break; sleep 0.2; done
    export SERVER=https://127.0.0.1:6443 CA=$(base64 -w0 /tmp/cert.pem)
    mkdir -p /root/.kube
    sed -e "s|\$SERVER|$SERVER|" -e "s|\$CA|$CA|" /kubeconfig.template >/root/.kube/config
    chmod 600 /root/.kube/config
    kubectl auth whoami >/tmp/stdout 2>/tmp/stderr
  else
    /usr/local/bin/kubectl-keyring-credential >/tmp/stdout 2>/tmp/stderr
  fi
  status=$?
  set -e
  end=$(date +%s.%N)
  [ "$state" != race ] || [ -d /tmp/first-search ] || { echo "the helper never ran the stand-in gdbus" >&2; exit 1; }
  printf "status=%s\nseconds=%s\n" "$status" "$(echo "$end - $start" | bc)"
  printf "stdout<<\n%s\nstdout>>\nstderr<<\n%s\nstderr>>\n" "$(cat /tmp/stdout)" "$(cat /tmp/stderr)"
' "$@"
