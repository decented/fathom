import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { expect, test } from './base';

// The one accessibility check every flow uses (spec 16 §9, spec 14 §8). Every axe rule runs: WCAG 2.0 to 2.2 A and AA and axe's best practices, and also WCAG 2.2's
// `target-size` (24 by 24 CSS pixels, or enough space around a smaller target), which axe leaves switched off unless it is asked for. A page also has to be one axe could
// check (some rules passed, and target-size ran). Moderate and minor findings are listed in the test output and do not fail the run.
//
// Axe cannot work out the colour behind text that sits on the paper texture (a faint repeating gradient), over a partly covered element or in short SVG text, and reports those as
// "incomplete", not as passed. For each such node that one selector addresses, the contrast is measured here: the text colour (its own alpha composed over what is behind it) against
// the stacked CSS background colours of the element and its ancestors up to the first opaque one (white or near black if none), with each colour found in those elements' gradients
// laid over that in turn, the worst kept; for SVG text, against the fill of the first path, rect or circle in the same SVG. A ratio below the one WCAG asks for fails like any other
// contrast finding. NOT modelled, so not verified: the opacity of the element or an ancestor, a url() background image, a pseudo-element's background, text-shadow, and anything stacked
// other than along the ancestor chain (an absolutely placed sibling, an image behind the text). Text in such a case is measured as if the case were absent.

interface Unresolved { target: string; ratio: number; need: number; text: string; gone: boolean }

/** In the page: for each element the selector matches, the contrast of its text colour over the worst background the stacked backgrounds can make (the texture's stripes included).
 * `gone`: the element left the page before it was measured, so it has no computed colours and its ratio means nothing. */
async function measureUnresolved(page: Page, target: string, need: number): Promise<Unresolved[]> {
  return page.locator(target).evaluateAll((elements, wanted) => {
    type Rgba = [number, number, number, number];
    const parse = (value: string): Rgba | null => {
      const rgb = /^rgba?\(\s*([\d.]+)[ ,]+([\d.]+)[ ,]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/.exec(value.trim());
      if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3]), rgb[4] === undefined ? 1 : rgb[4].endsWith('%') ? Number.parseFloat(rgb[4]) / 100 : Number(rgb[4])];
      const srgb = /^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+%?))?\s*\)$/.exec(value.trim());
      if (srgb) return [Number(srgb[1]) * 255, Number(srgb[2]) * 255, Number(srgb[3]) * 255, srgb[4] === undefined ? 1 : srgb[4].endsWith('%') ? Number.parseFloat(srgb[4]) / 100 : Number(srgb[4])];
      return null;
    };
    const over = (top: Rgba, under: Rgba): Rgba => {
      const a = top[3] + under[3] * (1 - top[3]);
      if (a === 0) return [0, 0, 0, 0];
      return [0, 1, 2].map((i) => (top[i]! * top[3] + under[i]! * under[3] * (1 - top[3])) / a).concat([a]) as Rgba;
    };
    const lum = (c: Rgba): number => {
      const [r, g, b] = [c[0], c[1], c[2]].map((v) => {
        const x = v / 255;
        return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
      }) as [number, number, number];
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const ratio = (a: Rgba, b: Rgba): number => {
      const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number];
      return (hi + 0.05) / (lo + 0.05);
    };
    return elements.map((el) => {
      const style = getComputedStyle(el);
      const isSvg = el instanceof SVGElement;
      const ink = parse(isSvg ? style.fill : style.color) ?? [0, 0, 0, 1];
      // The stacked backgrounds, from the element up to the first opaque colour, and the colours of any gradient on the way (the texture's stripes: faint, semi-transparent).
      const layers: Rgba[] = [];
      const stripes: Rgba[] = [];
      for (let node: Element | null = el; node; node = node.parentElement) {
        const s = getComputedStyle(node);
        for (const m of s.backgroundImage.matchAll(/rgba?\([^)]*\)|color\(srgb[^)]*\)/g)) {
          const c = parse(m[0]);
          if (c && c[3] > 0) stripes.push(c);
        }
        const bg = parse(s.backgroundColor);
        if (bg && bg[3] > 0) {
          layers.push(bg);
          if (bg[3] === 1) break;
        }
      }
      const canvas: Rgba = matchMedia('(prefers-color-scheme: dark)').matches ? [18, 18, 18, 1] : [255, 255, 255, 1];
      // Text in an SVG sits on the shape drawn beside it (the person's counter), not on a CSS background.
      const shape = isSvg ? el.ownerSVGElement?.querySelector('path, rect, circle') : null;
      const shapeFill = shape ? parse(getComputedStyle(shape).fill) : null;
      if (shapeFill && shapeFill[3] === 1) layers.splice(0, layers.length, shapeFill);
      let base: Rgba = layers.length > 0 && layers[layers.length - 1]![3] === 1 ? layers.pop()! : canvas;
      while (layers.length > 0) base = over(layers.pop()!, base);
      const candidates: Rgba[] = [base, ...stripes.map((stripe) => over(stripe, base))];
      const worst = Math.min(...candidates.map((bg) => ratio(over(ink, bg), bg)));
      return { target: el.tagName.toLowerCase() + (el.id ? `#${el.id}` : '') + (el.getAttribute('class') ? `.${el.getAttribute('class')!.split(' ')[0]}` : ''), ratio: Math.round(worst * 100) / 100, need: wanted, text: (el.textContent ?? '').trim().slice(0, 40), gone: !el.isConnected };
    });
  }, need);
}

