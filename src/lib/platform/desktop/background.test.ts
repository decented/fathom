import { describe, expect, it } from 'vitest';
import { desktopBackgroundOver } from './background';

function shell(answers: Record<string, unknown> = {}) {
  const calls: { command: string; args?: Record<string, unknown> }[] = [];
  const invoke = async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
    calls.push({ command, args });
    const answer = answers[command];
    if (answer instanceof Error) throw answer;
    if (typeof answer === 'string' && answer.startsWith('refuse:')) throw answer.slice(7);
    return answer;
  };
  return { calls, invoke };
}
const words = { open: 'Open Fathom', quit: 'Quit' };

describe('the desktop background choice over the shell’s commands', () => {
  it('reads the status the shell gives', async () => {
    const s = shell({ background_status: { available: true, on: false, login: false } });
    expect(await desktopBackgroundOver(s.invoke).status()).toEqual({ available: true, on: false, login: false });
    expect(s.calls).toEqual([{ command: 'background_status', args: undefined }]);
  });

  it('refuses a status that is not three booleans', async () => {
    for (const answer of [null, undefined, {}, { available: true }, { on: true }, { available: true, on: false }, { available: 'yes', on: false, login: true }, { available: true, on: 1, login: true }, { available: true, on: true }, { available: true, on: true, login: 'yes' }, 'on']) {
      await expect(desktopBackgroundOver(shell({ background_status: answer }).invoke).status()).rejects.toThrow(TypeError);
    }
  });

  it('sends the tray words only when turning it on, and never a path', async () => {
    const s = shell({ background_set: { available: true, on: true, login: true } });
    const background = desktopBackgroundOver(s.invoke);
    expect(await background.set(true, words)).toEqual({ available: true, on: true, login: true });
    expect(await background.set(false, words)).toEqual({ available: true, on: true, login: true });
    expect(s.calls).toEqual([
      { command: 'background_set', args: { on: true, words: { open: 'Open Fathom', quit: 'Quit' } } },
      { command: 'background_set', args: { on: false } },
    ]);
    expect(JSON.stringify(s.calls)).not.toMatch(/path|exe|autostart/i);
  });

  it('passes only the two words, even from a careless caller', async () => {
    const s = shell({ background_set: { available: true, on: true, login: true } });
    await desktopBackgroundOver(s.invoke).set(true, { open: 'a', quit: 'b', extra: '/etc/passwd' } as never);
    expect(s.calls[0]!.args).toEqual({ on: true, words: { open: 'a', quit: 'b' } });
  });

  it('names the shell’s refusal', async () => {
    const background = desktopBackgroundOver(shell({ background_set: 'refuse:unavailable', background_status: 'refuse:failed' }).invoke);
    await expect(background.set(true, words)).rejects.toMatchObject({ name: 'unavailable' });
    await expect(background.status()).rejects.toMatchObject({ name: 'failed' });
    await expect(desktopBackgroundOver(shell({ background_set: new Error('boom') }).invoke).set(true, words)).rejects.toMatchObject({ name: 'failed' });
  });
});
