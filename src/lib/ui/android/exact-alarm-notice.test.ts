import { describe, expect, it } from 'vitest';
import { exactAlarmNotice } from './exact-alarm-notice';

describe('the exact-alarm note in Settings', () => {
  it('says nothing where exact alarms work or the answer is not known', () => {
    expect(exactAlarmNotice(true, true)).toBe('none'); expect(exactAlarmNotice(true, false)).toBe('none');
    expect(exactAlarmNotice(null, null)).toBe('none'); expect(exactAlarmNotice(null, true)).toBe('none');
  });
  it('offers the system page only on Android 12 (31 and 32), where the person can allow it', () => {
    expect(exactAlarmNotice(false, true)).toBe('lateWithPage');
  });
  it('states the lateness without any link on Android 13 and later, where the person has nothing to allow', () => {
    expect(exactAlarmNotice(false, false)).toBe('late'); expect(exactAlarmNotice(false, null)).toBe('late');
  });
});