/** Fails on a serious or critical finding on the page as it now is; `label` names the screen and its state in the failure and in the test output. Where something axe listed has left
 * the page before its contrast could be measured, the page is checked again, so that what took its place is measured too; three times at most, and a page that still changes fails. */
export async function expectNoSeriousViolations(page: Page, label: string): Promise<void> {
  for (let check = 1; check <= 3; check++) if (await checkedWhole(page, label)) return;
  throw new Error(`${label}: the page kept changing while its contrast was measured`);
}

/** One check. False, with nothing said about the contrast, if an element to be measured was no longer in the page. */
async function checkedWhole(page: Page, label: string): Promise<boolean> {
  await expect(page.locator('main, [role="main"]').first()).toBeVisible();
  const results = await new AxeBuilder({ page }).options({ rules: { 'target-size': { enabled: true } } }).analyze();
  expect(results.passes.length, `${label}: axe checked something`).toBeGreaterThan(10);
  const ran = (id: string): boolean => [results.passes, results.violations, results.incomplete, results.inapplicable].some((list) => list.some((r) => r.id === id));
  expect(ran('target-size'), `${label}: axe ran the WCAG 2.2 target-size rule`).toBe(true);
  expect(ran('color-contrast'), `${label}: axe ran the colour contrast rule`).toBe(true);
  const minor = results.violations.filter((v) => v.impact !== 'serious' && v.impact !== 'critical');
  for (const v of minor) test.info().annotations.push({ type: `axe ${label}`, description: `${v.impact ?? '?'} ${v.id}: ${v.help} (${v.nodes.length}) ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(' | ')}` });
  const serious = results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  const findings = serious.map((v) => `${v.impact} ${v.id}: ${v.help} -> ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`);
  for (const node of results.incomplete.filter((r) => r.id === 'color-contrast').flatMap((r) => r.nodes)) {
    const data = node.any[0]?.data as { messageKey?: string; expectedContrastRatio?: string } | undefined;
    const need = Number.parseFloat(data?.expectedContrastRatio ?? '4.5');
    // Only elements axe can address with one selector; one inside a frame is not measured (the app has none).
    if (node.target.length !== 1 || typeof node.target[0] !== 'string') continue;
    const measured = await measureUnresolved(page, node.target[0], need);
    if (measured.length === 0 || measured.some((m) => m.gone)) return false;
    for (const m of measured) {
      if (m.ratio < m.need) findings.push(`serious color-contrast (measured, ${data?.messageKey ?? 'unresolved'}): ${m.ratio}:1 where ${m.need}:1 is needed -> ${m.target} "${m.text}"`);
    }
  }
  expect(findings, `${label}: serious or critical axe violations`).toEqual([]);
  return true;
}

/**
 * WCAG 2.4.7 and 2.4.11 for the control that has the keyboard focus now: the focus draws a ring that was not there without it, an outline or a box shadow at least 2 CSS pixels thick
 * (spread, for a shadow) in a colour that is not clear, on the control or on the label or wrapper that holds it; it is inside the window; and nothing sits over its middle (a fixed
 * bar over it would hide where the person is). The control is blurred and focused again to read the two states, so the focus ends where it was (a date or time field is read as focused only: see below).
 */
