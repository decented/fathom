import type { RestoreWait } from '../../app/restore-wait';
import { noStillTold } from '../profile/openable-profiles';
import {
  beginChildProfile,
  type BeginChildProfileResult,
  readChildProfileProgress,
  resetChildPin,
  type ResetPinResult,
  runChildProfile,
  unlistedChildProfile,
} from '../../app/child-profile';
import {
  beginRemoveChildProfile,
  type BeginRemoveResult,
  beginSetUpAgain,
  type SetUpAgainLoss,
  setUpAgainLoss,
  readRemoveChildProgress,
  runRemoveChildProfile,
} from '../../app/child-removal';
import { type PendingCut, pendingCuts, readSeenKids, readTell, removeChildDevice, type UnseenKid, unseenKids } from '../../app/child-devices';
import { askedAgain, beginRemoveDevice, type BeginRemoveDeviceResult, cancelRemoveDevice, DEVICE_REMOVAL_FLOW, type DeviceRemovalProgress, peekDeviceRemoval, type RemovalWait, removeUnread, runRemoveDevice, waitsUnnamed } from '../../app/device-removal';
import type { Confirm, Confirmation } from '../../app/confirm';
import { watchAfterRecovery } from '../../app/after-recovery';
import { restoreRecoverKey, restoreSeenKey, restoreTellKey } from '../../app/device-db';
import { devices } from '../../views';
import { clearFlow, readFamilyMaking, settingUpDevices } from '../../app/family-making';
import { type EditMemberInput, type MemberEditProgress, type BeginEditMemberResult, beginEditMember, readMemberEdit, runEditMember, cancelMemberEdit, MEMBER_EDIT_FLOW, type AddChildInput, type AddChildStatus, addChildStatus, beginAddChild, type BeginAddChildResult, cancelAddChild, settleAddNote, type CancelAddChildResult, type FamilyPorts, runAddChild } from '../../app/family';
import type { PendingOutcome, ProfileSession } from '../../app/runtime';
import type { SessionHost } from '../../app/runtime-ports';
import type { Waiting } from '../../app/scheduler';
import { shell } from '../shell/shell.svelte';
import { keepWithin, underWay } from '../shell/under-way';
import { childProfileKeyName } from '../../app/key-names';
import type { CodeFor } from './add-child-view';
import { childKeyView } from './child-keys';
import { isWrongPairing, pairedClientNpub, wrongPairingNpub } from './cancel-reminder';
import { beginStorageMode, type BeginStorageModeResult, cancelStorageMode, peekStorageMode, runStorageMode, runStorageSeed, STORAGE_MODE_FLOW, STORAGE_SEED_FLOW, type StorageModeInput, type StorageModeProgress } from '../../app/storage-mode';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { beginCalendarAudience, cancelCalendarAudience, CALENDAR_AUDIENCE_FLOW, readCalendarAudience, runCalendarAudience, type BeginCalendarAudienceResult, type CalendarAudienceProgress } from '../../app/calendar-audience';

// The family flows as Svelte state (spec 01 §5, 02 §4, 15 §3; plan Task 9 hand-off, Task 19). src/lib/app runs adding a child, making a child profile and
// removing one as resumable pending work of the open session; this holds what the screens need around it:
//   - the confirmation port (spec 01 §2): one dialog at a time naming the change, resolved false when declined, and dismissed when the session closes
//     (the flow reads an answer that comes with an aborted signal as "waiting", never as a decline, and asks again when the work resumes);
//   - the child-persona pairing address (shown as a QR, the way sign-in does);
//   - what is under way, read from the guardian's KeyStore (progress is sealed there), so a reload, a lock timeout or a second tab picks it up again.
// Pending work belongs to the session, so it is registered again on every open of a guardian's or adult's profile (`resume`). Mounted once, in the signed-in frame.

/** A confirmation on show: the dialog calls `settle` with the person's answer. */
export interface PendingConfirm {
  request: Confirmation;
  settle(ok: boolean): void;
}

export const addChildId = 'add-child';
/** The add-a-guardian flow's id (app/add-guardian.ts `ADD_GUARDIAN_FLOW`; that module is loaded on first use, so the id is repeated here). */
export const ADD_GUARDIAN_FLOW = 'add-guardian';
export const removeId = (profileId: string): string => `remove-child:${profileId}`;
export const makeId = (profileId: string): string => `child-profile:${profileId}`;
export const cutId = (device: string): string => `cut-child:${device}`;
/** Making this guardian's profile signer-only (app/signer-only.ts, M4 task 10). */
export const SIGNER_ONLY_FLOW = 'signer-only';

const POLL_MS = 1500;
/** How long `resume` waits to try again when the family ports are not there yet (the shell has not started). */
export const RESUME_RETRY_MS = 200;

interface ToTell { device: string; name: string; label: string }
interface Found {
  audience: CalendarAudienceProgress | null;
  adding: AddChildStatus | null;
  editing: MemberEditProgress | null;
  storage: StorageModeProgress | null;
  /** Removing one of this person's own devices (device-removal.ts). */
  device: DeviceRemovalProgress | null;
  /** New roots nobody asked for still wait (`waitsUnnamed`): not shown as a removal under way, and not one that has finished. */
  keysWait: boolean;
  removing: string[];
  /** Those of them that need neither the network nor the signer. */
  localRemovals: ReadonlySet<string>;
  /** Those of them whose old profile is gone and whose new one is still to be made ("Set up again"). */
  again: { profile: string; name: string }[];
  making: string | null;
  unkept: string[];
  cuts: PendingCut[];
  toTell: ToTell[];
  unseen: UnseenKid[];
  /** Children's own devices whose removal the person said yes to and that isn't finished (child-writing.ts). */
  childDevices: string[];
}

/** A child whose set-up-again ended with a no to the new device, and what is said of it: no new profile was made, or the one already begun stays. */
interface NotMade { readonly child: string; readonly name: string; readonly said: 'family.setUpAgain.declined' | 'family.setUpAgain.declinedKept' }

