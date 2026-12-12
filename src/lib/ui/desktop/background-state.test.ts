import { describe, expect, it } from 'vitest';
import { backgroundControl, type BackgroundView } from './background-state';

const view = (over: Partial<BackgroundView> = {}): BackgroundView => ({ status: { available: true, on: false, login: false }, busy: false, failed: false, unread: false, ...over });

describe('what Settings shows for "Remind me when Fathom is closed"', () => {
  it('is off, enabled and silent when a tray can be seen and the choice is off', () => {
    expect(backgroundControl(view())).toEqual({ checked: false, disabled: false, noteId: null, problemId: null });
  });

  it('is on and says what it does when the choice is on', () => {
    expect(backgroundControl(view({ status: { available: true, on: true, login: true } }))).toEqual({ checked: true, disabled: false, noteId: 'reminders.background.on', problemId: null });
  });

  it('says it will not start at login when the person took the start-up entry out, and still lets them turn it off', () => {
    expect(backgroundControl(view({ status: { available: true, on: true, login: false } }))).toEqual({ checked: true, disabled: false, noteId: 'reminders.background.onNoLogin', problemId: null });
    // Not claimed on: nothing says "will start when you sign in" unless the entry is there.
    expect(backgroundControl(view({ status: { available: true, on: false, login: false } })).noteId).toBeNull();
  });

  it('is off and disabled, with the one sentence, where there is no tray', () => {
    expect(backgroundControl(view({ status: { available: false, on: false, login: false } }))).toEqual({ checked: false, disabled: true, noteId: 'reminders.background.noTray', problemId: null });
  });

  it('lets the person turn off a choice whose tray has gone', () => {
    expect(backgroundControl(view({ status: { available: false, on: true, login: false } }))).toEqual({ checked: true, disabled: false, noteId: 'reminders.background.noTray', problemId: null });
    expect(backgroundControl(view({ status: { available: false, on: true, login: false }, busy: true })).disabled).toBe(true);
  });

  it('waits, disabled, until the shell has answered', () => {
    expect(backgroundControl(view({ status: null }))).toEqual({ checked: false, disabled: true, noteId: null, problemId: null });
  });

  it('is disabled while a change is under way', () => {
    expect(backgroundControl(view({ busy: true })).disabled).toBe(true);
  });

  it('says so when a change failed or the shell could not be asked', () => {
    expect(backgroundControl(view({ failed: true })).problemId).toBe('reminders.background.failed');
    expect(backgroundControl(view({ status: null, unread: true }))).toEqual({ checked: false, disabled: true, noteId: null, problemId: 'reminders.background.failed' });
  });
});
