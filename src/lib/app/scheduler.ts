import type { Clock } from '../core';
import type { Environment, Timers } from './runtime-ports';

// The scheduler (spec 03 §3 cadence and "the signer is never held open"; 02 §2 retries; 15 §3 child batches; M2 plan Task 7).
// It owns when work is attempted, never what the work is: the runtime registers tasks (the batch request, the child batch
// pass, first run, self-binding and recovery retries) and the scheduler runs them in rounds.

/** Spec 03 §3: "retries on foreground, on reconnect and every 30 s while visible", plus the open itself and `focus`. */
export type Trigger = 'open' | 'visible' | 'online' | 'focus' | 'tick' | 'change' | 'manual' | 'lane';
// `change`: something in the app moved (work registered, a result to take, a record). `lane`: the signer lane came free after work was turned away from it.
// Neither is an outside event: a step that has had its ask with no answer is not asked again on either (03 §3; runtime.ts `runDetached`). The others are.

export const TICK_MS = 30_000;

/**
 * Why something is waiting (spec 03 §3 "a timeout or 'unreachable' leaves the request waiting"). `no-guardian-link` is not about the signer:
 * the child has not linked this guardian (4465), so no batch of the child's can be signed here (spec 15 §3 child pass).
 * `key-lost` is not about the signer either: the child's sealed family data will not open, and only the re-key mends it (spec 15 §4).
 * `no-escrow` is the guardian's: this profile holds no key for the child's profile, so it cannot open it for a batch (spec 15 §3 "A child profile whose key the guardian doesn't hold").
 * `needs-answer` is the person's: the signer lane is held by a step waiting on a confirmation they have open, and no signer request is out (review R5-04).
 * `child-busy` is a child's profile in use on this device: its session or writer lock is held elsewhere, and the work carries on once it is free.
 * `working` is work with nothing outside to wait for: Fathom has it in hand (a record that moved and is being redone, a screen that owns the profile, a step running its local part).
 */
export type WaitReason = 'offline' | 'cant-reach-signer' | 'needs-signer' | 'signer-asleep' | 'needs-answer' | 'signer-refused' | 'no-guardian-link' | 'key-lost' | 'no-escrow' | 'child-busy' | 'working';

/** One thing that is waiting, for the UI to word (spec 14 §3). */
export interface Waiting {
  /** The task: `batch`, `child-batch`, `self-bind`, `recover`, or what a caller registered. */
  what: string;
  reason: WaitReason;
  /** For `child-batch`: the child's profile id. */
  profile?: string;
  /** For a refusal: the signer's or core's reason, for the UI to word. */
  detail?: string;
  /** Seconds (the injected clock) when this task started waiting. */
  since: number;
}

export interface TaskResult {
  waiting: readonly Omit<Waiting, 'since'>[];
  /** A one-shot task that has finished; the scheduler forgets it. */
  done?: boolean;
  /** Not run again until the person asks (a manual trigger): a refusal is shown once (spec 03 §3, 14 §3). */
  blocked?: boolean;
}

export interface SchedulerTask {
  id: string;
  /** Lower runs first within a round (default 0): the signer reconnect, then retries of pending work, then batches. */
  priority?: number;
  run(ctx: { trigger: Trigger }): Promise<TaskResult>;
}

export interface SchedulerState {
  /** A round is in progress; `current` is the task it is on. */
  busy: boolean;
  current: string | null;
  offline: boolean;
  waiting: readonly Waiting[];
  /** Rounds completed. */
  rounds: number;
  lastRoundAt: number | null;
}

export interface Scheduler {
  register(task: SchedulerTask): () => void;
  /** One blocked task may run again in the next round, whatever triggers it. Every other refusal stays until the person asks (a manual trigger). For a task's own check that isn't a person asking. */
  unblock(id: string): void;
  /** Asks for a round (the runtime calls `trigger('open')` once its tasks are registered). One round runs at a time; triggers that arrive meanwhile merge into one more round afterwards. */
  trigger(t: Trigger): void;
  state(): SchedulerState;
  subscribe(fn: (s: SchedulerState) => void): () => void;
  /** Resolves when no round is running or waiting (for tests and a clean close). */
  settled(): Promise<void>;
  stop(): void;
}

interface Slot {
  task: SchedulerTask;
  result: TaskResult | null;
  since: number;
  blocked: boolean;
}