class FamilyHost {
  /** A fixed calendar audience being registered or provisioned to local readers. */
  audiencePending = $state.raw<CalendarAudienceProgress | null>(null);
  /** Confirmations waiting for an answer; the first is on show. */
  queue = $state.raw<readonly PendingConfirm[]>([]);
  /** The `nostrconnect://` address of the child-persona session, while the child's Signet is being asked. */
  childUri = $state<string | null>(null);
  /** Which flow asked for that code. */
  codeFor = $state<CodeFor>('child');
  /** The person put the code away (Escape); Settings offers it again. */
  codeHidden = $state(false);
  /** An add-a-child that is not finished, from the guardian's KeyStore. */
  adding = $state.raw<AddChildStatus | null>(null);
  editing = $state.raw<MemberEditProgress | null>(null);
  /** A storage mode change that is not finished (spec 05 §1), from the managing guardian's KeyStore. */
  storage = $state.raw<StorageModeProgress | null>(null);
  /** Removing one of this person's own devices (spec 02 §4, 04 §6), from the KeyStore. */
  deviceRemoval = $state.raw<DeviceRemovalProgress | null>(null);
  /** What a removal of a device waits for that only its flow knows, by device. */
  removalWaits = $state.raw<Readonly<Record<string, RemovalWait>>>({});
  private readonly removalWaitsFor = (device: string, wait: RemovalWait | null): void => {
    const { [device]: _was, ...rest } = this.removalWaits;
    this.removalWaits = wait === null ? rest : { ...rest, [device]: wait };
  };
  /** This person's devices removed in this session: the screen says to disconnect each in My Signet too (02 §4 "End the signer connection too"). */
  devicesRemoved = $state.raw<readonly string[]>([]);
  /** Child profiles whose removal is under way. */
  removing = $state.raw<readonly string[]>([]);
  /** Set-ups-again whose old profile is gone, so no row of the profiles shows them: they have a status of their own. */
  again = $state.raw<readonly { profile: string; name: string }[]>([]);
  /** The child profile this device is making on its own (not as part of adding a child), if one is. */
  making = $state<string | null>(null);
  /** Child profiles on this device whose key this guardian's profile does not hold (spec 15 §3 "A child profile whose key the guardian doesn't hold"). */
  unkept = $state.raw<readonly string[]>([]);
  /** Child profiles a reset in this session found that the key held does not open (15 §3). */
  private unopened = $state.raw<readonly string[]>([]);
  /** Old child devices a guardian's recovery left, waiting for the guardian to confirm their removal (spec 02 §2; child-devices.ts). */
  cuts = $state.raw<readonly PendingCut[]>([]);
  /** Children's phones a restore removed on the person's word, until they say that they'll tell the child: the phone itself doesn't learn of it (spec 02 §2). */
  toTell = $state.raw<readonly ToTell[]>([]);
  /** The children's devices that showed only after a restore here: asked about, and sent nothing until then (spec 02 §2). */
  unseen = $state.raw<readonly UnseenKid[]>([]);
  /** Old child devices the person has asked to remove in this session (so a status is shown only for what was asked, not for every pending cut). */
  cutting = $state.raw<ReadonlySet<string>>(new Set());
  /** Children whose old device was removed in this session: the screens offer to set their profile up again on this device. */
  cutDone = $state.raw<readonly string[]>([]);

  private ports: FamilyPorts | null = null;
  private portsSession: ProfileSession | null = null;
  private resumed = new WeakSet<object>();
  /** What each session has registered as pending work (`kind:id`), so a flow found by a later read is registered once. */
  private registered = new WeakMap<object, Set<string>>();
  /** The add-guardian registration each session made last (`registerAddGuardian`): only its run may drop the `guardian:` mark. */
  private guardianRegistration = new WeakMap<object, object>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private resumeTimer: ReturnType<typeof setTimeout> | null = null;
  /** The read in flight (`refresh`), and whether a call came while it ran: that read may have begun before the caller's own write, so one more follows it. */
  private reading: Promise<void> | null = null;
  private readAgain = false;
  /** Cancels the reads in progress: the host does it itself (`stop`, and before it asks the shell to reopen). A read ends in an `AbortError` that is expected only after that;
   * an `AbortError` without it is some other abort (an IndexedDB transaction, say) and is reported. */
  private readsCancel = new AbortController();
  private cancelReads(): void {
    this.readsCancel.abort();
    this.readsCancel = new AbortController();
    // A read asked for before the cancel is dropped with it; one asked for after it (`refresh` while the cancelled read ends) still follows, for the current session.
    this.readAgain = false;
  }
  /** The disconnect reminder for a wrong-person pairing is saved once per refusal, so a dismissed reminder does not come back on the next poll. */
  private wrongNoted = false;

  // ---- the ports -----------------------------------------------------------------------------------------------------------

  /** The confirmation port (confirm.ts): resolves with the person's answer, false when they decline, and false too when `signal` aborts (the dialog goes). */
  readonly confirm: Confirm = (request, signal) =>
    new Promise<boolean>((resolve) => {
      if (signal.aborted) return resolve(false);
      let done = false;
      // While the dialog is open, work the signer lane turns away says it waits on the person, not on the signer (review R5-04).
      const asked = this.session()?.askingPerson();
      const item: PendingConfirm = {
        request,
        settle: (ok) => {
          if (done) return;
          done = true;
          asked?.();
          signal.removeEventListener('abort', onAbort);
          this.queue = this.queue.filter((x) => x !== item);
          // A yes is the person's own action: the signature it leads to may open My Signet (01 §2).
          if (ok) this.session()?.allowSignerScreen();
          resolve(ok);
        },
      };
      const onAbort = (): void => item.settle(false);
      signal.addEventListener('abort', onAbort, { once: true });
      this.queue = [...this.queue, item];
    });

  /**
   * The shell's ports belong to one ordinary epoch: a device set-up renews it, with a new session, and the old ports then refuse everything, so a flow using them would
   * wait for ever on what looks like a sleeping signer (02 §3). They are taken afresh for each session. While a private set-up holds the epoch there are none yet.
   */
  private familyPorts(): FamilyPorts | null {
    const session = shell.snap.session;
    if (this.ports !== null && this.portsSession === session) return this.ports;
    this.ports = null;
    this.portsSession = session;
    try {
      this.ports = this.askFamilyPorts();
    } catch (e) {
      if (!(e instanceof Error && e.name === 'AbortError')) throw e;
    }
    return this.ports;
  }

  /** The ports for a flow that pairs with a child's Signet, so the code on the screen is known to be that flow's. */
  private pairingPorts(ports: FamilyPorts, codeFor: CodeFor): FamilyPorts {
    return { ...ports, onChildUri: (uri) => { this.codeFor = codeFor; ports.onChildUri?.(uri); } };
  }

  private askFamilyPorts(): FamilyPorts | null {
    return shell.familyPorts({
      confirm: this.confirm,
      onChildUri: (uri) => {
        this.childUri = uri;
        this.codeHidden = false;
        // Adding a guardian to a family with children pairs each child's persona too (01 §6 step 2): the screen names the child asked now.
        // A settled code only clears the display; it starts no new family read.
        if (uri !== null) void this.refreshGuardian().catch(() => undefined);
      },
    });
  }

  /** Another tab is the writer (spec 05 §4 one writer), or the restore is not finished (spec 01 §4 "Resuming, in detail"): nothing of the family's is changed from here. */
  private get held(): 'read-only' | 'finishing-restore' | null {
    if (shell.snap.sessionState?.readOnly === true) return 'read-only';
    return shell.finishingRestore ? 'finishing-restore' : null;
  }

