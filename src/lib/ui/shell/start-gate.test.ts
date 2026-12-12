import { describe, expect, it } from 'vitest';
import { appStarter, startsApp } from './start-gate';

// spec 10 §5: the verifier never starts the app (no device database, profile, sync or network); any other route starts it once.

describe('starting the app from the layout', () => {
  it('never starts on the verifier, and starts once the first time the route is anywhere else', () => {
    let starts = 0;
    const s = appStarter(() => void starts++);
    s.route('/verify');
    s.route('/verify/');
    expect(starts).toBe(0);
    expect(s.started).toBe(false);
    s.route('/timeline');
    expect(starts).toBe(1);
    s.route('/verify');
    s.route('/');
    expect(starts).toBe(1);
    expect(s.started).toBe(true);
  });

  it('first run and every app route start it; only the verifier does not', () => {
    for (const p of ['/', '/setup', '/log', '/timeline', '/settings', '/verifyx']) expect(startsApp(p), p).toBe(true);
    for (const p of ['/verify', '/verify/']) expect(startsApp(p), p).toBe(false);
  });
});
