import { timestampsKey } from '../../app/device-db';
import type { ProfileSession } from '../../app/runtime';
import type { Stamper } from '../../app/stamp';
import { cryptoRng, systemClock } from '../../core/ports';
import { shell } from '../shell/shell.svelte';
import type { MessageId } from '../t';

// The page's host for timestamp submission (M7 finish, D1/D6): one stamping service for the open adult profile, started while the profile is open and
// stopped when it closes (no background work). A child-role profile has none. Nothing loads the service or its network code until the setting is on.

class StampHost {
  on = $state(false);
  ready = $state(false);
  busy = $state(false);
  waiting = $state(0);
  problem = $state<MessageId | null>(null);
  private session: ProfileSession | null = null;
  private stamper: Stamper | null = null;
  private unwatch: (() => void) | null = null;

  /** Whether this profile can have the setting at all: adults and guardians, never a child. */
  get allowed(): boolean {
    return this.session !== null && this.session.profile.role !== 'child';
  }

  start(session: ProfileSession): void {
    this.stop();
    this.session = session;
    if (session.profile.role === 'child') {
      this.ready = true;
      return;
    }
    void this.look(session).then(() => { if (this.session === session) this.ready = true; });
    // Review minor 4: when this tab becomes the writer (the tab that turned it on has closed), stamping goes on from here instead of pausing until the
    // profile is opened again: a tab that opened while the setting was off reads it again, and one that already has a service runs it.
    let readOnly = session.state().readOnly;
    this.unwatch = session.subscribe((state) => {
      const became = readOnly && !state.readOnly;
      readOnly = state.readOnly;
      if (!became || this.session !== session) return;
      // A service made while read-only did nothing and set no timer: it runs now. Without one, the setting is read again.
      if (this.stamper) void this.stamper.run();
      else void this.look(session);
    });
  }

  /** Reads the setting, and starts the service when it is on. */
  private async look(session: ProfileSession): Promise<void> {
    try {
      const raw = await shell.setting(timestampsKey(session.profile.id));
      if (this.session !== session) return;
      if (raw !== null) await this.service(session);
      await this.refresh();
    } catch {
      // Unreadable now: the setting is read again when the profile next opens or this tab next becomes the writer.
    }
  }

  stop(): void {
    this.unwatch?.();
    this.unwatch = null;
    this.stamper?.stop();
    this.stamper = null;
    this.session = null;
    this.on = false;
    this.ready = false;
    this.busy = false;
    this.waiting = 0;
    this.problem = null;
  }

  private async service(session: ProfileSession): Promise<Stamper | null> {
    if (this.stamper) return this.stamper;
    const [{ createStamper, sessionView }, { calendarFetch }] = await Promise.all([import('../../app/stamp'), import('../../platform/browser/calendar-fetch')]);
    if (this.session !== session || session.closed) return null;
    const hosted = () => shell.snap.profiles.filter((p) => p.role === 'child').map((p) => ({ person: p.person, device: p.device }));
    this.stamper ??= createStamper(session.profile, sessionView(session, hosted, cryptoRng), {
      settings: shell,
      fetch: calendarFetch(window.fetch.bind(window)),
      clock: systemClock,
      rng: cryptoRng,
      timers: { schedule: (ms, fn) => shell.after(ms, fn) },
    });
    return this.stamper;
  }

  async refresh(): Promise<void> {
    const s = this.stamper;
    if (!s) {
      this.on = false;
      this.waiting = 0;
      return;
    }
    const [on, waiting] = await Promise.all([s.isOn(), s.waiting()]);
    if (this.stamper === s) {
      this.on = on;
      this.waiting = waiting;
    }
  }

  async set(on: boolean): Promise<void> {
    const session = this.session;
    if (!session || !this.allowed || this.busy) return;
    this.busy = true;
    this.problem = null;
    try {
      const s = await this.service(session);
      if (!s) return;
      if (on) await s.enable();
      else await s.disable();
      await this.refresh();
    } catch {
      if (this.session === session) this.problem = 'settings.timestamps.problem';
    } finally {
      if (this.session === session) this.busy = false;
    }
  }
}

export const stampHost = new StampHost();