  /** The open session when it can run family work: an adult's or a guardian's (a child's profile has no family operations). */
  private session(): ProfileSession | null {
    const s = shell.snap.session;
    return s !== null && !s.closed && s.profile.role !== 'child' ? s : null;
  }

  // ---- registering the work ------------------------------------------------------------------------------------------------

  private register(session: ProfileSession, kind: 'add' | 'make' | 'remove' | 'cut' | 'edit' | 'audience' | 'storage' | 'seed' | 'device', id: string): void {
    const ports = this.familyPorts();
    if (ports === null) return;
    let regs = this.registered.get(session);
    if (regs === undefined) this.registered.set(session, (regs = new Set()));
    regs.add(`${kind}:${id}`);
    switch (kind) {
      case 'audience':
        session.addHostPending(CALENDAR_AUDIENCE_FLOW, (host, signal) => runCalendarAudience(host, ports, signal));
        break;
      case 'seed':
        // Local outbox preparation after mode 2 is accepted; no signer is involved.
        session.addHostPending(STORAGE_SEED_FLOW, (host, signal) => runStorageSeed(host, ports, signal), { needsSigner: false });
        break;
      case 'storage':
        session.addHostPending(STORAGE_MODE_FLOW, (host, signal) => runStorageMode(host, ports, signal));
        break;
      case 'edit':
        session.addHostPending(MEMBER_EDIT_FLOW, (host, signal) => runEditMember(host, ports, signal));
        break;
      case 'add':
        session.addHostPending(addChildId, (host, signal) => this.addRun(host, this.pairingPorts(ports, 'child'), signal));
        break;
      case 'make':
        session.addHostPending(makeId(id), (host, signal) => runChildProfile(host, ports, id, signal));
        break;
      case 'remove':
        session.addHostPending(removeId(id), (host, signal) => this.removeRun(host, ports, id, signal), { needsSigner: () => !this.removalIsLocal(session, id) });
        break;
      case 'cut':
        session.addHostPending(cutId(id), (host, signal) => removeChildDevice(host, { ...ports, waits: this.removalWaitsFor }, { device: id }, signal));
        break;
      case 'device':
        session.addHostPending(DEVICE_REMOVAL_FLOW, (host, signal) => runRemoveDevice(host, { ...ports, waits: this.removalWaitsFor, keysWaiting: (why) => { if (why) session.raiseKeysWaiting(why); } }, signal));
        break;
    }
  }

  /** One run of an add-a-child. One that ends because another device has added the child leaves nothing that could say so: it is told on its own. */
  private async addRun(host: SessionHost, ports: FamilyPorts, signal: AbortSignal): Promise<PendingOutcome> {
    const name = (await addChildStatus(host.keyStore).catch(() => null))?.name; // one that can't be read is the run's own to refuse
    const out = await runAddChild(host, ports, signal);
    if (out.status === 'refused' && out.detail === 'added-elsewhere' && name !== undefined) this.addedElsewhere = [...this.addedElsewhere.filter((n) => n !== name), name];
    return out;
  }
  /** Children this device was adding in this session when another device added them. */
  addedElsewhere = $state.raw<readonly string[]>([]);

  /** One run of a removal. A no to the new device ends a set-up-again, and with it every row that could say so: it is told on its own. */
  private async removeRun(host: SessionHost, ports: FamilyPorts, id: string, signal: AbortSignal): Promise<PendingOutcome> {
    const had = await readRemoveChildProgress(host.keyStore, id);
    const out = await runRemoveChildProfile(host, ports, id, signal);
    if (out.status === 'refused' && (out.detail === 'set-up-again-declined' || out.detail === 'set-up-again-kept') && had !== null) {
      this.declined = [...this.declined.filter((d) => d.child !== had.child), { child: had.child, name: had.name, said: out.detail === 'set-up-again-kept' ? 'family.setUpAgain.declinedKept' : 'family.setUpAgain.declined' }];
    }
    return out;
  }
  /** Children whose old profile a set-up-again deleted in this session and whose new one was then declined. */
  private declined = $state.raw<readonly NotMade[]>([]);
  /** Those of them who still have no profile here: one that is begun or made since takes the line away. */
  get notMade(): readonly NotMade[] { return this.declined.filter((d) => noStillTold(shell.snap, { child: d.child, kept: d.said === 'family.setUpAgain.declinedKept' })); }

  /** Whether a removal has nothing to write in the family, so it needs neither the network nor the signer: of the profile a given-up add left (01 §5). Asked each round: the family can come to list it. */
  private removalIsLocal(session: ProfileSession, id: string): boolean {
    const row = shell.snap.profiles.find((p) => p.id === id), snap = session.snapshot();
    return row !== undefined && snap !== null ? unlistedChildProfile(snap, row) : this.localRemovals.has(id);
  }
  /** Removals of such a profile, from their progress: one that was stopped can have deleted the profile's row already. */
  private localRemovals: ReadonlySet<string> = new Set();

  private isRegistered(session: ProfileSession, kind: string, id: string): boolean {
    return this.registered.get(session)?.has(`${kind}:${id}`) === true;
  }

  /**
   * Picks up family work the open session left half-way (a reload, a lock timeout, a closed tab): add-a-child, a child profile being made and
   * removals, each from its sealed progress, and registers it again. Called once per session by the frame.
   */
  async resume(session: ProfileSession): Promise<void> {
    if (this.resumed.has(session) || session.closed || session.profile.role === 'child') return;
    const ports = this.familyPorts();
    const cancel = this.readsCancel.signal;
    if (ports === null) {
      // spec 01 §4 "Resuming, in detail": the ports are not there yet (the shell has not started). Nothing is registered, so try again shortly rather than leave a restored profile's
      // recovery unregistered for the whole session (the banner would say "running" for ever).
      this.resumeLater(session);
      return;
    }
    this.resumed.add(session);
    try {
      // spec 02 §2 (plan Task 20): the managing guardian's profile offers to list a member's new device (a restore or a re-key bound it); the confirmation is drawn with the dialog below.
      // Idle while there is nothing to list. Registered on every open of an adult's or a guardian's profile, except while a restored profile's own recovery is still to finish: that
      // recovery lists the profile's own new device itself (the recovery is its confirmation), so the offer starts when it is done.
      let recovering = false;
      const db = shell.db;
      if (db !== null && (await db.setting(restoreRecoverKey(session.profile.id))) !== null) {
        // A profile restored from a file finishes its recovery here, on this open and on every later one until it is done (spec 05 §9, 02 §2). The restore code loads only when it is needed.
        const { resumeRecovery } = await import('../../app/backup');
        recovering = await resumeRecovery(session, ports, () => {
          if (!session.closed) { session.wantListDevices(ports); void this.refresh(); }
        });
      }
      if (!recovering) session.wantListDevices(ports);
      watchAfterRecovery(session, ports);
      // Spec 01 §6 (the two-step join, M4 task 11c): the managing guardian's profile asks before adding the vault of a guardian whose invite reply checked out.
      session.wantListGuardianVaults(ports);
      if (session.closed || cancel.aborted) return; // a read this host cancelled (stop) leaves nothing registered or armed behind it
      // The flows under way are read, registered (`apply`) and watched through the one queue of reads (`refresh`), so this read cannot finish after a newer one
      // (a save's own, `beginAudience`) and take back what that one found.
      await this.refresh();
    } catch (e) {
      if (!session.closed && !(cancel.aborted && (e as Error | null)?.name === 'AbortError')) console.error(e); // a session that closed under the read, or a read this host cancelled itself (the next read follows), is not a problem
    }
  }