export async function expectFocusVisible(page: Page, label: string): Promise<void> {
  // Let a scroll that the focus started finish (it may be smooth) before looking.
  await settleScroll(page);
  const seen = await page.evaluate(() => {
    const el = document.activeElement;
    if (!el || el === document.body) return { name: '(nothing)', ring: false, inside: false, uncovered: false };
    // What the focus changes about how a box is drawn: its outline and its box shadows, read with the control focused and again with it not. A ring counts only if it is new with
    // the focus (a resting shadow, a selected state's shadow or a card's drop shadow does not), and at least 2 CSS pixels thick: an outline 2 pixels wide or more in a colour that is
    // not clear, or a box shadow with a spread of 2 pixels or more in a colour that is not clear.
    const splitShadows = (value: string): string[] => {
      const parts: string[] = [];
      let depth = 0;
      let from = 0;
      for (let i = 0; i < value.length; i++) {
        if (value[i] === '(') depth++;
        else if (value[i] === ')') depth--;
        else if (value[i] === ',' && depth === 0) {
          parts.push(value.slice(from, i).trim());
          from = i + 1;
        }
      }
      parts.push(value.slice(from).trim());
      return parts.filter((part) => part !== '' && part !== 'none');
    };
    const clear = (colour: string): boolean => /^(transparent|rgba?\([^)]*[,/]\s*0(\.0+)?%?\s*\)|color\([^)]*\/\s*0(\.0+)?%?\s*\))$/.test(colour.trim());
    const spreadOf = (shadow: string): number => {
      const rest = shadow.replace(/rgba?\([^)]*\)|color\([^)]*\)|\binset\b/g, ' ').trim().split(/\s+/).map((v) => Number.parseFloat(v));
      return rest[3] ?? 0;
    };
    const colourOf = (shadow: string): string => /rgba?\([^)]*\)|color\([^)]*\)/.exec(shadow)?.[0] ?? 'currentcolor';
    const snapshot = (box: Element): { outline: string; outlineOk: boolean; shadows: string[] } => {
      const style = getComputedStyle(box);
      return {
        outline: `${style.outlineStyle} ${style.outlineWidth} ${style.outlineColor} ${style.outlineOffset}`,
        outlineOk: style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) >= 2 && !clear(style.outlineColor),
        shadows: splitShadows(style.boxShadow),
      };
    };
    // A radio or checkbox the page draws its own way is shown by the label or the wrapper that holds it.
    const holder = el.closest('label') ?? el.parentElement;
    const boxes = [el, ...(holder && holder !== el ? [holder] : [])];
    // The picker button inside a date or time field takes the focus with the field as the active element and draws the browser's own ring (not measured here; the field's own parts match :focus-visible).
    const nativePicker = el instanceof HTMLInputElement && /^(date|time|datetime-local|month|week)$/.test(el.type) && !el.matches(':focus-visible');
    const focused = boxes.map(snapshot);
    const box = el.getBoundingClientRect();
    const hit = document.elementFromPoint(Math.min(Math.max(box.left + box.width / 2, 0), innerWidth - 1), Math.min(Math.max(box.top + box.height / 2, 0), innerHeight - 1));
    // The same boxes with the focus taken off (a transition would still show the ringed state, so every running one is finished first), then the focus put back.
    // A date or time field is the exception: focusing it again puts the caret in its first part, not the one the person had reached, so it is measured as focused only (its ring
    // has to qualify, but not be shown to be new).
    const parted = el instanceof HTMLInputElement && /^(date|time|datetime-local|month|week)$/.test(el.type);
    let resting = boxes.map(() => ({ outline: '', outlineOk: false, shadows: [] as string[] }));
    if (!parted) {
      (el as HTMLElement).blur();
      for (const animation of document.getAnimations()) animation.finish();
      resting = boxes.map(snapshot);
      (el as HTMLElement).focus({ preventScroll: true });
    }
    const drawn = focused.some((now, i) => {
      const before = resting[i]!;
      const newOutline = now.outlineOk && now.outline !== before.outline;
      const newShadow = now.shadows.some((shadow) => !before.shadows.includes(shadow) && spreadOf(shadow) >= 2 && !clear(colourOf(shadow)));
      return newOutline || newShadow;
    });
    const inside = box.width > 0 && box.height > 0 && box.bottom > 0 && box.right > 0 && box.top < innerHeight && box.left < innerWidth;
    return { name: `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''} ${(el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 30)}`, ring: drawn || nativePicker, inside, uncovered: hit !== null && (hit === el || el.contains(hit) || hit.contains(el)) };
  });
  expect(seen.ring, `${label}: ${seen.name} shows where the focus is`).toBe(true);
  expect(seen.inside, `${label}: ${seen.name} is inside the window`).toBe(true);
  expect(seen.uncovered, `${label}: nothing covers the middle of ${seen.name}`).toBe(true);
}

