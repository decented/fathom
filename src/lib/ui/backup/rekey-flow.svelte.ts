import type { PendingCut } from '../../app/child-devices';
import type { StaysRemovedList } from '../../app/confirm';
import type { WillCut } from '../../core';
import type { ChildPinRequest, RekeyOptions, RekeyResult, RekeyStep, UnescrowedChild } from '../../app/rekey';
import { findRekey, rekeyOf, rekeyRoute } from '../../app/rekey-state';
import type { ProfileRow } from '../../app/profiles';
import { shell } from '../shell/shell.svelte';
import type { RekeyFailure } from './outcomes';

// The forgotten-lock re-key as screen state (spec 15 §4; M2 plan Task 10 hand-offs, Task 20). The re-key itself (rekey.ts) is loaded with `import()` when the person begins, so it is not
// in the initial bundle. This holds what the screen needs around it: which profile, what the re-key says it is doing (read from the new profile's saved progress, so a reload shows the same
// thing), the pairing address, the two questions the re-key asks the person (a child's PIN, a new lock for a guardian) and its result.

export type Ask = { kind: 'child-pin'; request: ChildPinRequest; resolve(pin: string | null): void } | { kind: 'lock'; weak: boolean; resolve(lock: { secret: string; kind: 'pin' | 'passphrase' } | null): void };

export type Phase =
  | { kind: 'loading' }
  /** Nothing by this id, and no re-key under way for it. */
  | { kind: 'missing' }
  /** A child's forgotten lock is reset by a guardian (15 §3, 15 §4). */
  | { kind: 'child' }
  /** The person has not begun, or a re-key was begun earlier and goes on from `step`. */
  | { kind: 'ready'; step: RekeyStep | null }
  | { kind: 'working' }
  /** The new profile has the lock this re-key set: its PIN is asked for before the run goes on. */
  | { kind: 'new-pin'; wrong: boolean }
  | { kind: 'stopped'; failure: RekeyFailure }
  | { kind: 'done'; unescrowed: UnescrowedChild[]; draftsLost: boolean; damaged: number; family: { resumed: number; undone: number; kept?: number }; cuts: PendingCut[]; willCut: WillCut[]; tell: StaysRemovedList }
  | { kind: 'cancelled'; npub: string | null };

class RekeyFlow {
  phase = $state.raw<Phase>({ kind: 'loading' });
  /** The locked profile. Null once its row is gone (the last step is being finished). */
  row = $state.raw<ProfileRow | null>(null);
  /** The step the re-key is at, from the new profile's saved progress. */
  step = $state<RekeyStep | null>(null);
  /** The `nostrconnect://` address of the pairing, while Signet is being asked. */
  uri = $state<string | null>(null);
  ask = $state.raw<Ask | null>(null);
  /** Whether this re-key may still be given up (nothing stored in the family's name yet). */
  canCancel = $state(false);
  /** Whether a re-key has begun and can no longer be given up. No re-key at all is neither this nor `canCancel`: the old profile still opens. */
  pastCancel = $state(false);
  busy = $state(false);

  /** The step the code on the screen was shown at. */
  private uriStep: RekeyStep | null = null;
  private oldId = '';
  /** Whether the last run was "Finish anyway". */
  private finishing = false;
  /** The count the person agreed to carry on without in the last run, kept across the new lock's PIN detour (a stale count is harmless: the re-key compares it to the count it finds now). */
  private answered: number | undefined;
  private pin: string | undefined;
  /** What the person has been told stays removed, kept in the same way. */
  private told: { devices: string[]; hidden: number; lost?: number; removedHere?: true } | undefined;
  private controller: AbortController | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  /** Reads the profile and any re-key already under way for it. */
  async load(id: string): Promise<void> {
    if (this.oldId !== id) this.told = undefined;
    this.oldId = id;
    this.phase = { kind: 'loading' };
    const db = shell.db;
    if (db === null) return;
    const row = await db.profile(id);
    const under = await findRekey(db, id);
    this.row = row;
    if (row === null && under === null) {
      this.phase = { kind: 'missing' };
      return;
    }
    if (row !== null && under === null && rekeyRoute(row, 'forgot-lock') === 'guardian-resets') {
      this.phase = { kind: 'child' };
      return;
    }
    const step = under ? (rekeyOf(under)?.step ?? null) : null;
    this.step = step;
    this.phase = { kind: 'ready', step };
    this.canCancel = under !== null && (await this.cancellable(under.id));
    this.pastCancel = under !== null && !this.canCancel;
  }

  private async cancellable(newId: string): Promise<boolean> {
    return shell.ordinary(async () => {
      const ports = shell.restorePorts();
      if (ports === null) return false;
      try {
        const { canCancelRekey } = await import('../../app/rekey');
        return await canCancelRekey(ports, newId);
      } catch (e) {
        // A chunk that cannot load, or a store that cannot be read: Cancel is simply not offered.
        console.error(e);
        return false;
      }
    });
  }