  private resumeLater(session: ProfileSession): void {
    if (this.resumeTimer !== null) clearTimeout(this.resumeTimer);
    this.resumeTimer = setTimeout(() => {
      this.resumeTimer = null;
      void this.resume(session);
    }, RESUME_RETRY_MS);
  }

  /**
   * The way out of a finishing-restore banner whose recovery note cannot be read (backup.ts `stopFinishingRestore`; spec 01 §4 "Resuming, in detail"). The screen warns first.
   * Returns whether the note was cleared.
   */
  async stopFinishingRestore(): Promise<boolean> {
    return shell.ordinary(async () => {
      const session = this.session();
      const ports = this.familyPorts();
      if (session === null || ports === null) return false;
      const { stopFinishingRestore } = await import('../../app/backup');
      return stopFinishingRestore(session, ports);
    });
  }

  /** The person's yes to going on without what the finishing-restore banner names (backup.ts `goOnWithRestore`; spec 02 §2). Returns whether it was saved. */
  async goOnWithRestore(wait: RestoreWait): Promise<boolean> {
    return shell.ordinary(async () => {
      const session = this.session();
      const ports = this.familyPorts();
      if (session === null || ports === null) return false;
      const { goOnWithRestore } = await import('../../app/backup');
      return goOnWithRestore(session, ports, wait);
    });
  }

  /**
   * Gives up the restore whose recovery was refused for good (the record lists another live device of the person: backup.ts `abandonRestore`; spec 01 §4 "A refusal there offers giving up").
   * The screen has asked first. The open profile is closed so its writer lock is free, then its keys, database and row go and the reminder to disconnect Fathom in My Signet is kept.
   * `gone` when it is done. Otherwise the profile is opened again and the reason says why not.
   */
  async giveUpFinishingRestore(): Promise<'gone' | 'too-late' | 'open-elsewhere' | 'failed'> {
    return shell.ordinary(async () => {
      const session = this.session();
      const ports = shell.restorePorts();
      if (session === null || ports === null) return 'failed';
      const id = session.profile.id;
      await shell.showPicker();
      try {
        const { abandonRestore } = await import('../../app/backup');
        const r = await abandonRestore(ports, id);
        if (r.ok) {
          await shell.rememberDisconnect(r.disconnect?.shortNpub ?? null);
          await shell.reload();
          return 'gone';
        }
        await shell.choose(id);
        return r.reason === 'too-late' ? 'too-late' : r.reason === 'open-elsewhere' ? 'open-elsewhere' : 'failed';
      } catch (e) {
        console.error(e);
        await shell.choose(id).catch(() => undefined);
        return 'failed';
      }
    });
  }

  // ---- reading what is under way -------------------------------------------------------------------------------------------

  private async read(session: ProfileSession): Promise<Found | null> {
    const db = shell.db;
    if (db === null) return null;
    const children = shell.snap.profiles.filter((p) => p.role === 'child');
    const flows = (await readFamilyMaking(db, session.profile.id)) ?? [];
    const here = new Set([...shell.snap.profiles.map((p) => p.device), ...settingUpDevices(flows)]); // a device still being set up is not a leftover (15 §3)
    const cuts = session.profile.role === 'guardian' ? pendingCuts(session.snapshot(), session.profile.person, here) : [];
    const toTell = readTell(await db.setting(restoreTellKey(session.profile.id))).flatMap((device): ToTell[] => {
      const at = session.snapshot(), person = at?.ledger.devices.get(device)?.person, child = at?.records.at(-1)?.children.find((c) => c.pubkey === person);
      return at && child ? [{ device, name: child.name, label: devices(at, child.pubkey).find((d) => d.device === device)?.label ?? '' }] : [];
    });
    const unseen = session.profile.role === 'guardian' ? unseenKids(session.snapshot(), session.profile.person, readSeenKids(await db.setting(restoreSeenKey(session.profile.id))), here) : [];
    return session.withHost(async (host) => {
      // spec 15 §3 "Family flows under way": the plain setting names the flows (a removal's progress outlives the profile's row, so the rows alone would lose it).
      const removing = new Set<string>(), localRemovals = new Set<string>(), again: Found['again'] = [];
      for (const id of [...children.map((c) => c.id), ...flows.filter((f) => f.kind === 'remove-child' && f.profile !== null).map((f) => f.profile!)]) {
        if (removing.has(id)) continue;
        const removal = await readRemoveChildProgress(host.keyStore, id);
        if (removal !== null) { removing.add(id); if (removal.told?.unlisted) localRemovals.add(id); if (removal.again !== null && (await db.profile(id)) === null) again.push({ profile: id, name: removal.name }); }
        else if (flows.some((f) => f.kind === 'remove-child' && f.profile === id)) await clearFlow(db, session.profile.id, { kind: 'remove-child', profile: id }); // finished (or given up): forget it
      }
      if (flows.some((f) => f.kind === 'add-child')) await settleAddNote(host, db); // one a stop left would keep the child pass off the child
      let making: string | null = null;
      for (const f of flows) {
        if (f.kind !== 'child-profile' || !f.alone || f.profile === null) continue;
        if ((await readChildProfileProgress(host.keyStore, f.profile)) !== null) making = f.profile;
        else await clearFlow(db, session.profile.id, { kind: 'child-profile', profile: f.profile }); // finished (or given up): forget it
      }
      const kept: string[] = [], snap = session.snapshot();
      for (const c of children) {
        const key = await host.keyStore.get(childProfileKeyName(c.id));
        if (key === null) { if (snap === null || !unlistedChildProfile(snap, c)) kept.push(c.id); } // one an add left needs no key: it can only be removed
        else key.fill(0);
      }
      const under = await peekDeviceRemoval(host.keyStore), keysWait = waitsUnnamed(under, snap);
      return { audience: await readCalendarAudience(host.keyStore), editing: await readMemberEdit(host.keyStore), storage: await peekStorageMode(host.keyStore), device: keysWait ? null : under, keysWait, adding: await addChildStatus(host.keyStore), removing: [...removing], localRemovals, again, making, unkept: session.profile.role === 'guardian' ? kept : [], cuts, toTell, unseen,
        childDevices: await (await import('../../app/child-writing')).childDevicesBeingRemoved(host.keyStore, snap) };
    });
  }

