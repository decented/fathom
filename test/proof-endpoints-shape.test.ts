import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PROOF_ORIGINS } from '../scripts/csp.mjs';

// The shipped list of timestamp calendars and block explorers (src/lib/app/proof-endpoints.json, spec 14 §10): the shape the page's policy, the address check, About and the explorer requests all rely on.
interface Endpoints { calendars: { submit: string; upgrade: string[] }[]; explorers: { host: string; api: string }[] }
const endpoints = JSON.parse(readFileSync(resolve(import.meta.dirname, '../src/lib/app/proof-endpoints.json'), 'utf8')) as Endpoints;
const origin = (url: string): string => new URL(url).origin;

describe('proof-endpoints.json', () => {
  it('names calendars by https origin alone (no path, query or credentials), each with the hosts its upgrades are asked of', () => {
    expect(endpoints.calendars.length).toBeGreaterThanOrEqual(2);
    for (const c of endpoints.calendars) {
      for (const url of [c.submit, ...c.upgrade]) {
        expect(url, url).toMatch(/^https:\/\/[a-z0-9.-]+$/);
        expect(origin(url)).toBe(url);
      }
      expect(c.upgrade.length).toBeGreaterThan(0);
    }
  });

  it('names explorers by their own host and an https address of that host ending /api, so the host the button names is the host that is asked', () => {
    expect(endpoints.explorers.length).toBeGreaterThanOrEqual(2);
    for (const e of endpoints.explorers) {
      expect(e.host, e.host).toMatch(/^[a-z0-9.-]+$/);
      expect(e.api).toBe(`https://${e.host}/api`);
    }
  });

  it('names no origin twice among the explorers or the calendars\' submit pools, and no explorer is also a calendar', () => {
    const explorers = endpoints.explorers.map((e) => e.host);
    const submit = endpoints.calendars.map((c) => origin(c.submit));
    expect(new Set(explorers).size).toBe(explorers.length);
    expect(new Set(submit).size).toBe(submit.length);
    const calendarHosts = endpoints.calendars.flatMap((c) => [c.submit, ...c.upgrade]).map((u) => new URL(u).host);
    for (const host of explorers) expect(calendarHosts).not.toContain(host);
  });

  it('is exactly what the page\'s policy allows beyond the signer relays', () => {
    const all = [...endpoints.calendars.flatMap((c) => [c.submit, ...c.upgrade]), ...endpoints.explorers.map((e) => e.api)].map(origin);
    expect([...PROOF_ORIGINS].sort()).toEqual([...new Set(all)].sort());
  });
});
