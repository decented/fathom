import { createRawSnippet } from 'svelte';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import { ShareIntake } from './share-intake.svelte';
import ShareWait from './ShareWait.svelte';

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (why: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe('a share that is slow to arrive', () => {
  it('is shown as on its way until it has been read', async () => {
    const intake = new ShareIntake(), share = deferred<string>(), read = deferred<void>(), failed = vi.fn();
    const applied: string[] = [];
    const run = intake.accept(() => share.promise, (value) => { applied.push(value); return read.promise; }, failed);
    expect(intake.pending).toBe(true);
    share.resolve('Club at 6');
    await vi.waitFor(() => expect(applied).toEqual(['Club at 6']));
    expect(intake.pending).toBe(true);
    read.resolve();
    await run;
    expect(intake.pending).toBe(false);
    expect(failed).not.toHaveBeenCalled();
  });

  it('replaces nothing once the person has stopped waiting, whether it then arrives or fails', async () => {
    for (const ends of ['arrives', 'fails'] as const) {
      const intake = new ShareIntake(), share = deferred<string>(), apply = vi.fn(), failed = vi.fn();
      const run = intake.accept(() => share.promise, apply, failed);
      intake.stop();
      expect(intake.pending).toBe(false);
      if (ends === 'arrives') share.resolve('late'); else share.reject(new Error('gone'));
      await run;
      expect(apply).not.toHaveBeenCalled();
      expect(failed).not.toHaveBeenCalled();
    }
  });

  // Where the focus goes is checked on the real screen (test/e2e/calendar-share-android.spec.ts).
  it('hides the screen while it waits, and says once how it ended', async () => {
    const intake = new ShareIntake(), share = deferred<string>();
    const body = (failed = false) => render(ShareWait, { props: { intake, failed, onstop: () => {}, children: createRawSnippet(() => ({ render: () => '<textarea></textarea>' })) } }).body;
    const said = (html: string) => /role="status"[^>]*>([^<]*)</.exec(html)?.[1];
    expect(said(body())).toBe('');
    const run = intake.accept(() => share.promise, () => {}, () => {});
    expect(body()).toMatch(/<h1[^>]*>Opening what you shared[\s\S]*Stop waiting[\s\S]*<div hidden[^>]*>[\s\S]*<textarea>/);
    // Said before the press: what was shared is not kept, so stopping means sharing it again.
    expect(body()).toMatch(/<p id="share-stop-help"[^>]*>If you stop, you will need to share it again\.<\/p>[\s\S]*<button[^>]*aria-describedby="share-stop-help"/);
    expect(said(body())).toBe('');
    share.resolve('Club at 6');
    await run;
    expect(body()).not.toMatch(/<h1|<div hidden/);
    expect(said(body())).toBe('What you shared is here. Check it below.');
    // The alert on the screen says what went wrong; two messages would contradict each other.
    expect(said(body(true))).toBe('');
    void intake.accept(() => new Promise(() => {}), () => {}, () => {});
    expect(said(body())).toBe('');
    intake.stop();
    expect(said(body())).toMatch(/^Stopped waiting\. What you shared was not kept\./);
    // Nothing was on its way, so there is nothing to say.
    const idle = new ShareIntake();
    idle.stop();
    expect(idle.ended).toBeNull();
  });
});