  private startPolling(): void {
    this.stopPolling();
    this.timer = setInterval(() => {
      const db = shell.db;
      if (db === null) return;
      void findRekey(db, this.oldId).then((r) => {
        const step = r ? (rekeyOf(r)?.step ?? null) : null;
        if (step === null) return;
        this.step = step;
        // The work has moved on since the code was shown, so Signet has answered: a code still on the screen would be scanned again. A re-key carried on from a later step
        // whose saved connection cannot be read shows a code at that step, and it stays until the step changes.
        if (step !== 'pairing' && step !== this.uriStep) this.uri = null;
      });
    }, 700);
  }

  private stopPolling(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  /** Stops waiting on the signer and the person (the page went away); nothing is written after this, and the saved progress is picked up by "Continue". */
  destroy(): void {
    this.stopPolling();
    this.controller?.abort();
    this.ask?.resolve(null);
    this.ask = null;
    this.pin = undefined; // the new lock's secret is not kept once the screen is gone
  }

  /** Begins the re-key, or carries on with the one under way. */
  begin(): Promise<void> {
    return this.go(false);
  }

  /** After the `family-unreadable` warning (spec 15 §3 "Family flows under way"): goes on with the unfinished family step set aside. */
  beginSettingAside(): Promise<void> {
    return this.go(false, true);
  }

  /** After the `many-damaged` or `too-many-damaged` question (spec 15 §4): goes on without that many photos and recordings. A question that came from "Finish anyway" stays on that path, or the answer would lead straight back to the warning and then to the question. */
  carryOnWithout(count: number): Promise<void> {
    return this.go(this.finishing, false, count);
  }

  /** After the `stay-removed` question (spec 02 §4): goes on, with those devices left removed. Anything more is asked about again. */
  goOnRemoved(stay: readonly { device: string }[], hidden: number, lost = 0, removedHere = false): Promise<void> {
    this.told = { devices: [...(this.told?.devices ?? []), ...stay.map((d) => d.device)], hidden, ...(lost > 0 ? { lost } : {}), ...(removedHere || this.told?.removedHere ? { removedHere: true as const } : {}) };
    return this.go(this.finishing, false, this.answered);
  }

  /** The answer to the `child-device` question (spec 02 §2): the child still uses it, or it is removed too. The re-key keeps it; the next one is asked about on its own. */
  answerChild(device: string, remove: boolean, hidden = 0): Promise<void> {
    return this.go(this.finishing, false, this.answered, { childAnswer: { device, remove, ...(hidden > 0 ? { hidden } : {}) } });
  }

  /** The yes to the `own-device` question (spec 02 §2): the person no longer has that device of theirs. */
  goneDevice(device: string, hidden = 0, unread = false): Promise<void> {
    return this.go(this.finishing, false, this.answered, { goneDevice: { device, ...(hidden > 0 ? { hidden } : {}), ...(unread ? { unread: true as const } : {}) } });
  }

  /** The yes to going on without the relays the `relays` question named (spec 02 §2). */
  goOnUnread(relays: readonly string[]): Promise<void> {
    return this.go(this.finishing, false, this.answered, { acceptUnread: relays });
  }

  /** The yes to going on without the roots that the `keys` question named, of the person's own vault or a child's (spec 02 §2). */
  goOnWithoutKeys(roots: NonNullable<RekeyOptions['acceptKeys']>): Promise<void> {
    return this.go(this.finishing, false, this.answered, { acceptKeys: roots });
  }

  /** The yes to going on where a child's device can't be seen yet, as the `unseen` question named the children (spec 02 §2). */
  goOnUnseen(children: readonly string[]): Promise<void> {
    return this.go(this.finishing, false, this.answered, { acceptUnseen: children });
  }

  /** The yes to going on though sync is off and there is another adult (spec 02 §2). */
  goOnApart(): Promise<void> {
    return this.go(this.finishing, false, this.answered, { acceptApart: true });
  }

  /** "Finish anyway" (spec 15 §4), after the warning: the old profile's stray changes are discarded. */
  finishAnyway(): Promise<void> {
    return this.go(true);
  }

  /** The new lock's PIN or passphrase, typed again when a run found the new profile locked. */
  enterPin(pin: string): Promise<void> {
    this.pin = pin;
    return this.go(this.finishing, false, this.answered);
  }

  private async go(anyway: boolean, setAsideFamily = false, acceptDamaged?: number, answer: Pick<RekeyOptions, 'childAnswer' | 'goneDevice' | 'acceptUnread' | 'acceptKeys' | 'acceptUnseen' | 'acceptApart'> = {}): Promise<void> {
    return shell.ordinary(async ordinarySignal => {
      if (this.busy) return;
      this.finishing = anyway;
      this.answered = acceptDamaged;
      const ports = shell.rekeyPorts({
        askChildPin: (request, signal) => this.askChildPin(request, signal),
        chooseLock: (request, signal) => this.chooseLock(request, signal),
      });
      if (ports === null) return;
      this.busy = true;
      this.uri = null;
      this.phase = { kind: 'working' };
      this.controller = new AbortController();
      this.startPolling();
      const opts = {
        onUri: (u: string) => { this.uri = u; this.uriStep = this.step; },
        signal: AbortSignal.any([ordinarySignal, this.controller.signal]),
        ...(shell.device ? { deviceLabel: shell.device.label, platform: shell.device.platform } : {}),
        ...(this.pin !== undefined ? { pin: this.pin } : {}),
        ...(setAsideFamily ? { setAsideFamily: true } : {}),
        ...(acceptDamaged !== undefined ? { acceptDamaged } : {}),
        ...(this.told !== undefined ? { acceptStay: this.told } : {}),
        ...answer,
      };
      let result: RekeyResult;
      try {
        const { rekeyProfile, finishRekeyAnyway } = await import('../../app/rekey');
        result = anyway ? await finishRekeyAnyway({ id: this.oldId }, ports, { ...opts, confirmed: true }) : await rekeyProfile({ id: this.oldId }, ports, opts);
      } catch (e) {
        console.error(e);
        result = { ok: false, reason: 'refused', step: this.step ?? 'pairing', detail: 'setup-problem' };
      } finally {
        this.stopPolling();
        this.busy = false;
        this.uri = null;
      }
      await this.settle(result);
    });
  }

  private async settle(result: RekeyResult): Promise<void> {
    // The new lock's secret is kept only for the run it was given to: a run that stops asks for it again (`needs-pin`) rather than the screen holding it.
    this.pin = undefined;
    await shell.refreshSetups();
    if (result.ok) {
      this.phase = { kind: 'done', unescrowed: result.unescrowed, draftsLost: result.draftsLost, damaged: result.damaged, family: result.family, cuts: result.cuts, willCut: result.willCut, tell: result.tell };
      return;
    }
    if (result.reason === 'needs-pin') {
      this.phase = { kind: 'new-pin', wrong: result.wrong };
      return;
    }
    const db = shell.db;
    const under = db ? await findRekey(db, this.oldId) : null;
    this.canCancel = under !== null && (await this.cancellable(under.id));
    this.pastCancel = under !== null && !this.canCancel;
    this.row = db ? await db.profile(this.oldId) : null;
    this.phase = { kind: 'stopped', failure: result };
  }

  /** Gives up a re-key that has stored nothing in the family's name yet; the person is told how to disconnect the new key in Signet (17 S10). */
  async cancel(): Promise<void> {
    return shell.ordinary(async () => {
      const db = shell.db;
      const ports = shell.restorePorts();
      if (this.busy || db === null || ports === null) return;
      const under = await findRekey(db, this.oldId);
      if (under === null) return;
      this.pin = undefined;
      this.busy = true;
      try {
        const { cancelRekey } = await import('../../app/rekey');
        const r = await cancelRekey(ports, under.id);
        if (r.ok) {
          await shell.rememberDisconnect(r.disconnect?.shortNpub ?? null);
          await shell.refreshSetups();
          this.phase = { kind: 'cancelled', npub: r.disconnect?.shortNpub ?? null };
        } else await this.load(this.oldId);
      } catch (e) {
        // The code could not load, or the profile could not be read: the screen reads the re-key again, so it shows where things stand and Cancel can be tried again.
        console.error(e);
        await this.load(this.oldId).catch((e2) => console.error(e2));
      } finally {
        this.busy = false;
      }
    });
  }

  // ---- the two questions the re-key asks ---------------------------------------------------------------------------------------

  private askChildPin(request: ChildPinRequest, signal: AbortSignal): Promise<string | null> {
    return new Promise((resolve) => {
      const settle = (pin: string | null): void => {
        signal.removeEventListener('abort', onAbort);
        this.ask = null;
        resolve(pin);
      };
      const onAbort = (): void => settle(null);
      signal.addEventListener('abort', onAbort, { once: true });
      this.uri = null;
      this.ask = { kind: 'child-pin', request, resolve: settle };
    });
  }

  private chooseLock(request: { weak: boolean }, signal: AbortSignal): Promise<{ secret: string; kind: 'pin' | 'passphrase' } | null> {
    return new Promise((resolve) => {
      const settle = (lock: { secret: string; kind: 'pin' | 'passphrase' } | null): void => {
        signal.removeEventListener('abort', onAbort);
        this.ask = null;
        // The run that follows opens the new profile with this lock (the re-key sets it on the new KeyStore).
        if (lock !== null) this.pin = lock.secret;
        resolve(lock);
      };
      const onAbort = (): void => settle(null);
      signal.addEventListener('abort', onAbort, { once: true });
      this.uri = null; // asked once Signet has answered the code
      this.ask = { kind: 'lock', weak: request.weak, resolve: settle };
    });
  }
}

export const rekeyFlow = new RekeyFlow();
