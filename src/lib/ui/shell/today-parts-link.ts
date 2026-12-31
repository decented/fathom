// The foot of Today links to `/settings/me#today-parts`. The choices load after the page, so Me puts the focus on them itself.
const LINKED = '#today-parts';

/** Me's heading takes the focus, unless the address names the choices. */
export function focusHeading(node: HTMLElement, hash: string = location.hash): void {
  if (hash !== LINKED) node.focus();
}

/** Put on what holds the choices, once they are drawn. */
export function landOnTodayParts(node: HTMLElement, hash: string = location.hash): void {
  if (hash !== LINKED) return;
  const section = node.querySelector<HTMLElement>(LINKED);
  if (!section) return;
  section.tabIndex = -1;
  section.focus({ preventScroll: true });
  section.scrollIntoView({ block: 'start' });
}
