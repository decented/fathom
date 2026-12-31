import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import ErrorPage from './ErrorPage.svelte';

// A wrong address says so in the app's words and offers a way back.
const draw = (status: number) => render(ErrorPage, { props: { status } }).body;

describe('the error page', () => {
  it('says a missing page was not found, with a way back to Today', () => {
    expect(draw(404)).toContain('We could not find that.');
    expect(draw(404)).toMatch(/<a href="\/"[^>]*>Go to Today<\/a>/);
  });
  it('does not call any other failure a missing page', () => {
    expect(draw(500)).not.toContain('We could not find that.');
    expect(draw(500)).toContain('Something went wrong.');
    expect(draw(500)).toContain('Go to Today');
  });
  it('is the app’s error page', () => {
    expect(readFileSync(new URL('../../../routes/+error.svelte', import.meta.url), 'utf8')).toContain('<ErrorPage status={page.status} />');
  });
});