/**
 * WCAG 2.4.11 for the control that has the keyboard focus now, drawn in full: the whole focus ring (the outline, and the outer box shadow, that the focus adds) lies clear of the
 * app's fixed bars, the masthead and the phone's bottom navigation, while they are fixed or sticky. `expectControlsClearOfBars` shows that every control CAN be scrolled clear;
 * this shows that the scroll the keyboard actually does leaves the ring clear (a margin equal to the bar's height leaves the control touching the bar and its ring hidden).
 * A control with its ring taller than the space between the bars cannot be clear of both: it is not required to be clear (it must hide no more than it is taller than the room), and is returned with `tall` set for the test to list. The three expectations
 * are soft, so a run shows every stop that fails, not only the first.
 */
export async function expectFocusRingClearOfBars(page: Page, label: string): Promise<{ name: string; tall: boolean; top: number; bottom: number }> {
  await settleScroll(page);
  const seen = await page.evaluate(() => {
    const el = document.activeElement;
    if (!el || el === document.body) return { name: '(nothing)', ring: false, tall: false, top: 0, bottom: 0, barTop: 0, barBottom: 0 };
    const splitShadows = (value: string): string[] => {
      const parts: string[] = [];
      let depth = 0;
      let from = 0;
      for (let i = 0; i < value.length; i++) {
        if (value[i] === '(') depth++;
        else if (value[i] === ')') depth--;
        else if (value[i] === ',' && depth === 0) {
          parts.push(value.slice(from, i).trim());
          from = i + 1;
        }
      }
      parts.push(value.slice(from).trim());
      return parts.filter((part) => part !== '' && part !== 'none');
    };
    const clear = (colour: string): boolean => /^(transparent|rgba?\([^)]*[,/]\s*0(\.0+)?%?\s*\)|color\([^)]*\/\s*0(\.0+)?%?\s*\))$/.test(colour.trim());
    const numbers = (shadow: string): number[] => shadow.replace(/rgba?\([^)]*\)|color\([^)]*\)|\binset\b/g, ' ').trim().split(/\s+/).map((v) => Number.parseFloat(v));
    const colourOf = (shadow: string): string => /rgba?\([^)]*\)|color\([^)]*\)/.exec(shadow)?.[0] ?? 'currentcolor';
    // How far past the box the ring reaches on each side: the outline (its offset and width), and each outer shadow of at least 2 pixels spread (moved by its offset).
    const reach = (box: Element): { top: number; right: number; bottom: number; left: number; key: string } => {
      const style = getComputedStyle(box);
      const out = { top: 0, right: 0, bottom: 0, left: 0, key: '' };
      if (style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) >= 2 && !clear(style.outlineColor)) {
        const extent = Math.max(0, Number.parseFloat(style.outlineOffset) + Number.parseFloat(style.outlineWidth));
        out.top = out.right = out.bottom = out.left = extent;
        out.key += `${style.outlineWidth}/${style.outlineOffset}/${style.outlineColor};`;
      }
      for (const shadow of splitShadows(style.boxShadow)) {
        if (/\binset\b/.test(shadow) || clear(colourOf(shadow))) continue;
        const [x = 0, y = 0, , spread = 0] = numbers(shadow);
        if (spread < 2) continue;
        out.top = Math.max(out.top, spread - y);
        out.bottom = Math.max(out.bottom, spread + y);
        out.left = Math.max(out.left, spread - x);
        out.right = Math.max(out.right, spread + x);
        out.key += `${shadow};`;
      }
      return out;
    };
    const holder = el.closest('label') ?? el.parentElement;
    const boxes = [el, ...(holder && holder !== el ? [holder] : [])];
    const focused = boxes.map((box) => ({ box, rect: box.getBoundingClientRect(), reach: reach(box) }));
    // Only what the focus adds is the ring: the same boxes with the focus taken off (and the focus put back, without scrolling). A date or time field is read as focused only.
    const parted = el instanceof HTMLInputElement && /^(date|time|datetime-local|month|week)$/.test(el.type);
    let resting = boxes.map(() => '');
    if (!parted) {
      (el as HTMLElement).blur();
      for (const animation of document.getAnimations()) animation.finish();
      resting = boxes.map((box) => reach(box).key);
      (el as HTMLElement).focus({ preventScroll: true });
    }
    let top = Number.POSITIVE_INFINITY;
    let bottom = Number.NEGATIVE_INFINITY;
    focused.forEach((f, i) => {
      if (f.reach.key === '' || f.reach.key === resting[i] || f.rect.width === 0) return;
      top = Math.min(top, f.rect.top - f.reach.top);
      bottom = Math.max(bottom, f.rect.bottom + f.reach.bottom);
    });
    // A date or time field draws the browser's own ring on the part of the field that has the focus (not measurable here, as in expectFocusVisible): its box is measured.
    if (!Number.isFinite(top) && parted) {
      const box = el.getBoundingClientRect();
      top = box.top;
      bottom = box.bottom;
    }
    let barTop = 0;
    let barBottom = innerHeight;
    for (const bar of document.querySelectorAll('.frame > .masthead, .frame > .nav')) {
      const position = getComputedStyle(bar).position;
      if (position !== 'fixed' && position !== 'sticky') continue;
      const box = bar.getBoundingClientRect();
      if (box.width < innerWidth / 2 || box.height === 0) continue;
      if (box.top <= 1 && box.bottom > 0) barTop = Math.max(barTop, box.bottom);
      else if (box.bottom >= innerHeight - 1 && box.top < innerHeight) barBottom = Math.min(barBottom, box.top);
    }
    const name = `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''} "${(el.getAttribute('aria-label') ?? el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 30)}"`;
    return { name, ring: Number.isFinite(top), tall: bottom - top > barBottom - barTop, top, bottom, barTop, barBottom };
  });
  expect.soft(seen.ring, `${label}: ${seen.name} draws a focus ring to measure`).toBe(true);
  if (seen.tall) {
    // Too tall to be clear of both bars at once. What is hidden, over the two bars together, is no more than the ring is taller than the room, give or take the 16 pixels of ring room the page keeps
    // beside a control: the browser has not scrolled it further under a bar than it had to.
    const hidden = Math.max(0, seen.barTop - seen.top) + Math.max(0, seen.bottom - seen.barBottom);
    const over = seen.bottom - seen.top - (seen.barBottom - seen.barTop);
    expect.soft(hidden, `${label}: ${seen.name} is taller than the room between the bars (ring ${seen.top} to ${seen.bottom}, room ${seen.barTop} to ${seen.barBottom}), and more of its ring is under a bar (${hidden}) than the ${over} it must be`).toBeLessThanOrEqual(over + 16);
  } else {
    expect.soft(seen.top, `${label}: the top of the focus ring of ${seen.name} is clear of the top bar (ring top ${seen.top}, bar bottom ${seen.barTop})`).toBeGreaterThanOrEqual(seen.barTop - 0.5);
    expect.soft(seen.bottom, `${label}: the bottom of the focus ring of ${seen.name} is clear of the bottom bar (ring bottom ${seen.bottom}, bar top ${seen.barBottom})`).toBeLessThanOrEqual(seen.barBottom + 0.5);
  }
  return { name: seen.name, tall: seen.tall, top: seen.top, bottom: seen.bottom };
}

