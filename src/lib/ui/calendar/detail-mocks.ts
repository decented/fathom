import { vi } from 'vitest';
import { detail, MUM, seen } from './detail-harness';

vi.mock('../shell/shell.svelte', () => ({ shell: { get snap() { return { profile: { person: MUM, role: seen.role }, session: { fathom: () => ({}) }, people: [{ pubkey: MUM, name: 'Rowan', colour: 'blue' }], sessionState: null }; }, editsHeld: false } }));
vi.mock('../log/live.svelte', () => ({ liveSnapshot: () => ({ value: {} }) }));
vi.mock('$app/state', () => ({ page: { get url() { return new URL(seen.url); }, state: {} } }));
vi.mock('$app/navigation', () => ({ goto: async () => undefined }));
vi.mock('../settings/local-state.svelte', () => ({ localSettingsState: () => ({ status: { kind: 'loading' }, snapshot: null }) }));
vi.mock('../../app/audience-access', () => ({ calendarAccess: () => ({ canReadAudience: () => true }) }));
vi.mock('./save-receipt', () => ({ calendarSave: () => null, rememberSave: () => undefined }));
vi.mock('../plan/browser', () => ({ deviceClock: () => ({ nowSec: Date.UTC(2026, 11, 22, 12) / 1000, tz: 'Europe/London' }) }));
vi.mock('../../views/calendar', async (original) => ({ ...(await original<typeof import('../../views/calendar')>()), calendarEventDetail: () => detail() }));