  private apply(session: ProfileSession, found: Found): void {
    if (JSON.stringify(found.audience) !== JSON.stringify(this.audiencePending)) this.audiencePending = found.audience;
    if (found.audience !== null && !this.isRegistered(session, 'audience', '')) this.register(session, 'audience', '');
    const sameRemoving = found.removing.length === this.removing.length && found.removing.every((id, i) => id === this.removing[i]);
    const finished = (this.editing !== null && found.editing === null) || (this.storage !== null && found.storage === null) || (this.adding !== null && found.adding === null) || (this.removing.length > 0 && found.removing.length < this.removing.length) || (this.making !== null && found.making === null);
    if (JSON.stringify(found.editing) !== JSON.stringify(this.editing)) this.editing = found.editing;
    if (found.editing !== null && !this.isRegistered(session, 'edit', '')) this.register(session, 'edit', '');
    const storageDone = this.storage !== null && found.storage === null;
    if (JSON.stringify(found.storage) !== JSON.stringify(this.storage)) this.storage = found.storage;
    if (found.storage !== null && !this.isRegistered(session, 'storage', '')) this.register(session, 'storage', '');
    // A device removal that finished (its progress is gone and the device is removed): the screen reminds the person to disconnect it in My Signet.
    const removedNow = this.deviceRemoval !== null && found.device === null && !found.keysWait ? this.deviceRemoval.device : null; // `keysWait`: only no longer shown, as some new keys have still to come
    if (removedNow !== null && (session.snapshot()?.ledger.devices.get(removedNow)?.cut ?? null) !== null && !this.devicesRemoved.includes(removedNow)) this.devicesRemoved = [...this.devicesRemoved, removedNow];
    if (JSON.stringify(found.device) !== JSON.stringify(this.deviceRemoval)) this.deviceRemoval = found.device;
    if (found.device !== null && !this.isRegistered(session, 'device', '')) this.register(session, 'device', '');
    // Mode 2 accepted: the outbox is prepared by its own step, registered once per session and again whenever a storage change has just finished (a switch back and forth).
    if (session.snapshot()?.records.at(-1)?.storage.mode === 2 && (!this.isRegistered(session, 'seed', '') || storageDone)) this.register(session, 'seed', '');
    if (JSON.stringify(found.adding) !== JSON.stringify(this.adding)) this.adding = found.adding;
    if (!sameRemoving) this.removing = found.removing;
    this.localRemovals = found.localRemovals;
    if (JSON.stringify(found.again) !== JSON.stringify(this.again)) this.again = found.again;
    if (found.making !== this.making) this.making = found.making;
    if (JSON.stringify(found.unkept) !== JSON.stringify(this.unkept)) this.unkept = found.unkept;
    if (JSON.stringify(found.toTell) !== JSON.stringify(this.toTell)) this.toTell = found.toTell;
    if (JSON.stringify(found.unseen) !== JSON.stringify(this.unseen)) this.unseen = found.unseen;
    if (JSON.stringify(found.cuts) !== JSON.stringify(this.cuts)) {
      const gone = this.cuts.filter((c) => !found.cuts.some((n) => n.device === c.device)).map((c) => c.child);
      if (gone.length > 0) this.cutDone = [...this.cutDone, ...gone.filter((c) => !this.cutDone.includes(c))];
      this.cuts = found.cuts;
    }
    if (found.adding === null && !this.guardianAdding?.linking) this.childUri = null;
    // A flow found by this read that this session has not registered (started by a re-key, a removal that sets a profile up again, another tab): registered now.
    if (found.adding !== null && !this.isRegistered(session, 'add', '')) this.register(session, 'add', '');
    if (found.making !== null && !this.isRegistered(session, 'make', found.making)) this.register(session, 'make', found.making);
    for (const id of found.removing) if (!this.isRegistered(session, 'remove', id)) this.register(session, 'remove', id);
    // A child's device removed before a reload: the removal goes on by itself, and its row says what it waits for.
    for (const id of found.childDevices) if (!this.isRegistered(session, 'cut', id)) { this.cutting = new Set([...this.cutting, id]); this.register(session, 'cut', id); }
    // A flow ended: the registry changed (a child's profile made or gone, a solo adult who is now a guardian), so the shell reads the device again.
    if (finished) void this.afterFinish();
  }

  private async afterFinish(): Promise<void> {
    await shell.refreshSetups();
    const before = shell.snap.profile?.role, id = shell.snap.profile?.id;
    await shell.refreshProfile();
    // A solo adult who added a child is a guardian now; the child pass is registered when the profile is opened (spec 15 §3), so open it again.
    if (before === undefined || shell.snap.profile?.role === before) return;
    // Opening it again closes what is on the screen, so a recording goes into the draft first (spec 07 §7). One that cannot be kept is not lost for this: the next open does the same.
    const work = underWay();
    if (work !== null && !(await keepWithin(work, shell.after).catch(() => ({ kept: false }))).kept) return;
    if (shell.snap.profile?.id !== id) return;
    this.cancelReads();
    await shell.reopen();
  }

  /**
   * Reads what is under way again and keeps doing so while anything is. A call while a read is in flight is not dropped: that read may have begun before
   * the caller wrote (a flow just begun, `beginAudience`), and its answer would say nothing is under way. One more read follows it, and the call settles
   * after that one, so a caller that awaits it sees its own write (the calendar editor reads "no audience pending" as "the flow has ended", 09 §3).
   */
  refresh(): Promise<void> {
    if (this.reading !== null) {
      this.readAgain = true;
      return this.reading;
    }
    const reading = (async () => {
      try {
        do {
          this.readAgain = false;
          await this.readOnce();
        } while (this.readAgain);
      } finally {
        this.reading = null;
      }
    })();
    this.reading = reading;
    return reading;
  }

  /** One read and what it found applied: registered (a flow this session has not registered yet) and shown. */
  private async readOnce(): Promise<void> {
    const session = this.session();
    if (session === null) return;
    const cancel = this.readsCancel.signal;
    try {
      await this.refreshGuardian();
      const found = await this.read(session);
      if (found !== null && !session.closed && !cancel.aborted) {
        this.apply(session, found);
        await this.noteWrongPairing(session);
      }
    } catch (e) {
      if (!session.closed && !(cancel.aborted && (e as Error | null)?.name === 'AbortError')) console.error(e); // a session that closed under the read, or a read this host cancelled itself (the next read follows), is not a problem
    }
    // A read this host cancelled (`stop`) does not re-arm the poll `stop` cleared; a reopen's new session resumes its own.
    if (!cancel.aborted) this.watch();
  }

