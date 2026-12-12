import {
  addFollow, dueForRead, projectCommunity, readCacheFile, readCommunities, recordFailure, recordRead, setLayer, setShare, stopFollowing,
  type CommunityState, type CommunityView, type Follow, type FollowResult, type PrivateFollow, type ShareRule,
} from '../../../app/communities';
import type { DeviceDb } from '../../../app/device-db';
import {
  addPrivateFollow, chooseLive, forgetPrivateKeys, projectPrivate, readHeldKeysKnown, recordPrivateRead, type PcalKeyPort, type PrivateFollowResult,
} from '../../../app/private-calendars';
import type { CommunityLink } from '../../../core/calendar/community-link';
import type { PcalLink } from '../../../core/calendar/pcal-link';
import { t } from '../../t';
import type { CommunityRead, CommunitySource, PrivateSource } from './read-community';
import { communityRows, followWalkAllowance, privateLayer, type CommunityRow, type TooLongSeries } from './rows';
import type { SharePort } from './share-port';
import type { ShareFailure, StopChoice } from './share-run';
import type { SharePlan, WaitingItem } from './share';

// The followed community calendars of the open profile, for the Calendar screen and Settings (spec 09 §13, 14 §10). It is the only thing that starts a community
// read, and it starts one only for an adult's or guardian's profile, only for a layer that is on or a calendar shared with children (C.3), and only when asked: once when the Calendar screen opens (for those
// that are due, decided once, never by an effect), when a calendar is newly followed, and on Refresh. After a complete read of a shared calendar it makes the copies for the children (share-run.ts). A read ends when the layer is switched off,
// the calendar is stopped, or the screen is left (`close`), and an end we caused is never recorded as a failed read.

type Settings = Pick<DeviceDb, 'setting' | 'putSetting'>;
type Role = 'adult' | 'guardian' | 'child';

export interface CommunityHostOptions {
  db: Settings;
  profileId: string;
  role: Role;
  /** Seconds since the epoch. */
  now?: () => number;
  /** The one-shot read. Defaults to the worker-backed `readCommunity`, loaded when the first read starts. */
  read?: (source: CommunitySource, signal: AbortSignal) => Promise<CommunityRead>;
  /** How long a read may take before the page gives up on it (the worker's own deadline is 15 s). */
  timeoutMs?: number;
  /** The session's sealed meta for private calendars' read keys (spec 09 B.8; `sessionKeys` in session-keys.ts). Without it a private follow can be neither added nor opened. */
  keys?: PcalKeyPort;
  /** The one-shot private read. Defaults to the worker-backed `readPrivateCalendar`. */
  readPrivate?: (source: PrivateSource, signal: AbortSignal, chooseLive: (metas: unknown[]) => string[] | null) => Promise<CommunityRead>;
  /** The open profile's family calendar, for sharing a followed calendar with children (C.1 to C.4). Absent or null: nothing is copied. */
  port?: () => SharePort | null;
  /** A test seam: the audience of a rule's children (`shareAudience` by default). */
  audience?: import('./share-run').ShareContext['audience'];
}

const READ_TIMEOUT_MS = 20_000;

export class CommunityHost {
  /** The saved follows, as they are now. */
  follows = $state.raw<readonly Follow[]>([]);
  /** The saved copy links, for "Already copied" and the change notice. */
  state = $state.raw<CommunityState>({ follows: [], copies: [] });
  /** What each calendar's last good events say. */
  views = $state.raw<Readonly<Record<string, CommunityView | undefined>>>({});
  /** The follows being read right now. */
  reading = $state.raw<ReadonlySet<string>>(new Set());
  /** Saved follows and cache have been read. */
  ready = $state(false);
  /** What to do about each shared follow's events (C.4): the waiting list, "Already shared", the cap. Filled by `refreshPlans`. */
  plans = $state.raw<Readonly<Record<string, SharePlan | undefined>>>({});
  /** Why the last attempt to copy for a follow did not finish. */
  shareProblems = $state.raw<Readonly<Record<string, ShareFailure | undefined>>>({});