/** Wait for a scroll the focus started (it may be smooth) to finish. */
async function settleScroll(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((done) => {
        // A scroll the app starts itself (it does so a frame after the focus lands) may begin a frame or two after the press, so the page must stay still for several frames.
        let last = -1;
        let still = 0;
        const step = (): void => {
          const y = scrollY;
          still = y === last ? still + 1 : 0;
          last = y;
          if (still >= 6) done();
          else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }),
  );
}

/** How many times the whole-page scan measures a page that grows under it before it gives up. */
const WHOLE_PAGE_ROUNDS = 4;

/**
 * The same check with the window as tall as the page. A control far down a long page can sit under a bar that stays in view (the phone's bottom navigation) at whatever scroll
 * position the page happens to have, and axe's target-size rule counts that as being covered. A window as tall as the page has nothing below the fold, so every control is
 * measured as drawn, in full; whether the keyboard scrolls a control clear of the bars is checked on its own by expectFocusVisible.
 *
 * The tall window would also hide a real fault: a control that can never be scrolled out from under a bar (a missing bottom padding or scroll margin for the bar) is fully
 * visible in a window as tall as the page. So the two always go together: every phone run that calls this also calls expectControlsClearOfBars, which measures the same page at
 * the real phone size.
 *
 * The window is sized to the page as it is at that moment. If the page has grown by the end of the scan, the scan is thrown away and made again at the new height.
 */
