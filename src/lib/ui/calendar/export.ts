import { exportCalendarFile, type CalendarExport, type FilteredCalendarView } from '../../core/calendar';
import { saveDeviceIcs } from '../device-files';

/** Report omitted series only when a file was saved. Either native picker can return null on cancellation. */
export async function saveCalendarView(win: Window & typeof globalThis, view: FilteredCalendarView, date: string): Promise<CalendarExport['skipped']> {
  const dtstamp = new Date().toISOString().replaceAll('-', '').replaceAll(':', '').replace(/\.\d{3}Z$/, 'Z');
  const file = exportCalendarFile(view, { dtstamp });
  const saved = await saveDeviceIcs(win, file.ics, `fathom-calendar-${date}.ics`);
  return saved === null ? [] : file.skipped;
}
