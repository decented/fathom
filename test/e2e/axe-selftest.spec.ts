import { expect, test } from './base';

// The checks in axe.ts are only worth having if they fail on what they are for. This one is the clear-of-bars check on a made-up page: a pill-shaped link (a 999px radius, which
// once collapsed its corner points onto its centre) lying 20 of its 44 pixels under a fixed bar must be reported, and the same link just above the bar must pass.
import { expectControlsClearOfBars, expectNoSeriousViolationsWholePage } from './axe';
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