export async function expectNoSeriousViolationsWholePage(page: Page, label: string): Promise<void> {
  const size = page.viewportSize();
  if (!size) throw new Error('the page has no viewport size');
  const pageHeight = (): Promise<number> => page.evaluate(() => document.documentElement.scrollHeight);
  await page.setViewportSize({ width: size.width, height: size.height });
  try {
    for (let round = 1; ; round++) {
      const height = Math.max(size.height, await pageHeight());
      await page.setViewportSize({ width: size.width, height });
      let failure: unknown = null;
      try {
        await expectNoSeriousViolations(page, label);
      } catch (error) {
        failure = error;
      }
      // A page that is taller now than the window grew after it was sized (a part that loads late), so the scan measured controls under the bar that stays in view: its result,
      // pass or fail, says nothing about the page, and the page is measured again at its new height. One that grows every time has not settled, which is the test's to wait for.
      const grown = await pageHeight();
      if (grown <= height) {
        if (failure !== null) throw failure;
        return;
      }
      if (round >= WHOLE_PAGE_ROUNDS) throw new Error(`${label}: the page kept growing while it was scanned (${height}px to ${grown}px after ${round} scans); wait for the page to have all its parts before the scan`);
    }
  } finally {
    await page.setViewportSize(size);
  }
}

/**
 * The check in light and then in dark on the same page state, for a flow that is too long to run twice (it needs a server of its own, say). The colour scheme is flipped with the
 * browser's own media emulation, so the page redraws with its dark tokens exactly as it does for a person whose system is dark; the scheme the test started with comes back after.
 */
export async function expectNoSeriousViolationsInBothSchemes(page: Page, label: string): Promise<void> {
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await expectNoSeriousViolations(page, `${label} (${scheme})`);
  }
  await page.emulateMedia({ colorScheme: null });
}

/** What `expectControlsClearOfBars` found for one control that stayed covered or outside the window at every scroll position tried. */
interface CoveredControl { control: string; tried: string[] }

/**
 * Every control can be brought fully clear of the app's fixed top and bottom bars, at the real window size (the phone's), by scrolling the way a person does. It goes with
 * expectNoSeriousViolationsWholePage: that one measures the page in a window as tall as the page, where nothing sits under a bar by chance; this one is the measure of
 * whether a control could ever be scrolled out from under one (a missing bottom padding or scroll margin for the bar fails here and nowhere else).
 *
 * The bars are the app's own, named by their selectors in AppFrame.svelte: the masthead (`.frame > .masthead`) and the bottom navigation (`.frame > .nav`), while they are fixed
 * or sticky (the masthead scrolls away on some pages). Their controls are not measured. Everything else is, including a control in a toast that sticks to the bottom of the window
 * and one in a dialog: those are hit-tested against the bars like any other. (A toast, which lies over the page on purpose for a few seconds, is hidden while the page's own
 * controls are measured, so the controls under it are not counted as covered.)
 *
 * For each visible interactive element outside the bars (a, button, input, select, textarea, summary, [role=button], [role=link], [tabindex>=0]): scroll it into view as the
 * keyboard does, `scrollIntoView({block: 'nearest'})`, which honours scroll-margin, then hit-test with `document.elementFromPoint` its centre, the middle of each of its four
 * edges and its four corners, all 2 CSS pixels inside it (and, for a rounded corner, past the curve of it: the radius is clamped to half the control's width and height as CSS
 * does, so a pill's corners sit near the middle of its ends, not on its centre). Every point must land on the control or inside it. If that fails, the page is tried scrolled to
 * its very bottom and then its very top. A control taller than the space between the bars passes on a clear centre alone (it is also tried centred). A control that only appears
 * when it takes the focus (the skip link, parked above the page) is focused and measured as it then is. A control that fails at every position is reported by selector and label.
 *
 * The bars' own controls are measured last, as the page stands, with any toast showing: nothing may lie over them (a toast that stuck lower than the bar is tall would).
 *
 * Returns the controls it measured, so a test can check that the one it cares about was among them.
 */