  /**
   * The child-persona pairing reached the wrong person's Signet (the refusal `wrong-persona` or `already-member`): that Signet now lists this device's link client key
   * under Connections, so the disconnect reminder is saved at once (spec 01 §5, 17 S10; ui/setup/reminder.ts), not only if the add-a-child is later given up.
   */
  private async noteWrongPairing(session: ProfileSession): Promise<void> {
    // Adding a child, or adding a guardian to a family with children (each child's persona signs a link to them, 01 §6 step 2): the same pairing, the same key.
    // Adding a guardian refuses `already-member` for the person added, not the persona paired, so only `wrong-persona` counts there.
    const child = this.waitingFor(addChildId), guardian = this.waitingFor(ADD_GUARDIAN_FLOW);
    const waiting = isWrongPairing(child) ? child : guardian?.detail === 'wrong-persona' ? guardian : undefined;
    if (!isWrongPairing(waiting)) {
      this.wrongNoted = false;
      return;
    }
    if (this.wrongNoted) return;
    this.wrongNoted = true;
    const npub = await session.withHost((host) => wrongPairingNpub(host.keyStore, waiting));
    if (npub !== null) await shell.rememberDisconnect(npub);
  }

  private watch(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (this.audiencePending === null && this.editing === null && this.storage === null && this.deviceRemoval === null && this.adding === null && this.removing.length === 0 && this.making === null && this.cuts.length === 0 && this.guardianAdding === null) return;
    this.timer = setTimeout(() => void this.refresh(), POLL_MS);
  }

  stop(): void {
    this.cancelReads();
    // Audience membership is private profile state, not retained behind the next profile's frame.
    this.audiencePending = null;
    this.unopened = [];
    this.declined = [];
    this.addedElsewhere = [];
    this.storage = null;
    this.deviceRemoval = null;
    this.removalWaits = {};
    this.devicesRemoved = [];
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (this.resumeTimer !== null) clearTimeout(this.resumeTimer);
    this.resumeTimer = null;
  }

  /** What the scheduler says about a flow: waiting for the signer, or why it stopped. */
  waitingFor(id: string): Waiting | undefined {
    return shell.snap.sessionState?.scheduler.waiting.find((w) => w.what === id);
  }

  /** What Settings shows for a child's profile beside its lock: a removal's progress, and the ways on when this guardian cannot open it (spec 15 §3). */
  childKey(profileId: string): { status: boolean; options: boolean } {
    return childKeyView(profileId, { unkept: this.unkept, unopened: this.unopened, removing: this.removing, adding: this.adding?.profileId ?? null, waiting: shell.snap.sessionState?.scheduler.waiting ?? [] });
  }

  // ---- what the screens do -------------------------------------------------------------------------------------------------

  async beginAudience(children: readonly string[], draftId?: string): Promise<BeginCalendarAudienceResult | { ok: false; reason: 'unavailable' | 'finishing-restore' }> {
    const session = this.session();
    const ports = this.familyPorts();
    if (session === null || ports === null) return { ok: false, reason: 'unavailable' };
    const held = this.held;
    if (held !== null) return { ok: false, reason: held };
    const result = await session.withHost((host) => beginCalendarAudience(host, ports, { children, draftId }));
    if (result.ok && result.pending) {
      this.register(session, 'audience', '');
      session.retry();
    }
    await this.refresh();
    return result;
  }

  async discardCalendarDraft(session: ProfileSession, draftId: string): Promise<void> {
    if (this.session() !== session || this.held !== null) throw new Error('Calendar draft unavailable');
    const cleared = await session.withHost((host) => cancelCalendarAudience(host, { draftId }));
    await session.drafts.remove(draftId, { explicit: true });
    if (cleared) session.recheckPending(CALENDAR_AUDIENCE_FLOW);
    await this.refresh();
  }

  async cancelAudience(tierId: string): Promise<void> {
    const session = this.session();
    if (session === null || this.held !== null) return;
    const cleared = await session.withHost((host) => cancelCalendarAudience(host, { tierId }));
    if (cleared) session.recheckPending(CALENDAR_AUDIENCE_FLOW);
    await this.refresh();
  }

  async editMember(input: EditMemberInput): Promise<BeginEditMemberResult | { ok: false; reason: 'unavailable' | 'read-only' | 'finishing-restore' }> {
    const session = this.session();
    if (session === null || this.familyPorts() === null) return { ok: false, reason: 'unavailable' };
    const held = this.held;
    if (held !== null) return { ok: false, reason: held };
    const r = await session.withHost((host) => beginEditMember(host, input));
    if (r.ok && r.changed) {
      this.register(session, 'edit', '');
      session.retry();
      await this.refresh();
    }
    return r;
  }

  async cancelMemberEdit(): Promise<boolean> {
    const session = this.session();
    if (session === null || this.held !== null) return false;
    const ok = await session.withHost((host) => cancelMemberEdit(host));
    await this.refresh();
    return ok;
  }

  /** Starts a storage mode change (spec 05 §1); the confirmation, the signature and the outbox seeding are the registered flow's. */
  async changeStorage(input: StorageModeInput): Promise<BeginStorageModeResult | { ok: false; reason: 'unavailable' | 'finishing-restore' }> {
    const session = this.session();
    if (session === null || this.familyPorts() === null) return { ok: false, reason: 'unavailable' };
    const held = this.held;
    if (held !== null) return { ok: false, reason: held };
    const r = await session.withHost((host) => beginStorageMode(host, input, browserEndpointCodec));
    if (r.ok && r.changed) {
      this.register(session, 'storage', '');
      session.retry();
      await this.refresh();
    }
    return r;
  }

  async cancelStorageChange(): Promise<boolean> {
    const session = this.session();
    if (session === null || this.held !== null) return false;
    const ok = await session.withHost((host) => cancelStorageMode(host));
    await this.refresh();
    return ok;
  }

  // ---- adding another guardian (spec 01 §6, the two-step join; M4 task 11c; app/add-guardian.ts, loaded on first use) ------------------------------------

  /** The guardian being added (its name), while the flow runs. */
  guardianAdding = $state.raw<{ name: string; linking: string | null } | null>(null);

  private registerAddGuardian(session: ProfileSession, ports: FamilyPorts, module: typeof import('../../app/add-guardian')): void {
    if (this.isRegistered(session, 'guardian', '')) return;
    let regs = this.registered.get(session);
    if (regs === undefined) this.registered.set(session, (regs = new Set()));
    regs.add('guardian:');
    // This registration's own mark: a run of an earlier registration (replaced by a press) that ends later must not drop the newer one's (review V-ui).
    const mine = {};
    this.guardianRegistration.set(session, mine);
    session.addHostPending(module.ADD_GUARDIAN_FLOW, async (host, signal) => {
      const outcome = await module.runAddGuardian(host, this.pairingPorts(ports, 'guardian'), signal);
      // Done: registered afresh by the next add. Refused: the slot stays as it is, blocked until the person asks again (spec 03 §3); registering it again here would run it at once, without end.
      if (outcome.status !== 'waiting') {
        if (outcome.status === 'done' && this.guardianRegistration.get(session) === mine) { regs!.delete('guardian:'); this.guardianRegistration.delete(session); }
        queueMicrotask(() => { void this.refreshGuardian(); });
      }
      return outcome;
    });
  }