  readonly #options: CommunityHostOptions;
  readonly #controllers = new Map<string, AbortController>();
  readonly #ours = new WeakSet<AbortController>();
  /** Layers switched off whose saved state has not caught up yet: they count as off at once, so nothing reads them in between. */
  readonly #off = new Set<string>();
  readonly #sharing = new Set<string>();
  #closed = false;

  constructor(options: CommunityHostOptions) {
    this.#options = options;
  }

  get #allowed(): boolean {
    return this.#options.role !== 'child';
  }
  #now = (): number => (this.#options.now ?? (() => Math.floor(Date.now() / 1000)))();

  /** Reads the saved follows and their cache from this device. No network. A child's profile has none. */
  async load(): Promise<void> {
    if (!this.#allowed) { this.ready = true; return; }
    await this.#reload();
    if (!this.#closed) this.ready = true;
  }

  /** Reads, once, each layer that is on, or shared with children, and due: the Calendar screen does this when it opens, and nothing else does. */
  async readDue(): Promise<void> {
    if (!this.#allowed || this.#closed) return;
    await Promise.all(this.follows.filter((f) => this.#reads(f.id) && dueForRead(f, this.#now())).map((f) => this.#read(f)));
  }

  /** What the Calendar screen does on opening: the saved follows and their share plans, then the layers that are due. The plans are worked out here too, since the screen's own
   * call can run before the follows are loaded and, with no later snapshot change and no read due, would leave the waiting count unshown. */
  async open(): Promise<void> {
    await this.load();
    await this.refreshPlans();
    await this.readDue();
  }

  /** Refresh: every layer that is on, and every calendar shared with children, is read now. */
  async refresh(): Promise<void> {
    if (!this.#allowed || this.#closed) return;
    await Promise.all(this.follows.filter((f) => this.#reads(f.id)).map((f) => this.#read(f)));
  }

  /** Switch a layer on or off. Off ends any read of it first. Switching on reads nothing: the layer shows what the device kept, and the next opening of Calendar or Refresh reads it. */
  async setOn(id: string, on: boolean): Promise<void> {
    if (!this.#allowed || this.#closed) return;
    if (!on) { this.#off.add(id); this.#end(id); } else this.#off.delete(id);
    try {
      await setLayer(this.#options.db, this.#options.profileId, id, on);
      await this.#reload();
    } finally {
      if (!on) this.#off.delete(id);
    }
  }

  /** Follow a private calendar by its code (spec 09 B.8): its key is sealed in the profile, the layer starts on, and it is read once. A higher `n` for a calendar already followed updates it and reads it again. */
  async followCode(link: PcalLink): Promise<PrivateFollowResult | undefined> {
    if (!this.#allowed || this.#closed || !this.#options.keys) return undefined;
    const result = await addPrivateFollow(this.#options.db, this.#options.profileId, link, this.#now(), this.#options.keys);
    await this.#reload();
    if (result.ok && (result.added || result.updated) && !this.#closed) {
      const follow = this.follows.find((f) => f.id === result.follow.id);
      if (follow) await this.#read(follow);
    }
    return result;
  }

  /** Follow the calendar a link names: the layer starts on, and it is read once. */
  async follow(link: CommunityLink): Promise<FollowResult | undefined> {
    if (!this.#allowed || this.#closed) return undefined;
    const result = await addFollow(this.#options.db, this.#options.profileId, link, this.#now());
    await this.#reload();
    if (result.ok && result.added && !this.#closed) {
      const follow = this.follows.find((f) => f.id === result.follow.id);
      if (follow) await this.#read(follow);
    }
    return result;
  }

  /** Share a follow with children, or change how (a `null` rule stops it; see `stopShare`). The copies for what the last complete read kept are made at once. */
  async setShare(id: string, rule: ShareRule | null): Promise<boolean> {
    if (!this.#allowed || this.#closed) return false;
    const ok = await setShare(this.#options.db, this.#options.profileId, id, rule);
    await this.#reload();
    if (ok && rule) await this.#runShare(id);
    await this.refreshPlans();
    return ok;
  }

  /** What the share runner needs, or null when it cannot run here (a child's profile, no open family, a host that has been closed). */
  #context(): import('./share-run').ShareContext | null {
    const port = this.#allowed && !this.#closed ? this.#options.port?.() : null;
    return port ? { port, db: this.#options.db, profileId: this.#options.profileId, now: this.#now, ...(this.#options.audience ? { audience: this.#options.audience } : {}) } : null;
  }

  /** The copies for the children of every shared follow (C.3), from what the last complete read kept. Safe to call often: it does nothing when there is nothing to do, nothing while edits are held, and nothing for a follow whose last read was not complete. */
  async runShares(): Promise<void> {
    if (this.#closed) return;
    for (const follow of this.follows) if (follow.share) await this.#runShare(follow.id);
    await this.refreshPlans();
  }

  async #runShare(id: string): Promise<void> {
    const context = this.#context(), follow = this.follows.find((f) => f.id === id);
    if (!context || !follow?.share || follow.failed || follow.readAt === null || this.#sharing.has(id)) return;
    this.#sharing.add(id);
    try {
      const { runShare } = await import('./share-run');
      const result = await runShare(context, follow, this.views[id]);
      this.#problem(id, result.ok ? undefined : result.reason);
      if (result.ok && result.done === 0) return;
    } catch { this.#problem(id, 'refused'); } finally { this.#sharing.delete(id); }
    if (!this.#closed) await this.#reload();
  }

  #problem(id: string, reason: ShareFailure | undefined): void {
    if (this.shareProblems[id] === reason) return;
    const next = { ...this.shareProblems };
    if (reason) next[id] = reason; else delete next[id];
    this.shareProblems = next;
  }

  /** Works out each shared follow's plan from what this device holds, for the screens to show. Reads nothing from the network. */
  async refreshPlans(): Promise<void> {
    const context = this.#context();
    const shared = this.follows.filter((f) => f.share);
    if (!context || shared.length === 0) { if (Object.keys(this.plans).length > 0) this.plans = {}; return; }
    const { sharePlan } = await import('./share-run');
    const next: Record<string, SharePlan | undefined> = {};
    for (const follow of shared) next[follow.id] = sharePlan(context.port, follow, this.views[follow.id], this.state.copies, this.#now());
    if (!this.#closed) this.plans = next;
  }

  /** "Share with the children" or "Update the children's copy" on one waiting event. */
  async shareItem(id: string, item: WaitingItem): Promise<ShareFailure | null> {
    const context = this.#context(), follow = this.follows.find((f) => f.id === id);
    if (!context || !follow?.share || this.#sharing.has(id)) return 'no-snapshot';
    this.#sharing.add(id);
    try {
      const { shareWaiting } = await import('./share-run');
      const result = await shareWaiting(context, follow, this.views[id], item);
      this.#problem(id, result.ok ? undefined : result.reason);
      return result.ok ? null : result.reason;
    } catch { return 'refused'; } finally { this.#sharing.delete(id); await this.#reload(); await this.refreshPlans(); }
  }

  /** "Skip": the event is not offered again until its content changes. */
  async skipItem(id: string, item: WaitingItem): Promise<void> {
    const context = this.#context(), follow = this.follows.find((f) => f.id === id);
    if (!context || !follow?.share) return;
    const { skipWaiting } = await import('./share-run');
    await skipWaiting(context, follow, item);
    await this.#reload();
    await this.refreshPlans();
  }

  /** Stop sharing a follow with children: the rule is removed, and with "remove" the unedited copies of upcoming events go first. Returns why it could not finish, or null. */
  async stopShare(id: string, choice: StopChoice): Promise<ShareFailure | null> {
    const context = this.#context(), follow = this.follows.find((f) => f.id === id);
    if (!follow?.share) return null;
    if (!context) { if (choice === 'keep') { await setShare(this.#options.db, this.#options.profileId, id, null); await this.#reload(); return null; } return 'no-snapshot'; }
    const { stopSharing } = await import('./share-run');
    const result = await stopSharing(context, follow, choice);
    await this.#reload();
    await this.refreshPlans();
    return result.ok ? null : result.reason;
  }

  /** Stop following. A follow shared with children runs "stop sharing" first, with the guardian's choice (default: remove the copies of upcoming events), and is not unfollowed if that cannot finish (C.4). Returns why, or null. */
  async stop(id: string, choice: StopChoice = 'remove'): Promise<ShareFailure | null> {
    if (!this.#allowed) return null;
    this.#end(id);
    // Stop sharing runs first (C.4, m-8): if it cannot finish, the follow and its key stay, so the children's copies can still be kept in step or removed later.
    if (this.follows.find((f) => f.id === id)?.share) {
      const failure = await this.stopShare(id, choice);
      if (failure) return failure;
    }
    // Then a private calendar's key: if it cannot be deleted now, the follow stays and the screen says it could not be saved.
    if (this.follows.find((f) => f.id === id)?.type === 'private') await forgetPrivateKeys(this.#options.keys, id);
    await stopFollowing(this.#options.db, this.#options.profileId, id);
    await this.#reload();
    await this.refreshPlans();
    return null;
  }

  /** The screen is left (or the profile changes): every read ends, and a read that finishes later is dropped. */
  close(): void {
    this.#closed = true;
    for (const id of [...this.#controllers.keys()]) this.#end(id);
  }

  /** The rows of the layers that are on, over `[from, to)` in the viewer's zone, and the private series too long to show there in full (said once each). Each private
   * calendar's series draw on its walk allowance for the session (`followWalkAllowance`). */
  layer(range: { from: string; to: string }, tz: string): { rows: CommunityRow[]; tooLong: TooLongSeries[] } {
    const rows: CommunityRow[] = [], tooLong: TooLongSeries[] = [];
    for (const f of this.follows) {
      if (!f.on) continue;
      if (f.type !== 'private') { rows.push(...communityRows(f, this.views[f.id]?.events ?? [], range, tz)); continue; }
      const drawn = privateLayer(f, this.views[f.id]?.events ?? [], range, tz, followWalkAllowance(f.id));
      rows.push(...drawn.rows);
      tooLong.push(...drawn.tooLong);
    }
    return { rows: rows.sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time) || a.key.localeCompare(b.key)), tooLong };
  }

  /** The rows of the layers that are on, over `[from, to)` in the viewer's zone. */
  rows(range: { from: string; to: string }, tz: string): CommunityRow[] {
    return this.layer(range, tz).rows;
  }

  /** Listed events the organiser's calendar names that someone else signed: the total over the layers that are on. */
  get leftOut(): number {
    return this.follows.filter((f) => f.on).reduce((total, f) => total + (this.views[f.id]?.calendar?.leftOut ?? 0), 0);
  }

  /** Listed entries of private calendars that could not be opened: the total over the layers that are on. */
  get unreadable(): number {
    return this.follows.filter((f) => f.on).reduce((total, f) => total + (this.views[f.id]?.private?.unreadable ?? 0), 0);
  }

  async #reload(): Promise<void> {
    const { db, profileId } = this.#options;
    const state = await readCommunities(db, profileId);
    const cache = await readCacheFile(db, profileId); // once for every follow: a private follow's cache can be large
    const views: Record<string, CommunityView | undefined> = {};
    for (const follow of state.follows) {
      if (follow.type === 'private') {
        const keys = await readHeldKeysKnown(this.#options.keys, follow.id);
        views[follow.id] = projectPrivate(follow, cache[follow.id] ?? [], keys ?? new Map(), undefined, keys !== null);
      } else {
        const view = projectCommunity(follow, cache[follow.id] ?? []);
        views[follow.id] = view.calendar ? view : undefined;
      }
    }
    if (this.#closed) return;
    this.state = state;
    // A private calendar is titled from its meta; until the first read the screens call it "Shared calendar".
    this.follows = state.follows.map((f) => (f.title ? f : { ...f, title: t('community.private.untitled') }));
    this.views = views;
  }

  /** The follow is read when asked: its layer is on now (as saved, unless it has just been switched off here), or it is shared with children, whatever its layer shows (C.3). */
  #reads(id: string): boolean {
    const follow = this.follows.find((f) => f.id === id);
    if (!follow) return false;
    return follow.share !== undefined || (!this.#off.has(id) && follow.on);
  }

  #end(id: string): void {
    const controller = this.#controllers.get(id);
    if (!controller) return;
    this.#ours.add(controller);
    controller.abort();
  }

  #mark(id: string, on: boolean): void {
    const next = new Set(this.reading);
    if (on) next.add(id); else next.delete(id);
    this.reading = next;
  }

  async #read(follow: Follow): Promise<void> {
    if (this.#closed || !this.#allowed || !this.#reads(follow.id) || this.#controllers.has(follow.id)) return;
    // A stopped private calendar is not asked again: stopped is final (spec 09 B.6, B.8).
    if (follow.type === 'private' && (follow.stopped || !this.#options.keys)) return;
    const controller = new AbortController();
    this.#controllers.set(follow.id, controller);
    this.#mark(follow.id, true);
    const timer = setTimeout(() => controller.abort(), this.#options.timeoutMs ?? READ_TIMEOUT_MS);
    const { db, profileId } = this.#options;
    let complete = false;
    try {
      if (follow.type === 'private') complete = await this.#readPrivate(follow, controller);
      else {
        const read = this.#options.read ?? (await import('./read-community')).readCommunity;
        // The worker is sent exactly the link's relays, publisher and identifier, nothing about the profile or the family.
        const result = await read({ relays: follow.relays, publisher: follow.publisher, identifier: follow.identifier }, controller.signal);
        if (this.#ours.has(controller) || this.#closed || !this.#reads(follow.id)) return;
        await recordRead(db, profileId, follow.id, result, this.#now());
        complete = result.relays.some((r) => r.outcome === 'eose');
      }
    } catch {
      if (this.#ours.has(controller) || this.#closed) return;
      await recordFailure(db, profileId, follow.id);
    } finally {
      clearTimeout(timer);
      if (this.#controllers.get(follow.id) === controller) this.#controllers.delete(follow.id);
      this.#mark(follow.id, false);
    }
    if (this.#closed || this.#ours.has(controller)) return;
    await this.#reload();
    // Copies for the children are made only after a complete read (at least one relay reached the end of stored events, C.3).
    if (complete) await this.#runShare(follow.id);
    await this.refreshPlans();
  }

  /** One private read: the worker gets the code's relays and the calendar pubkey only; the metas come back here, are opened with the held keys, and only the live list goes back. */
  async #readPrivate(follow: PrivateFollow, controller: AbortController): Promise<boolean> {
    const { db, profileId } = this.#options;
    const keys = await readHeldKeysKnown(this.#options.keys, follow.id);
    // With no key for the follow's code nothing could be opened, so no relay is asked: the layer says to paste the code again (B1-M1). Keys that cannot be looked at now read nothing either.
    if (!keys?.has(follow.n)) return false;
    const read = this.#options.readPrivate ?? (await import('./read-community')).readPrivateCalendar;
    const result = await read({ relays: follow.relays, pub: follow.pub }, controller.signal, (metas) => chooseLive(follow, metas, keys));
    if (this.#ours.has(controller) || this.#closed || !this.#reads(follow.id)) return false;
    await recordPrivateRead(db, profileId, follow.id, result, keys, this.#now());
    return result.relays.some((r) => r.outcome === 'eose');
  }
}