export async function expectControlsClearOfBars(page: Page, label: string): Promise<string[]> {
  const result = await page.evaluate(() => {
    const INSET = 2;
    const selector = 'a, button, input, select, textarea, summary, [role="button"], [role="link"], [tabindex]';
    const bars = '.frame > .masthead, .frame > .nav';
    const describe = (el: Element): string => {
      const text = ((el.getAttribute('aria-label') ?? el.textContent ?? el.getAttribute('value') ?? '') as string).replace(/\s+/g, ' ').trim().slice(0, 40);
      const classes = (el.getAttribute('class') ?? '').split(/\s+/).filter(Boolean).slice(0, 2).map((c) => `.${c}`).join('');
      const href = el.getAttribute('href');
      return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${classes}${href ? `[href="${href}"]` : ''} "${text}"`;
    };
    // The bars now: the app's masthead and bottom navigation, while they are fixed or sticky and wide, touching the top or the bottom edge of the window.
    const barEdges = (): { top: number; bottom: number } => {
      let top = 0;
      let bottom = innerHeight;
      for (const el of document.querySelectorAll(bars)) {
        const position = getComputedStyle(el).position;
        if (position !== 'fixed' && position !== 'sticky') continue;
        const box = el.getBoundingClientRect();
        if (box.width < innerWidth / 2 || box.height === 0) continue;
        if (box.top <= 1 && box.bottom > 0) top = Math.max(top, box.bottom);
        else if (box.bottom >= innerHeight - 1 && box.top < innerHeight) bottom = Math.min(bottom, box.top);
      }
      return { top, bottom };
    };
    // A rounded corner has no paint in the very corner of its box, so a corner is taken 2 pixels inside the curve: 2 pixels, plus the 29% of the radius that the arc cuts off along
    // each side (r - r / sqrt 2). The radius is clamped to half the width and the height, as CSS clamps it (a 999px pill is as round as its height allows), and a percentage is
    // resolved against the box.
    const points = (el: Element, box: DOMRect, centreOnly: boolean): Array<[number, number]> => {
      const centre: [number, number] = [box.left + box.width / 2, box.top + box.height / 2];
      if (centreOnly) return [centre];
      const style = getComputedStyle(el);
      const radius = (value: string): number => {
        const first = value.split(/\s+/)[0] ?? '0';
        const raw = first.endsWith('%') ? (Number.parseFloat(first) / 100) * Math.min(box.width, box.height) : Number.parseFloat(first) || 0;
        return Math.max(0, Math.min(raw, box.width / 2, box.height / 2));
      };
      const [tl, tr, bl, br] = [style.borderTopLeftRadius, style.borderTopRightRadius, style.borderBottomLeftRadius, style.borderBottomRightRadius].map(radius) as [number, number, number, number];
      const reach = (r: number, size: number): number => Math.min(INSET + r * 0.293, size / 2);
      const [l, r, t, b] = [box.left + INSET, box.right - INSET, box.top + INSET, box.bottom - INSET];
      return [
        centre,
        [box.left + reach(tl, box.width), box.top + reach(tl, box.height)],
        [box.right - reach(tr, box.width), box.top + reach(tr, box.height)],
        [box.left + reach(bl, box.width), box.bottom - reach(bl, box.height)],
        [box.right - reach(br, box.width), box.bottom - reach(br, box.height)],
        [centre[0], t],
        [centre[0], b],
        [l, centre[1]],
        [r, centre[1]],
      ];
    };
    /** Empty when every point lands on the control; otherwise what is wrong, for the report. */
    const faults = (el: Element, centreOnly: boolean): string[] => {
      const box = el.getBoundingClientRect();
      const found: string[] = [];
      for (const [x, y] of points(el, box, centreOnly)) {
        if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) {
          found.push(`(${Math.round(x)},${Math.round(y)}) outside the window`);
          continue;
        }
        const hit = document.elementFromPoint(x, y);
        if (!hit || !(hit === el || el.contains(hit))) found.push(`(${Math.round(x)},${Math.round(y)}) under ${hit ? describe(hit) : 'nothing'}`);
      }
      return found;
    };
    const settle = (): void => void document.documentElement.getBoundingClientRect();
    const instant = (): ScrollToOptions => ({ behavior: 'instant' });
    // A toast (the Undo line after a tick) sticks above the bottom bar for ten seconds or until it is dismissed, and is the one thing meant to lie over the page for a while. It
    // is measured itself, against the bars, with the page as it is; while the page's other controls are measured it is hidden (it keeps its place), so what it lies over is
    // not counted as covered.
    const toasts = '.toast-region, .tick-toast';
    const hideToasts = (hide: boolean): void => {
      for (const toast of document.querySelectorAll<HTMLElement>(toasts)) toast.style.visibility = hide ? 'hidden' : '';
    };
    const start = { x: scrollX, y: scrollY };
    const covered: CoveredControl[] = [];
    const measured: string[] = [];
    const seen = new Set<Element>();
    for (const el of document.querySelectorAll(selector)) {
      if (seen.has(el)) continue;
      seen.add(el);
      hideToasts(el.closest(toasts) === null);
      if (el instanceof HTMLInputElement && el.type === 'hidden') continue;
      if (el.matches('[tabindex]') && !el.matches('a, button, input, select, textarea, summary, [role="button"], [role="link"]') && Number(el.getAttribute('tabindex')) < 0) continue;
      if (!el.checkVisibility({ checkVisibilityCSS: true })) continue;
      if (el.closest(bars)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      const tried: string[] = [];
      // Parked out of reach of any scroll (above the page, left of it): it is seen when the keyboard focuses it, so it is measured focused.
      if (rect.bottom + scrollY <= 0 || rect.right + scrollX <= 0) {
        (el as HTMLElement).focus({ preventScroll: true });
        el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
        settle();
        const f = faults(el, false);
        (el as HTMLElement).blur();
        measured.push(describe(el));
        if (f.length > 0) covered.push({ control: describe(el), tried: [`focused: ${f.join('; ')}`] });
        continue;
      }
      const attempt = (name: string, go: () => void): boolean => {
        go();
        settle();
        const edges = barEdges();
        const box = el.getBoundingClientRect();
        const oversized = box.height > edges.bottom - edges.top;
        const f = faults(el, oversized);
        tried.push(`${name}${oversized ? ' (taller than the space between the bars: centre only)' : ''}: ${f.length === 0 ? 'clear' : f.join('; ')}`);
        return f.length === 0;
      };
      const clear =
        attempt('scrolled into view', () => el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })) ||
        attempt('page bottom', () => scrollTo({ top: document.documentElement.scrollHeight, left: scrollX, ...instant() })) ||
        attempt('page top', () => scrollTo({ top: 0, left: scrollX, ...instant() })) ||
        (el.getBoundingClientRect().height > barEdges().bottom - barEdges().top && attempt('centred', () => el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' })));
      measured.push(describe(el));
      if (!clear) covered.push({ control: describe(el), tried });
    }
    // The bars' own controls, last, in the page as the person left it and with a toast showing: nothing may lie over them (a toast sitting lower than the bar is tall would).
    hideToasts(false);
    scrollTo({ left: 0, top: start.y, ...instant() });
    settle();
    for (const el of document.querySelectorAll(bars + ' :is(' + selector + ')')) {
      if (el instanceof HTMLInputElement && el.type === 'hidden') continue;
      if (!el.checkVisibility({ checkVisibilityCSS: true })) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0 || rect.bottom <= 0 || rect.top >= innerHeight) continue;
      const f = faults(el, false);
      measured.push(describe(el));
      if (f.length > 0) covered.push({ control: `${describe(el)} (in a bar)`, tried: [`covered by something over the bar: ${f.join('; ')}`] });
    }
    scrollTo({ left: start.x, top: start.y, ...instant() });
    return { covered, measured };
  });
  expect(result.measured.length, `${label}: the controls on the page were measured`).toBeGreaterThan(0);
  const report = result.covered.map((c) => `${c.control}\n    ${c.tried.join('\n    ')}`);
  expect(report, `${label}: every control can be scrolled fully clear of the fixed bars`).toEqual([]);
  return result.measured;
}
