"""Stands in for gnome-keyring and loses, on every connection, the race that the real one rarely loses.

The first ReadAlias on a connection is answered "/", the later ones with the default keyring, which
is open. Runs inside the test container (unlock-scenario.py) as the user whose session bus it is,
while the real daemon is stopped, and prints "ready" once it owns the service's name.
"""
from gi.repository import Gio, GLib

ROOT = "/org/freedesktop/secrets"
RING = f"{ROOT}/collection/Default_5fKeyring"
service, collection = Gio.DBusNodeInfo.new_for_xml("""<node>
  <interface name="org.freedesktop.Secret.Service">
    <method name="ReadAlias"><arg type="s" direction="in"/><arg type="o" direction="out"/></method>
  </interface>
  <interface name="org.freedesktop.Secret.Collection">
    <property name="Locked" type="b" access="read"/>
  </interface>
</node>""").interfaces
recorded = set()


def read_alias(_bus, sender, _path, _interface, _method, _arguments, invocation):
    invocation.return_value(GLib.Variant("(o)", (RING if sender in recorded else "/",)))
    recorded.add(sender)


bus = Gio.bus_get_sync(Gio.BusType.SESSION)
bus.register_object(ROOT, service, read_alias, None, None)
bus.register_object(RING, collection, None, lambda *_: GLib.Variant("b", False), None)
owned = bus.call_sync("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "RequestName",
                      GLib.Variant("(su)", ("org.freedesktop.secrets", 0)), None, 0, 20000, None).unpack()[0]
assert owned == 1, f"the bus answered RequestName with {owned}"
print("ready", flush=True)
GLib.MainLoop().run()