  /** Reads the add under way, and registers its flow again if this session has not (a reload, a lock timeout). */
  async refreshGuardian(): Promise<void> {
    const session = this.session(), ports = this.familyPorts();
    if (session === null || ports === null) return;
    const module = await import('../../app/add-guardian');
    const adding = await session.withHost((host) => module.addGuardianStatus(host));
    if (JSON.stringify(adding) !== JSON.stringify(this.guardianAdding)) this.guardianAdding = adding;
    if (adding !== null) this.registerAddGuardian(session, ports, module);
    else this.registered.get(session)?.delete('guardian:'); // no add under way (cancelled, or refused and cleared): the next add registers afresh
  }

  async startAddGuardian(input: { guardian: string; name: string; colour: string }): Promise<{ ok: true } | { ok: false; reason: string }> {
    const session = this.session(), ports = this.familyPorts();
    if (session === null || ports === null) return { ok: false, reason: 'unavailable' };
    const held = this.held;
    if (held !== null) return { ok: false, reason: held };
    const module = await import('../../app/add-guardian');
    const r = await session.withHost((host) => module.beginAddGuardian(host, ports.rng, input));
    if (r.ok) {
      this.guardianAdding = { name: input.name.trim(), linking: null };
      this.registered.get(session)?.delete('guardian:'); // a press registers it, whatever an earlier refusal left behind
      this.registerAddGuardian(session, ports, module);
    }
    return r;
  }

  async cancelAddGuardian(): Promise<boolean> {
    const session = this.session();
    if (session === null) return false;
    const module = await import('../../app/add-guardian');
    const ok = await session.withHost((host) => module.cancelAddGuardian(host));
    await this.refreshGuardian();
    return ok;
  }

  /** The open invitations this device issued, as links can be made from them (spec 01 §6 step 4). */
  async guardianInvites(): Promise<(import('../../app/guardian-invite-link').GuardianInvite & { name: string; expires: number })[]> {
    const session = this.session(), ports = this.familyPorts();
    if (session === null || ports === null) return [];
    const module = await import('../../app/add-guardian');
    return session.withHost((host) => module.openInvites(host, ports.clock));
  }

  async startAddChild(input: AddChildInput): Promise<BeginAddChildResult | { ok: false; reason: 'unavailable' | 'read-only' | 'finishing-restore' }> {
    const session = this.session();
    const ports = this.familyPorts();
    if (session === null || ports === null) return { ok: false, reason: 'unavailable' };
    const held = this.held;
    if (held !== null) return { ok: false, reason: held };
    const r = await session.withHost((host) => beginAddChild(host, ports, input));
    if (r.ok) {
      this.childUri = null;
      this.addedElsewhere = [];
      this.register(session, 'add', '');
      await this.refresh();
    }
    return r;
  }

  /**
   * Gives up an add-a-child that no accepted record lists yet (family.ts `cancelAddChild`). If the child's persona had been paired by then, its My
   * Signet still lists this device's guardian-link client key under Connections, and Fathom cannot end that connection: the short npub of that key is
   * saved as a disconnect reminder (spec 01 §5, 17 S10; ui/setup/reminder.ts), shown on the next screen until the person has read it.
   */
  async cancelAddChild(): Promise<CancelAddChildResult | { ok: false; reason: 'unavailable' }> {
    const session = this.session();
    const ports = this.familyPorts();
    if (session === null || ports === null) return { ok: false, reason: 'unavailable' };
    // Read before the progress is cleared.
    const paired = await session.withHost((host) => pairedClientNpub(host.keyStore));
    const r = await session.withHost((host) => cancelAddChild(host, ports));
    if (r.ok) {
      this.childUri = null;
      if (paired !== null) await shell.rememberDisconnect(paired);
      await shell.refreshProfile(); // a cancel gives the guardian's lock back (the mark it set comes off), and the screens read the row
    }
    await this.refresh();
    return r;
  }

  /** Makes a child profile on this device for a child who is already in the family (spec 15 §2 "Add a child to this device"). */
  async startChildProfile(args: { child: string; label: string; platform: string }): Promise<BeginChildProfileResult | { ok: false; reason: 'unavailable' | 'read-only' | 'finishing-restore' }> {
    const session = this.session();
    const ports = this.familyPorts();
    if (session === null || ports === null) return { ok: false, reason: 'unavailable' };
    const held = this.held;
    if (held !== null) return { ok: false, reason: held };
    const r = await session.withHost((host) => beginChildProfile(host, ports, args));
    if (r.ok) {
      this.declined = this.declined.filter((d) => d.child !== args.child);
      this.register(session, 'make', r.profileId); // beginChildProfile noted the flow in `family-making:<profile id>` (spec 15 §3), which `read` follows
      await this.refresh();
    }
    return r;
  }

  /**
   * Removes a child's profile from this device (spec 02 §4, 15 §3). `dropUnconfirmed` is the guardian's choice after the closing batch could not be had: what the
   * child wrote since the last batch is then dropped for good.
   */
  async startRemove(profileId: string, dropUnconfirmed = false): Promise<BeginRemoveResult | { ok: false; reason: 'unavailable' | 'read-only' | 'finishing-restore' }> {
    const session = this.session();
    const ports = this.familyPorts();
    if (session === null || ports === null) return { ok: false, reason: 'unavailable' };
    const held = this.held;
    if (held !== null) return { ok: false, reason: held };
    const r = await session.withHost((host) => beginRemoveChildProfile(host, ports, { profileId, dropUnconfirmed }));
    if (r.ok) {
      this.register(session, 'remove', profileId);
      session.retry(); // a refusal is retried only when the person asks (spec 03 §3), and choosing to drop is asking
      await this.refresh();
    }
    return r;
  }

  /**
   * Keeps a child profile's key in this guardian's profile again, from the child's own PIN (or none for a profile with no lock): for a child the guardian could not keep at the re-key
   * (spec 15 §3, §4). `wrong-pin` when the PIN did not open it.
   */
  async keepChildKey(profileId: string, pin: string | null): Promise<'done' | 'wrong-pin' | 'key-lost' | 'unsupported' | 'unavailable'> {
    const session = this.session();
    const ports = this.familyPorts();
    if (session === null || ports === null) return 'unavailable';
    const { escrowChildProfile } = await import('../../app/rekey');
    const r = await session.withHost((host) => escrowChildProfile(ports, host.keyStore, profileId, pin));
    if (r === 'done') {
      const listed = !this.unkept.includes(profileId);
      this.unopened = this.unopened.filter((id) => id !== profileId);
      if (listed) session.retry(); // the child pass remembers that the key held before did not open it: look again with this one
    }
    await this.refresh();
    return r;
  }

