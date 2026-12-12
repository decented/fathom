#!/usr/bin/env python3
"""Stand-in desktop services for the desktop reminders smoke run (scripts/desktop-reminders-smoke.mjs). They run on the PRIVATE session bus the smoke starts with dbus-run-session, never on a person's own bus.

  desktop-reminders-standins.py serve --log FILE [--notifications] [--watcher]
      --notifications  org.freedesktop.Notifications: GetServerInformation, GetCapabilities, Notify (answers 1, 2, 3, ...), CloseNotification, and a test-only interface org.fathom.test.Control
                       with Click(u id), which emits ActionInvoked(id, "default") the way a clicked notification does.
      --watcher        org.kde.StatusNotifierWatcher: RegisterStatusNotifierItem, RegisteredStatusNotifierItems, IsStatusNotifierHostRegistered, ProtocolVersion; an item goes when its bus name does.
      Every event is one JSON line in FILE: {"ev":"notify-begin"} (a call arrived; it is answered after FATHOM_STANDIN_SLOW_NOTIFY seconds, default 0), {"ev":"notify",...}, {"ev":"click","id":N} (a Click was emitted), {"ev":"register","item":...}, {"ev":"gone","item":...}.
  desktop-reminders-standins.py menu LABEL
      Finds the first registered tray item's menu (com.canonical.dbusmenu), and sends "clicked" to the entry whose label is LABEL; prints the item's service.
  desktop-reminders-standins.py labels
      Prints the labels of the first registered tray item's menu as a JSON list.
  desktop-reminders-standins.py status
      Prints the Status property (Active, Passive) of the first registered tray item.
  desktop-reminders-standins.py click ID
      Clicks notification ID on the stand-in notification service (org.fathom.test.Control.Click).
  desktop-reminders-standins.py items
      Prints the watcher's RegisteredStatusNotifierItems, one per line.
"""
import json
import os
import sys
import time

import dbus
import dbus.mainloop.glib
import dbus.service
from gi.repository import GLib

NOTIFICATIONS = 'org.freedesktop.Notifications'
WATCHER = 'org.kde.StatusNotifierWatcher'


def append(log, record):
    with open(log, 'a') as f:
        f.write(json.dumps(record) + '\n')


class Notifications(dbus.service.Object):
    def __init__(self, bus, log):
        super().__init__(bus, '/org/freedesktop/Notifications')
        self.log, self.last = log, 0

    @dbus.service.method(NOTIFICATIONS, out_signature='ssss')
    def GetServerInformation(self):
        return 'fathom-standin', 'test', '1', '1.2'

    @dbus.service.method(NOTIFICATIONS, out_signature='as')
    def GetCapabilities(self):
        return ['actions', 'body']

    @dbus.service.method(NOTIFICATIONS, in_signature='susssasa{sv}i', out_signature='u', async_callbacks=('reply', 'error'))
    def Notify(self, app, replaces, icon, summary, body, actions, hints, timeout, reply, error):
        # FATHOM_STANDIN_SLOW_NOTIFY (seconds): a notification service that is slow to answer, so a poll holds the reminders for as long as it likes. The answer is sent later by the main loop, which is not
        # blocked meanwhile: a Click that arrives while the post is waiting is emitted at once, the way a real notification server (it answers other calls while one notification is being shown) would.
        append(self.log, {'ev': 'notify-begin'})
        delay = float(os.environ.get('FATHOM_STANDIN_SLOW_NOTIFY', '0'))

        def answer():
            self.last += 1
            append(self.log, {'ev': 'notify', 'id': self.last, 'app': str(app), 'summary': str(summary), 'body': str(body), 'actions': [str(a) for a in actions], 'timeout': int(timeout)})
            reply(dbus.UInt32(self.last))
            return False
        if delay > 0:
            GLib.timeout_add(int(delay * 1000), answer)
        else:
            answer()

    @dbus.service.method(NOTIFICATIONS, in_signature='u')
    def CloseNotification(self, nid):
        pass

    @dbus.service.signal(NOTIFICATIONS, signature='us')
    def ActionInvoked(self, nid, action):
        pass

    @dbus.service.method('org.fathom.test.Control', in_signature='u')
    def Click(self, nid):
        self.ActionInvoked(dbus.UInt32(nid), 'default')
        append(self.log, {'ev': 'click', 'id': int(nid)})


