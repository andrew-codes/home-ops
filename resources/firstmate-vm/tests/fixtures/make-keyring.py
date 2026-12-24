"""Makes a password-protected keyring the default one and leaves it locked, without a prompt.

Runs inside the test containers as the user whose session bus it is. The label is argv[1], the
password comes on standard input. Used by unlock-scenario.py and gcx-scenario.py.
"""
import sys
from gi.repository import Gio, GLib
bus = Gio.bus_get_sync(Gio.BusType.SESSION)
def call(path, interface, method, args):
    return bus.call_sync("org.freedesktop.secrets", path, interface, method, args, None, 0, 20000, None).unpack()
service, own = "org.freedesktop.Secret.Service", "org.gnome.keyring.InternalUnsupportedGuiltRiddenInterface"
root = "/org/freedesktop/secrets"
# gnome-keyring can serve a connection's first call before it has recorded the caller, and it dies
# when that call is OpenSession (https://gitlab.gnome.org/GNOME/gnome-keyring/-/issues/206).
call(root, service, "ReadAlias", GLib.Variant("(s)", ("default",)))
session = call(root, service, "OpenSession", GLib.Variant("(sv)", ("plain", GLib.Variant("s", ""))))[1]
ring = call(root, own, "CreateWithMasterPassword", GLib.Variant("(a{sv}(oayays))", (
    {"org.freedesktop.Secret.Collection.Label": GLib.Variant("s", sys.argv[1])},
    (session, b"", sys.stdin.buffer.read(), "text/plain"))))[0]
call(root, service, "SetAlias", GLib.Variant("(so)", ("default", ring)))
call(root, service, "Lock", GLib.Variant("(ao)", ([ring],)))
