import { timeOf } from '../../views/day-plan';

// Dragging things into and around the day (spec 08 §8). A mouse may take a thing anywhere on it; a finger takes it by its grip only, so the page and
// the day still scroll under a finger. Nothing here is the only way: every thing can also be added by a button and given a time in its form (WCAG 2.5.7).

/** One hour of the drawn day, in rem, so it grows with the text. */
export const HOUR_REM = 7;
export const SNAP_MINUTES = 15;

export interface DragItem {
  key: string;
  title: string;
  minutes: number;
  /** Let go over the day (`HH:MM`), or over the part with no time (null). */
  drop: (start: string | null) => void;
}

const START_PX = 5;
const EDGE_PX = 40;
/** Room for the bars at the top and bottom of a phone. */
const PAGE_EDGE_PX = 110;
const SPEED_PX = 9;

export class DayDrag {
  /** The thing being dragged, once it has moved. */
  item = $state.raw<DragItem | null>(null);
  /** Where it would start if let go now. */
  minute = $state<number | null>(null);
  overWaiting = $state(false);
  /** The scrolling box, the whole day inside it, and the part above it for things with no time. */
  box: HTMLElement | null = null;
  grid: HTMLElement | null = null;
  waiting: HTMLElement | null = null;

  private stop: (() => void) | null = null;

  /** `use:drag.source={item}`; null turns it off. */
  readonly source = (node: HTMLElement, item: DragItem | null): { update: (next: DragItem | null) => void; destroy: () => void } => {
    let current = item;
    const down = (e: PointerEvent): void => {
      if (current === null || this.stop !== null || e.button !== 0 || !e.isPrimary) return;
      const on = e.target as Element;
      if (on.closest('input, a, select')) return;
      if (e.pointerType !== 'mouse' && !on.closest('[data-grip]')) return;
      this.begin(e, node, current);
    };
    node.addEventListener('pointerdown', down);
    return {
      update: (next) => (current = next),
      destroy: () => node.removeEventListener('pointerdown', down),
    };
  };

  cancel(): void {
    this.stop?.();
  }

  private begin(e: PointerEvent, node: HTMLElement, item: DragItem): void {
    const from = { x: e.clientX, y: e.clientY };
    let at = from;
    let moved = false;
    let frame = 0;
    // A block keeps the place it was taken by under the pointer; a thing from outside the day starts where the pointer is.
    const grab = this.grid?.contains(node) ? e.clientY - node.getBoundingClientRect().top : 0;
    const pageBox = scrollParent(this.box ?? node);

    const place = (): void => {
      const { grid, box, waiting } = this;
      if (!grid || !box) return;
      const b = box.getBoundingClientRect();
      const w = waiting?.getBoundingClientRect();
      const inBox = at.x >= b.left && at.x <= b.right && at.y >= b.top && at.y <= b.bottom;
      this.overWaiting = !inBox && w !== undefined && at.x >= w.left && at.x <= w.right && at.y >= w.top && at.y <= w.bottom;
      if (!inBox) {
        this.minute = null;
        return;
      }
      const g = grid.getBoundingClientRect();
      const raw = ((at.y - grab - g.top) / g.height) * 1440;
      const last = 1440 - Math.max(SNAP_MINUTES, Math.min(1440, item.minutes));
      this.minute = Math.max(0, Math.min(Math.floor(last / SNAP_MINUTES) * SNAP_MINUTES, Math.round(raw / SNAP_MINUTES) * SNAP_MINUTES));
    };
    const loop = (): void => {
      const { box } = this;
      if (box) {
        const b = box.getBoundingClientRect();
        if (at.y >= b.top && at.y <= b.bottom) {
          if (at.y < b.top + EDGE_PX) box.scrollTop -= SPEED_PX;
          else if (at.y > b.bottom - EDGE_PX) box.scrollTop += SPEED_PX;
        }
      }
      if (at.y < PAGE_EDGE_PX) pageBox.scrollTop -= SPEED_PX;
      else if (at.y > window.innerHeight - PAGE_EDGE_PX) pageBox.scrollTop += SPEED_PX;
      place();
      frame = requestAnimationFrame(loop);
    };
    const move = (ev: PointerEvent): void => {
      if (ev.pointerId !== e.pointerId) return;
      at = { x: ev.clientX, y: ev.clientY };
      if (!moved) {
        if (Math.hypot(at.x - from.x, at.y - from.y) < START_PX) return;
        moved = true;
        this.item = item;
        frame = requestAnimationFrame(loop);
      }
      ev.preventDefault();
      place();
    };
    const up = (ev: PointerEvent): void => {
      if (ev.pointerId !== e.pointerId) return;
      const { minute, overWaiting } = this;
      const was = moved;
      if (was) {
        // The press that ended a drag is not a press of the button under it.
        const swallow = (c: MouseEvent): void => {
          c.preventDefault();
          c.stopPropagation();
        };
        window.addEventListener('click', swallow, { capture: true, once: true });
        setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 0);
      }
      finish();
      if (was && overWaiting) item.drop(null);
      else if (was && minute !== null) item.drop(timeOf(minute));
    };
    const key = (ev: KeyboardEvent): void => {
      if (ev.key !== 'Escape') return;
      ev.preventDefault();
      finish();
    };
    const finish = (): void => {
      cancelAnimationFrame(frame);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', finish);
      window.removeEventListener('keydown', key, true);
      this.stop = null;
      this.item = null;
      this.minute = null;
      this.overWaiting = false;
    };
    this.stop = finish;
    window.addEventListener('pointermove', move, { passive: false });
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', finish);
    window.addEventListener('keydown', key, true);
  }
}

/** What scrolls the page around `el`: the nearest scrolling ancestor, else the document. */
function scrollParent(el: HTMLElement): Element {
  for (let p = el.parentElement; p !== null; p = p.parentElement) {
    if (p.scrollHeight > p.clientHeight && /auto|scroll/.test(getComputedStyle(p).overflowY)) return p;
  }
  return document.scrollingElement ?? document.documentElement;
}