class Watcher(dbus.service.Object):
    def __init__(self, bus, log):
        super().__init__(bus, '/StatusNotifierWatcher')
        self.bus, self.log, self.items = bus, log, []
        bus.add_signal_receiver(self.owner_changed, 'NameOwnerChanged', 'org.freedesktop.DBus', 'org.freedesktop.DBus', '/org/freedesktop/DBus')

    def owner_changed(self, name, old, new):
        if new:
            return
        for item in [i for i in self.items if i.split('/', 1)[0] in (name, old)]:
            self.items.remove(item)
            append(self.log, {'ev': 'gone', 'item': item})
            self.StatusNotifierItemUnregistered(item)

    @dbus.service.method(WATCHER, in_signature='s', sender_keyword='sender')
    def RegisterStatusNotifierItem(self, service, sender=None):
        # An item gives its object path (libappindicator) or its bus name; the watcher keeps "<bus name><path>".
        item = f'{sender}{service}' if str(service).startswith('/') else str(service)
        if item not in self.items:
            self.items.append(item)
        append(self.log, {'ev': 'register', 'item': item, 'sender': str(sender)})
        self.StatusNotifierItemRegistered(item)

    @dbus.service.signal(WATCHER, signature='s')
    def StatusNotifierItemRegistered(self, item):
        pass

    @dbus.service.signal(WATCHER, signature='s')
    def StatusNotifierItemUnregistered(self, item):
        pass

    @dbus.service.method('org.freedesktop.DBus.Properties', in_signature='ss', out_signature='v')
    def Get(self, interface, prop):
        return self.GetAll(interface)[prop]

    @dbus.service.method('org.freedesktop.DBus.Properties', in_signature='s', out_signature='a{sv}')
    def GetAll(self, interface):
        return {'RegisteredStatusNotifierItems': dbus.Array(self.items, signature='s'), 'IsStatusNotifierHostRegistered': dbus.Boolean(True), 'ProtocolVersion': dbus.Int32(0)}


def serve(args):
    log = args[args.index('--log') + 1]
    open(log, 'a').close()
    bus = dbus.SessionBus()
    held = []
    if '--notifications' in args:
        held.append(Notifications(bus, log))
        held.append(dbus.service.BusName(NOTIFICATIONS, bus))
    if '--watcher' in args:
        held.append(Watcher(bus, log))
        held.append(dbus.service.BusName(WATCHER, bus))
    print('ready', flush=True)
    GLib.MainLoop().run()


def items(bus):
    watcher = bus.get_object(WATCHER, '/StatusNotifierWatcher')
    return [str(i) for i in watcher.Get(WATCHER, 'RegisteredStatusNotifierItems', dbus_interface='org.freedesktop.DBus.Properties')]


def labels(layout):
    """(id, label) of every entry in a dbusmenu layout (id, properties, children)."""
    nid, props, children = layout
    found = [(int(nid), str(props.get('label', '')))]
    for child in children:
        found += labels(child)
    return found


def first_menu(bus):
    item = items(bus)[0]
    service, path = item.split('/', 1)[0], '/' + item.split('/', 1)[1] if '/' in item else '/StatusNotifierItem'
    root = bus.get_object(service, path)
    menu_path = str(root.Get('org.kde.StatusNotifierItem', 'Menu', dbus_interface='org.freedesktop.DBus.Properties'))
    proxy = bus.get_object(service, menu_path)
    _, layout = proxy.GetLayout(0, -1, dbus.Array([], signature='s'), dbus_interface='com.canonical.dbusmenu')
    return service, proxy, layout


def item_status():
    bus = dbus.SessionBus()
    item = items(bus)[0]
    service, path = item.split('/', 1)[0], '/' + item.split('/', 1)[1]
    root = bus.get_object(service, path)
    print(str(root.Get('org.kde.StatusNotifierItem', 'Status', dbus_interface='org.freedesktop.DBus.Properties')))
    return 0


def menu_labels():
    _, _, layout = first_menu(dbus.SessionBus())
    print(json.dumps([text.replace('_', '') for _, text in labels(layout) if text]))
    return 0


def click(nid):
    bus = dbus.SessionBus()
    bus.get_object(NOTIFICATIONS, '/org/freedesktop/Notifications').Click(dbus.UInt32(int(nid)), dbus_interface='org.fathom.test.Control')
    return 0


def menu(label):
    bus = dbus.SessionBus()
    service, proxy, layout = first_menu(bus)
    for nid, text in labels(layout):
        if text.replace('_', '') == label:
            proxy.Event(dbus.Int32(nid), 'clicked', dbus.Int32(0), dbus.UInt32(0), dbus_interface='com.canonical.dbusmenu')
            print(service)
            return 0
    print('no entry labelled ' + label + ': ' + json.dumps(labels(layout)), file=sys.stderr)
    return 1


if __name__ == '__main__':
    dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
    command = sys.argv[1] if len(sys.argv) > 1 else ''
    if command == 'serve':
        serve(sys.argv[2:])
    elif command == 'menu':
        sys.exit(menu(sys.argv[2]))
    elif command == 'status':
        sys.exit(item_status())
    elif command == 'labels':
        sys.exit(menu_labels())
    elif command == 'click':
        sys.exit(click(sys.argv[2]))
    elif command == 'items':
        print('\n'.join(items(dbus.SessionBus())))
    else:
        print(__doc__)
        sys.exit(2)
