/**
 * Moves keyboard focus to a first-run screen's heading when the screen appears. First run is a run of whole-page steps: without this a
 * keyboard or screen-reader user would be left on the control of the step that just went away. The heading carries `tabindex="-1"`,
 * so it takes focus from script without becoming a Tab stop.
 */
export function focusOnMount(node: HTMLElement): void {
  node.focus({ preventScroll: false });
}

/** For a button that a form took the place of: it takes the focus back when the form was cancelled (`when`), and leaves it alone when the page is first drawn. */
export function focusWhen(node: HTMLElement, when: boolean): void {
  if (when) node.focus({ preventScroll: false });
}
