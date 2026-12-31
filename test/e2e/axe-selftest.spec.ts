import { expect, test } from './base';

// The checks in axe.ts are only worth having if they fail on what they are for. This one is the clear-of-bars check on a made-up page: a pill-shaped link (a 999px radius, which
// once collapsed its corner points onto its centre) lying 20 of its 44 pixels under a fixed bar must be reported, and the same link just above the bar must pass.
import { expectControlsClearOfBars, expectNoSeriousViolations, expectNoSeriousViolationsWholePage } from './axe';
test('the clear-of-bars check reports a pill-shaped link partly under a bar and passes it above', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await page.goto('about:blank');
  await page.setContent(`<div class="frame"><main style="height:2000px"><a href="#" style="position:fixed;left:20px;bottom:80px;height:44px;line-height:44px;padding:0 20px;border-radius:999px;background:#ccc">Pill</a></main><nav class="nav" style="position:fixed;left:0;right:0;bottom:0;height:100px;background:#333;z-index:4"></nav></div>`);
  await expect(expectControlsClearOfBars(page, 'pill')).rejects.toThrow(/Pill/);
  await page.evaluate(() => { (document.querySelector('a') as HTMLElement).style.bottom = '104px'; });
  await expectControlsClearOfBars(page, 'pill clear');
});

// The whole-page scan sizes the window to the page, and a page can grow after that (a part that loads late). The window is then too short, the bar that stays in view lands over
// controls, and axe reports them as too small to touch although they are not. This made-up page (its bar sticks to the bottom of the window, as the app's does) grows once, when the window is resized, by enough to put its last link 30 of its
// 44 pixels under the bar: the scan must measure again at the new height and pass. A page that grows at every resize never settles, and the scan must say so, not pass or blame a control.
const GROWING = (grow: string): string => `<!doctype html><html lang="en"><head><title>Growing page</title><style>body{margin:0}a{display:block;height:44px;line-height:44px}
nav{position:sticky;bottom:0;height:57px;background:#fff;border-top:1px solid #000}</style></head><body><main><h1>Growing page</h1><div id="pad" style="height:660px"></div>
<a id="last" href="#">The last link on the page</a></main><nav aria-label="Bar"><a href="#">A link in the bar</a></nav>
<script>${grow}</script></body></html>`;
const GROW_BY = "const pad = document.getElementById('pad'); pad.style.height = pad.offsetHeight + 30 + 'px';";
test('the whole-page scan measures again when the page grows after it was sized', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await page.goto('about:blank');
  await page.setContent(GROWING(`addEventListener('resize', () => { ${GROW_BY} }, { once: true });`));
  await expectNoSeriousViolationsWholePage(page, 'a page that grows once');
  expect(page.viewportSize()).toEqual({ width: 360, height: 640 });
});
test('the whole-page scan refuses a page that never stops growing', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await page.goto('about:blank');
  await page.setContent(GROWING(`addEventListener('resize', () => { ${GROW_BY} });`));
  await expect(expectNoSeriousViolationsWholePage(page, 'a page that keeps growing')).rejects.toThrow(/kept growing/);
  expect(page.viewportSize()).toEqual({ width: 360, height: 640 });
});

// A sentence shown for a moment can leave the page after axe has listed it and before its contrast is measured. An element that is not in the page has no computed colours, and
// measuring it said 1.12:1 of a sentence nobody could see. The page is then checked again as it now is: what took the sentence's place is measured, and a faint one is still found.
const PASSING = (after: string): string => `<!doctype html><html lang="en"><head><title>Passing sentence</title><style>body{background-color:#121212;color:#eee;
background-image:repeating-linear-gradient(0deg,rgba(255,255,255,.02) 0 1px,transparent 1px 4px)}.faint{color:#333}</style></head><body><main><h1>Passing sentence</h1>
<p id="brief">Said for a moment.</p><ul><li>One</li></ul><button type="button">Press here</button></main><template id="after">${after}</template></body></html>`;
test.describe('a sentence that leaves the page while it is measured', () => {
  test.use({ colorScheme: 'dark' });
  for (const [name, after, faint] of [['passes when what replaces it is clear', '<p id="stays">What stays.</p>', false], ['fails when what replaces it is faint', '<p id="stays" class="faint">What stays.</p>', true]] as const) {
    test(name, async ({ page }) => {
      await page.goto('about:blank');
      await page.setContent(PASSING(after));
      // Takes the sentence away once, at the moment the measuring (not axe before it) first asks for its colours.
      const locator = page.locator.bind(page);
      page.locator = ((selector: string) => {
        const found = locator(selector);
        if (selector !== '#brief') return found;
        const all = found.evaluateAll.bind(found) as (...args: unknown[]) => Promise<unknown>;
        found.evaluateAll = (async (...args: unknown[]) => {
          await page.evaluate(() => {
            const real = globalThis.getComputedStyle.bind(globalThis);
            globalThis.getComputedStyle = (el, pseudo) => {
              if (el.id === 'brief' && el.isConnected) el.replaceWith((document.getElementById('after') as HTMLTemplateElement).content.cloneNode(true));
              return real(el, pseudo);
            };
          });
          return all(...args);
        }) as typeof found.evaluateAll;
        return found;
      }) as typeof page.locator;
      const checked = expectNoSeriousViolations(page, 'a passing sentence');
      if (faint) await expect(checked).rejects.toThrow(/color-contrast.*What stays\./);
      else await checked;
      await expect(locator('#stays')).toBeVisible();
    });
  }
});
