export const REPO_ROOT: string;
export const BUILD_DIR: string;
export const MARKERS: string[];
export function findMarkers(dir: string): { file: string; marker: string }[];
export function checkBundle(dir: string, expect: boolean): { ok: boolean; message: string };

export const LAZY_MARKERS: string[];
export function initialChunks(dir: string): string[];
export function checkInitialChunks(dir: string): { ok: boolean; message: string };
export const DESKTOP_MARKERS: string[];
export function checkTargetCode(dir: string, target: string): { ok: boolean; message: string };
export const ANDROID_MARKERS: string[];
export function checkAndroidCode(dir: string, target: string): { ok: boolean; message: string };
export function checkNoPeerConnection(dir: string): { ok: boolean; message: string };
export function checkJoinTrace(marker: { joinTrace?: unknown } | null, env?: Record<string, string | undefined>): { ok: boolean; message: string };
