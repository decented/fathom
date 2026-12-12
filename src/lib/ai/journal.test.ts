import { describe, expect, it, vi } from 'vitest';
import { journalPayload, journalReply, type JournalInput } from './journal';
import { safety } from './prompts/safety';
import { runModelJob } from '../platform/browser/model-worker';
import { presetEndpoint, presetFor } from './models';
import type { Service } from '../core/facts/connection';

const input: JournalInput = {
  minor: true,
  band: 'adult',
  style: 'captain',
  text: 'I made a kite.',
  turns: [{ from: 'person', text: 'It flew.' }],
  projects: [{ id: 'kite', title: 'Kite club' }],
  todos: [{ id: 'tail', title: 'Add a tail' }],
  events: [{ title: 'Workshop' }],
};
const reply = {
  say: 'What happened next?',
  done: false,
  suggest_links: ['kite', 'unknown'],
  suggest_ticks: ['unknown'],
  concern: null,
};
describe('journal prompts and responses', () => {
  it.each(['captain', 'journal', 'worklog'] as const)('preserves the minor layer for a 17-year-old in %s', (style) => {
    const payload = journalPayload('log_turn', { ...input, style }, 'reader', false);
    expect(payload.messages[0]!.content.startsWith(safety.minor)).toBe(true);
    expect(
      journalPayload('log_turn', { ...input, minor: false, style }, 'reader', false).messages[0]!.content.startsWith(
        safety.adult,
      ),
    ).toBe(true);
  });
  it('projects the exact request and keeps internal context out of the request', async () => {
    const extra = {
      ...input,
      birth: 'fixture-birth',
      sibling: 'another writer',
      media: ['secret'],
      projects: [{ ...input.projects[0]!, owner: 'another key' }],
    };
    const service: Service = {
      kind: 'cloud',
      provider: 'anthropic',
      endpoint: presetEndpoint(presetFor('anthropic')!),
      token: 'test-account',
    };
    const body = journalPayload('entry_wrap', extra, 'reader', true);
    expect(JSON.stringify(body)).not.toMatch(
      /fixture-birth|another writer|secret"|another key|first_name|test-account/,
    );
    expect(JSON.parse(body.messages[0]!.content)).toMatchObject({
      text: input.text,
      age_band: 'adult',
      events: [{ title: 'Workshop' }],
    });
    const fetcher = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      Response.json({ content: [{ type: 'text', text: 'reply' }], usage: { input_tokens: 5, output_tokens: 2 } }),
    );
    expect(
      await runModelJob(
        { task: 'journal', feature: 'entry_wrap', input: extra, model: 'reader', via: 'direct', service },
        fetcher,
      ),
    ).toEqual({ text: 'reply', tokens: 7 });
    expect(fetcher.mock.calls[0]![1]?.body).toBe(JSON.stringify(body));
  });
  it('keeps only suggested IDs supplied in this session and rejects malformed or excessive replies', () => {
    expect(journalReply('log_turn', JSON.stringify(reply), input)).toMatchObject({
      projects: ['kite'],
      todos: [],
      concern: null,
    });
    for (const patch of [
      { say: 'a'.repeat(1201) },
      { done: 'yes' },
      { suggest_links: null },
      { concern: { note: 'x'.repeat(501) } },
    ])
      expect(() => journalReply('log_turn', JSON.stringify({ ...reply, ...patch }), input)).toThrow();
  });
  it('sends only the selected audio as multipart data using a generated filename', async () => {
    const fetcher = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => Response.json({ text: 'My words.' }));
    const service: Service = {
      kind: 'cloud',
      provider: 'groq',
      endpoint: presetEndpoint(presetFor('groq')!),
      token: 'test-account',
    };
    const clip = new Blob(['fixture audio'], { type: 'audio/webm' });
    expect(
      await runModelJob({ task: 'transcribe', clip, model: 'whisper-large-v3', via: 'direct', service }, fetcher),
    ).toEqual({ text: 'My words.' });
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe(service.endpoint + '/audio/transcriptions');
    const form = init?.body as FormData;
    expect([...form.keys()]).toEqual(['model', 'file']);
    const file = form.get('file') as File;
    expect(file.name).toBe('recording.webm');
    expect(await file.text()).toBe('fixture audio');
  });
});