export function createScheduler(deps: { clock: Clock; timers: Timers; env: Environment; onError?: (e: unknown) => void }): Scheduler {
  const { clock, timers, env } = deps;
  const slots = new Map<string, Slot>();
  const listeners = new Set<(s: SchedulerState) => void>();
  let running: Promise<void> | null = null;
  let again: Trigger | null = null;
  let stopped = false;
  let current: string | null = null;
  let rounds = 0;
  let lastRoundAt: number | null = null;
  let cancelTick: (() => void) | null = null;
  let snapshot: SchedulerState = build();

  function build(): SchedulerState {
    const waiting: Waiting[] = [];
    for (const s of slots.values()) for (const w of s.result?.waiting ?? []) waiting.push({ ...w, since: s.since });
    return { busy: running !== null, current, offline: !env.online(), waiting, rounds, lastRoundAt };
  }

  function publish(): void {
    snapshot = build();
    for (const fn of [...listeners]) {
      try {
        fn(snapshot);
      } catch (e) {
        deps.onError?.(e);
      }
    }
  }

  // A manual trigger (the person asked) outranks the rest: it clears blocked tasks (spec 03 §3 a refusal is retried only when asked).
  // A `change` or `lane` trigger never hides an outside event for the round that follows: a tick merged with either is still a tick.
  const inner = (t: Trigger): boolean => t === 'change' || t === 'lane';
  const merge = (a: Trigger | null, b: Trigger): Trigger => (a === 'manual' || b === 'manual' ? 'manual' : inner(b) && a !== null ? a : b);

  async function round(t: Trigger): Promise<void> {
    // spec 03 §3 never stack: tasks run one after another, so no second request goes to the signer while one is out.
    for (const slot of [...slots.values()].sort((a, b) => (a.task.priority ?? 0) - (b.task.priority ?? 0))) {
      if (stopped) return;
      if (slot.blocked) {
        if (t !== 'manual') continue;
        slot.blocked = false;
      }
      current = slot.task.id;
      publish();
      let res: TaskResult | null = null;
      try {
        res = await slot.task.run({ trigger: t });
      } catch (e) {
        // A task's failure is reported and leaves its last result; the next round tries again.
        deps.onError?.(e);
      }
      if (stopped) return;
      if (res === null || slots.get(slot.task.id) !== slot) continue;
      const wasWaiting = (slot.result?.waiting.length ?? 0) > 0;
      if (res.waiting.length > 0 && !wasWaiting) slot.since = clock.nowSeconds();
      slot.result = res;
      slot.blocked = res.blocked === true;
      if (res.done) slots.delete(slot.task.id);
    }
  }

  function trigger(t: Trigger): void {
    if (stopped) return;
    if (running) {
      again = merge(again, t);
      return;
    }
    running = round(t).finally(() => {
      running = null;
      current = null;
      rounds++;
      lastRoundAt = clock.nowSeconds();
      const next = again;
      again = null;
      publish();
      if (next !== null && !stopped) trigger(next);
    });
    publish();
  }

  // spec 03 §3 "every 30 s while visible": a chain of one-shot timers that ends when the page is hidden.
  function armTick(): void {
    cancelTick?.();
    cancelTick = timers.schedule(TICK_MS, () => {
      cancelTick = null;
      if (stopped || !env.visible()) return;
      trigger('tick');
      armTick();
    });
  }

  const offEnv = env.subscribe((e) => {
    if (stopped) return;
    if (e === 'visible') {
      trigger('visible');
      armTick();
    } else if (e === 'hidden') {
      cancelTick?.();
      cancelTick = null;
    } else if (e === 'online') trigger('online');
    else if (e === 'focus') trigger('focus');
    else publish(); // offline: only the observable changes
  });
  if (env.visible()) armTick();

  return {
    register(task) {
      const slot: Slot = { task, result: null, since: clock.nowSeconds(), blocked: false };
      slots.set(task.id, slot);
      return () => {
        if (slots.get(task.id) === slot) {
          slots.delete(task.id);
          publish();
        }
      };
    },
    unblock(id) {
      const slot = slots.get(id);
      if (slot) slot.blocked = false;
    },
    trigger,
    state: () => snapshot,
    subscribe(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    async settled() {
      while (running) await running;
    },
    stop() {
      stopped = true;
      offEnv();
      cancelTick?.();
      cancelTick = null;
      listeners.clear();
      slots.clear();
    },
  };
}
