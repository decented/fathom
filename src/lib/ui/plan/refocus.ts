// A tick, an undo, a delete or a change of status often takes away the control that was pressed. These say where the keyboard's place goes (WCAG 2.4.3).

const CONTROL = 'input:not([disabled]), button:not([disabled]), a[href]';
const HEADING = ':scope > h2, :scope > h3, :scope > .head > h2';

/** The places to go once `row` is gone, best first: the next row's tick, the headings around it, the page's. Ask before the change, while the row is there. */
export function rowTargets(row: Element | null | undefined, doc?: Document): (HTMLElement | null)[] {
  if (!row) return [];
  const page = doc ?? document;
  const next = row.nextElementSibling;
  const found: (Element | null | undefined)[] = [next?.querySelector('input.tick') ?? next?.querySelector(CONTROL)];
  for (let at = row.parentElement; at; at = at.parentElement) {
    if (at.tagName === 'DETAILS') found.push(at.querySelector(':scope > summary'));
    else if (at.tagName === 'SECTION') found.push(at.querySelector(HEADING));
  }
  found.push(page.querySelector('main h1'), page.getElementById('main'));
  return found.filter(Boolean) as HTMLElement[];
}

/**
 * Puts the focus on the first of `targets` still on the page. Nothing happens if the person has moved on: the focus is somewhere other than the
 * pressed control or the page body.
 */
export function settleFocus(pressed: Element | null | undefined, targets: readonly (HTMLElement | null | undefined)[], doc: Document = document): void {
  const now = doc.activeElement;
  if (now && now !== doc.body && now !== pressed) return;
  const to = targets.find((t) => t?.isConnected);
  if (!to) return;
  if (!to.matches(CONTROL) && !to.hasAttribute('tabindex')) to.setAttribute('tabindex', '-1');
  to.focus();
}