  /**
   * "Set up {name}'s profile again" (spec 15 §3): the child's local profile is deleted and a new one is made and filled by the replay from this guardian's profile. The screen has warned
   * that what the child wrote and has not reached the exchange could be lost.
   */
  async setUpAgain(profileId: string): Promise<BeginRemoveResult | { ok: false; reason: 'unavailable' | 'read-only' | 'finishing-restore' }> {
    const session = this.session();
    const ports = this.familyPorts();
    const device = shell.device;
    if (session === null || ports === null || device === null) return { ok: false, reason: 'unavailable' };
    const held = this.held;
    if (held !== null) return { ok: false, reason: held };
    const r = await session.withHost((host) => beginSetUpAgain(host, ports, { profileId, label: device.label, platform: device.platform }));
    if (r.ok) {
      this.register(session, 'remove', profileId);
      session.retry();
      await this.refresh();
    }
    return r;
  }

  /** What "Set up {name}'s profile again" will lose, for the first warning (spec 15 §3): the child's items that never reached this profile, and, without a guardian link, those it holds past the device's last batch. */
  async setUpAgainLoss(profileId: string): Promise<SetUpAgainLoss | { ok: false; reason: 'unavailable' }> {
    const session = this.session();
    const ports = this.familyPorts();
    if (session === null || ports === null) return { ok: false, reason: 'unavailable' };
    return session.withHost((host) => setUpAgainLoss(host, ports, profileId));
  }

  /** Starts removing one of this person's own other devices (spec 02 §4, 04 §6); the confirmation, the removal, the re-root and the record version are the registered flow's. */
  async removeDevice(device: string): Promise<BeginRemoveDeviceResult | { ok: false; reason: 'unavailable' | 'finishing-restore' }> {
    const session = this.session();
    if (session === null || this.familyPorts() === null) return { ok: false, reason: 'unavailable' };
    const held = this.held;
    if (held !== null) return { ok: false, reason: held };
    const r = await session.withHost((host) => beginRemoveDevice(host, device));
    if (r.ok) {
      this.register(session, 'device', '');
      session.retry(); // pressing the button is asking (spec 03 §3)
      await this.refresh();
    }
    return r;
  }

  /** Makes this guardian's profile on a shared tablet signer-only (02 §3), after the guardian confirms; `children` counts the child profiles on this device. */
  async makeSignerOnly(children: number): Promise<{ ok: boolean }> {
    const session = this.session();
    const ports = this.familyPorts();
    if (session === null || ports === null || this.held !== null) return { ok: false };
    const { convertToSignerOnly } = await import('../../app/signer-only');
    session.addHostPending(SIGNER_ONLY_FLOW, (host, signal) => convertToSignerOnly(host, ports, children, signal));
    session.retry(); // pressing the button is asking (spec 03 §3)
    return { ok: true };
  }

  /** "Remove it now", for a removal the person chose to wait with (02 §4): they are asked again. */
  async removeUnread(device: string): Promise<void> {
    const session = this.session();
    if (session === null || this.held !== null) return;
    await session.withHost((host) => removeUnread(host, device));
    session.retry(); // pressing the button is asking (spec 03 §3)
  }

  /** "Try again" for a device that stays removed and whose removal isn't confirmed yet (02 §4): My Signet is asked for it once more, also after a no and while the removal waits for something else. */
  confirmStaying(device: string): void {
    askedAgain(device);
    shell.retryWork();
  }

  /** Gives up a device removal the person has not confirmed yet. */
  async cancelDeviceRemoval(): Promise<boolean> {
    const session = this.session();
    if (session === null || this.held !== null) return false;
    const ok = await session.withHost((host) => cancelRemoveDevice(host));
    await this.refresh();
    return ok;
  }

  /** The person has seen that a removed phone doesn't know it, and will tell the child. */
  async toldChild(device: string): Promise<void> {
    const session = this.session(), db = shell.db;
    if (session === null || db === null) return;
    const key = restoreTellKey(session.profile.id), left = readTell(await db.setting(key)).filter((d) => d !== device);
    await db.putSetting(key, left.length > 0 ? JSON.stringify(left) : null);
    await this.refresh();
  }

  /** The answer about a child's device that showed only after a restore (`unseen`): the child still uses it, or it is removed, which asks once more like any removal. */
  async answerUnseen(device: string, remove: boolean): Promise<void> {
    const session = this.session(), db = shell.db;
    if (session === null || db === null) return;
    if (remove) return void await this.removeOldDevice(device);
    await (await import('../../app/backup')).keepUnseenKid(session, { db }, device);
    await this.refresh();
  }

  /** Removes an old child device a recovery left (spec 02 §2), after the guardian confirms how many of the child's facts that cuts. */
  async removeOldDevice(device: string): Promise<{ ok: boolean }> {
    const session = this.session();
    const ports = this.familyPorts();
    if (session === null || ports === null || this.held !== null) return { ok: false };
    this.cutting = new Set([...this.cutting, device]);
    this.register(session, 'cut', device);
    session.retry(); // a refusal is retried only when the person asks (spec 03 §3), and pressing the button is asking
    await this.refresh();
    return { ok: true };
  }

  /** "Remove it anyway", once My Signet has said no to confirming what the child wrote on the device (02 §4): the person is asked once more. */
  async removeChildAnyway(device: string): Promise<void> {
    const session = this.session();
    if (session === null || this.held !== null) return;
    await session.withHost(async (host) => (await import('../../app/child-writing')).askAnyway(host, device));
    session.retry(); // pressing the button is asking (spec 03 §3)
  }

  /** A guardian resets a child's lock (spec 15 §3, §4): a new PIN or passphrase, or none. */
  async resetPin(profileId: string, next: { secret: string; kind: 'pin' | 'passphrase' } | null): Promise<ResetPinResult | { ok: false; reason: 'unavailable' }> {
    const session = this.session();
    const ports = this.familyPorts();
    if (session === null || ports === null) return { ok: false, reason: 'unavailable' };
    const r = await session.withHost((host) => resetChildPin(ports, host.keyStore, profileId, next));
    if (r.ok) this.unopened = this.unopened.filter((id) => id !== profileId); // the key opened it after all
    else if ((r.reason === 'key-lost' || r.reason === 'wrong-key') && !this.unopened.includes(profileId)) this.unopened = [...this.unopened, profileId];
    await shell.refreshSetups();
    return r;
  }
}

export const familyHost = new FamilyHost();
