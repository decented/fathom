//! The shell's own D-Bus connections (the notification service, the tray's watcher check, the wait for a tray at login). Every call on one gives up after `CALL_TIMEOUT`, so a service that was
//! stopped (it holds its name, takes the call and never answers) cannot hang the 30-second poll, a status call from Settings, or the close of the window. The timeout covers a method call; the
//! connection's first handshake with the bus daemon itself has none, so a bus daemon that is stopped (a broken session) is not covered by it; the close of the window is bounded as a whole instead (`handover::Watchdog`).
//! The keychain's connection belongs to its own crate and the single-instance plugin's to the plugin; they are not made here.
use std::time::Duration;

use zbus::blocking::{connection::Builder, Connection};

/// How long a method call waits for its answer. A notification service answers at once; three seconds is far past any healthy one and short enough for Settings and the close.
pub const CALL_TIMEOUT: Duration = Duration::from_secs(3);

/// The person's session bus, or the one at `address` (a private bus in a test), with the call timeout.
pub fn connect(address: Option<&str>) -> zbus::Result<Connection> {
    let builder = match address { Some(address) => Builder::address(address)?, None => Builder::session()? };
    builder.method_timeout(CALL_TIMEOUT).build()
}
