import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { cancelLeaves, classifyScanEnd, noCameraMessage, pauseShown, scanPreviewShown } from './scan-end';

const stopped = Object.assign(new Error('Device setup camera stopped'), { name: 'AbortError', reason: 'camera-stopped' });
const cancelled = Object.assign(new Error('Device setup camera stopped'), { name: 'AbortError', reason: 'cancelled' });

describe('how a scan ended', () => {
  it('a controller that is closing or closed was left by the person, whatever the rejection says', () => {
    for (const phase of ['closing', 'closed']) for (const error of [cancelled, stopped, new Error('x'), 'text']) expect(classifyScanEnd(error, phase)).toBe('left');
  });
  it('the camera stopping by itself is said as that, and anything else is a problem', () => {
    expect(classifyScanEnd(stopped, 'held')).toBe('camera-stopped'); expect(classifyScanEnd(stopped, 'idle')).toBe('camera-stopped');
    expect(classifyScanEnd(cancelled, 'held')).toBe('problem'); expect(classifyScanEnd(new Error('x'), 'held')).toBe('problem'); expect(classifyScanEnd(null, 'idle')).toBe('problem');
  });
});

describe('a camera that could not be started', () => {
  const tagged = (reason: string) => Object.assign(new DOMException('x', 'NotFoundError'), { reason });
  it('no camera, and a refusal, are said as those; a person leaving still wins, and an untagged failure is a problem', () => {
    expect(classifyScanEnd(tagged('no-camera'), 'held')).toBe('no-camera'); expect(classifyScanEnd(tagged('camera-refused'), 'held')).toBe('camera-refused');
    for (const phase of ['closing', 'closed']) for (const reason of ['no-camera', 'camera-refused']) expect(classifyScanEnd(tagged(reason), phase)).toBe('left');
    expect(classifyScanEnd(new DOMException('x', 'NotAllowedError'), 'held')).toBe('problem');
    for (const reason of ['toString', 'constructor', 'other', 4]) expect(classifyScanEnd(Object.assign(new Error('x'), { reason }), 'held')).toBe('problem');
  });
});

describe('Cancel on the new device', () => {
  it('leaves the step before anything is stored, including after the scan or the camera ended', () => {
    for (const phase of ['idle', 'camera', 'sign-in']) expect(cancelLeaves(phase, null)).toBe(true);
    expect(cancelLeaves('held', null)).toBe(true);
  });
  it('does not leave once a setup is stored', () => {
    expect(cancelLeaves('held', { profile: 'p' })).toBe(false); expect(cancelLeaves('pending', { profile: 'p' })).toBe(false);
    for (const phase of ['pending', 'receiving', 'closing', 'closed']) expect(cancelLeaves(phase, null)).toBe(false);
  });
});

// A phone or tablet browser is not a computer: the desktop app says "this computer", every other target says "this device".
describe('the no-camera sentence', () => {
  const messages = JSON.parse(readFileSync('messages/en-GB.json', 'utf8')) as Record<string, string>;
  it('says "this computer" in the desktop app only', () => {
    expect(noCameraMessage('desktop')).toBe('setup.device.noCameraComputer');
    for (const target of ['web', 'android', undefined, '']) expect(noCameraMessage(target)).toBe('setup.device.noCamera');
    expect(messages['setup.device.noCameraComputer']).toMatch(/^This computer doesn.t have a camera/);
    expect(messages['setup.device.noCamera']).toMatch(/^This device doesn.t have a camera/);
    expect(messages['setup.device.noCamera']).not.toMatch(/computer/i);
  });
});

describe('the pause sentence is not announced for a step that has only just started again', () => {
  it('is drawn for a held phase, a held pending setup or a step that threw, and for none of them while starting', () => {
    expect(pauseShown('held', false, false, false)).toBe(true); expect(pauseShown('pending', true, false, false)).toBe(true); expect(pauseShown('idle', false, true, false)).toBe(true);
    for (const [phase, held, failed] of [['held', false, false], ['pending', true, false], ['idle', false, true]] as const) expect(pauseShown(phase, held, failed, true), phase).toBe(false);
  });
  it('is not drawn when nothing is wrong', () => { expect(pauseShown('idle', false, false, false)).toBe(false); expect(pauseShown('camera', false, false, false)).toBe(false); });
  it('the page passes it through the press, not around it', () => {
    expect(readFileSync(new URL('./DeviceSetupTarget.svelte', import.meta.url), 'utf8')).toContain('pauseShown(view.phase, !!view.pending?.held, failed, starting)');
  });
});
describe('the scan page keeps its preview through the press that tries a refused camera again', () => {
  it('draws it before the press, while the camera is refused, and while the scan runs', () => {
    expect(scanPreviewShown('idle', false, false)).toBe(true); expect(scanPreviewShown('held', true, false)).toBe(true); expect(scanPreviewShown('camera', false, false)).toBe(true);
  });
  it('between the press and the controller leaving held, the refusal is cleared and the preview must stay: the scan was handed that <video>', () => {
    expect(scanPreviewShown('held', false, false)).toBe(false);
    expect(scanPreviewShown('held', false, true)).toBe(true);
  });
  it('the page passes it through the press, not around it', () => {
    const page = readFileSync(new URL('./DeviceSetupTarget.svelte', import.meta.url), 'utf8');
    expect(page).toMatch(/starting = true;[\s\S]*cameraRefused = false;|cameraRefused = false;[\s\S]*starting = true;/);
    expect(page).toContain('scanPreviewShown(view.phase, cameraRefused, starting)');
  });
});
