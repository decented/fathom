import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { expect, test } from './base';
import { expectNoSeriousViolationsInBothSchemes } from './axe';
import { firstRun, nav } from './helpers';
import { appOriginUse, createAppOrigin } from './fixtures/app-origin';
import { selfSignedTls } from './fixtures/tls';

test.use({
  ...appOriginUse,
  baseURL: async ({}, use) => {
    const host = await createAppOrigin({ tls: selfSignedTls() });
    try {
      await use(host.origin);
    } finally {
      await host.close();
    }
  },
});

test('a writer sees the exact request, chooses each feature model and keeps their words beside the summary', async ({
  page,
}) => {
  test.slow();
  const uploads: Buffer[] = [];
  let localQuestionsUnavailable = false, localQuestionsMalformed = false;
  const bodies: { model: string; messages: { role: string; content: string }[] }[] = [];
  const server = createServer(selfSignedTls(), async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'authorization,content-type');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    const hosted = req.url?.startsWith('/hosted/');
    if (req.url?.endsWith('/models')) {
      res.end(
        JSON.stringify({
          data: hosted
            ? [{ id: 'hosted-questions', architecture: { input_modalities: ['text'] } }]
            : [
                ...['questions', 'summaries'].map((id) => ({ id, architecture: { input_modalities: ['text'] } })),
                { id: 'voice', capabilities: { audio_transcription: true } },
              ],
        }),
      );
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    if (req.url?.endsWith('/audio/transcriptions')) {
      uploads.push(Buffer.concat(chunks));
      res.end(JSON.stringify({ text: 'The wind lifted my kite.' }));
      return;
    }
    const body = JSON.parse(Buffer.concat(chunks).toString());
    bodies.push(body);
    if (localQuestionsUnavailable && body.model === 'questions') {
      res.writeHead(503).end();
      return;
    }
    const suggestions = { suggest_links: [], suggest_ticks: [], concern: null };
    const reply =
      body.model === 'hosted-questions'
        ? { ...suggestions, say: 'What did you enjoy about the walk?', done: false }
        : body.model === 'questions'
          ? { ...suggestions, say: 'What did you notice about the kite?', done: false }
        : { ...suggestions, title: 'Kite day', summary: 'The writer built and flew a kite.' };
    const content = localQuestionsMalformed && body.model === 'questions' ? 'Here is a question: what next?' : JSON.stringify(reply);
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    await firstRun(page, { name: 'Fixture writer' });
    await nav(page, '/settings');
    await page.locator('a[href="/settings/models"]').click();
    await page.getByRole('button', { name: 'Add connection' }).click();
    await page.getByLabel('Connection name').fill('Writing device');
    await page.getByLabel('Where the model runs').selectOption('device');
    await page.getByLabel('On-device runtime').selectOption('llama-cpp');
    await page
      .getByLabel('Model API address')
      .fill('https://localhost:' + (server.address() as AddressInfo).port + '/v1');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByRole('button', { name: 'Find models on Writing device' }).click();
    for (const [feature, index] of [
      ['log_turn', '0'],
      ['entry_wrap', '1'],
      ['transcribe', '2'],
    ]) {
      await page.getByLabel('Feature', { exact: true }).selectOption(feature!);
      await page.getByLabel('Models on Writing device').selectOption(index!);
      await page.getByRole('button', { name: 'Use model', exact: true }).click();
      await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();
    }
    await expectNoSeriousViolationsInBothSchemes(page, 'Settings/models, three features given a model');
    await nav(page, '/log');
    await page.locator('a[href="/log/new?guided=1"]').click();
    await page.locator('#guide-answer').fill('I built a kite.');
    await page.getByText('What the AI sees', { exact: true }).click();
    const preview = JSON.parse(await page.locator('.model pre').innerText());
    await expectNoSeriousViolationsInBothSchemes(page, 'guided session, the exact request the AI would see');
    expect(bodies).toEqual([]);
    await page.getByRole('button', { name: 'Use questions', exact: true }).click();
    await expect(page.locator('#guide-question')).toContainText('What did you notice about the kite?');
    expect(bodies).toEqual([preview]);
    await page.locator('#guide-answer').fill('It flew over the field.');
    await page.getByRole('button', { name: /^Finish/ }).click();
    await page.getByRole('button', { name: 'Use summaries', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Keep suggested title and summary' })).toBeVisible();
    await expectNoSeriousViolationsInBothSchemes(page, 'entry done, with a suggested title and summary');
    await page.getByRole('button', { name: 'Keep suggested title and summary' }).click();
    expect(bodies.map((b) => b.model)).toEqual(['questions', 'summaries']);
    expect(bodies[1]!.messages[1]!.content).toContain('It flew over the field.');
    await page.getByRole('button', { name: /^(Save log entry|Save entry|Save note)$/ }).click();
    // The saved entry's own page, as below: a nav before the save moves on is overridden by it (seen on hosted CI).
    await expect(page).toHaveURL(/\/log\/[0-9a-f]+\?saved=1$/);
    await expect(page.getByRole('heading', { name: 'Kite day' })).toBeVisible();
    await expect(page.getByText('I built a kite.', { exact: true })).toBeVisible();
    await expect(page.getByText('It flew over the field.', { exact: true })).toBeVisible();
    await expect(page.getByText(/The writer built and flew a kite/)).toBeVisible();

    await nav(page, '/log');
    await page.locator('a[href="/log/new"]').first().click();
    await page.locator('#entry-title').fill('Recorded outside');
    await page.getByRole('button', { name: 'Record a voice note' }).click();
    await expect(page.getByRole('timer')).not.toHaveText('Recording 0:00');
    await page.getByRole('button', { name: "I'm done" }).click();
    const voice = page.getByRole('button', { name: 'Use voice', exact: true });
    await expect(voice).toBeVisible();
    await expectNoSeriousViolationsInBothSchemes(page, 'entry with a recording, Use voice offered');
    expect(uploads).toHaveLength(0);
    await voice.click();
    await page.getByRole('button', { name: 'Keep transcript with recording' }).click();
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.toString('latin1')).toContain('filename="recording.');
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    await page.locator('.actions button.primary').click();
    // The saved entry's own page, not the editor still on /log/new: the editor shows the same recording and its Transcript, and a click there
    // is lost when the save moves to the entry (seen on a slow machine).
    await expect(page).toHaveURL(/\/log\/[0-9a-f]+\?saved=1$/);
    await expect(page.getByRole('heading', { name: 'Recorded outside' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Play' })).toBeVisible();
    await page.getByText('Transcript', { exact: true }).click();
    await expect(page.getByText('The wind lifted my kite.', { exact: true })).toBeVisible();
    await expectNoSeriousViolationsInBothSchemes(page, 'entry with its transcript open');

    await nav(page, '/settings');
    await page.locator('a[href="/settings/models"]').click();
    await page.getByRole('button', { name: 'Add connection' }).click();
    await page.getByLabel('Connection name').fill('Writing service');
    await page.getByLabel('Provider', { exact: true }).selectOption('custom');
    await page.getByLabel('Model API address').fill('https://localhost:' + (server.address() as AddressInfo).port + '/hosted');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByRole('button', { name: 'Find models on Writing service' }).click();
    await page.getByLabel('Feature', { exact: true }).selectOption('log_turn');
    await page.getByLabel('Models on Writing service').selectOption('0');
    await page.getByLabel('Use this as').selectOption('fallback');
    await page.getByRole('button', { name: 'Use model', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();

    localQuestionsMalformed = true;
    await nav(page, '/log');
    await page.locator('a[href="/log/new?guided=1"]').click();
    await page.locator('#guide-answer').fill('I walked along the river.');
    const hostedFallback = page.getByRole('button', { name: 'Use fallback hosted-questions', exact: true });
    await expect(hostedFallback).toHaveCount(0);
    expect(bodies.map(({ model }) => model)).toEqual(['questions', 'summaries']);
    // A reply that isn't in the form asked for is dropped without a word (spec 12 §4), and the other model is offered all the same.
    await page.getByRole('button', { name: 'Use questions', exact: true }).click();
    await expect(hostedFallback).toBeVisible();
    await expect(page.locator('.model [role=status]')).toHaveText('');
    await expect(page.locator('#guide-answer')).toHaveValue('I walked along the river.');
    bodies.pop();
    // Writing on withdraws the offer; a request that fails says so, and makes it again.
    localQuestionsMalformed = false;
    localQuestionsUnavailable = true;
    await page.locator('#guide-answer').fill('I walked along the river');
    await expect(hostedFallback).toHaveCount(0);
    await page.locator('#guide-answer').fill('I walked along the river.');
    await page.getByRole('button', { name: 'Use questions', exact: true }).click();
    await expect(page.locator('.model [role=status]')).not.toHaveText('');
    await expect(hostedFallback).toBeVisible();
    await expect(page.getByText(/Writing service · hosted-questions · Cloud/)).toBeVisible();
    await expectNoSeriousViolationsInBothSchemes(page, 'guided session, the hosted fallback offered');
    await expect(page.locator('#guide-answer')).toHaveValue('I walked along the river.');
    expect(bodies.map(({ model }) => model)).toEqual(['questions', 'summaries', 'questions']);

    await hostedFallback.click();
    await expect(page.locator('#guide-question')).toContainText('What did you enjoy about the walk?');
    expect(bodies.map(({ model }) => model)).toEqual(['questions', 'summaries', 'questions', 'hosted-questions']);
    expect(bodies[3]!.messages).toEqual(bodies[2]!.messages);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
