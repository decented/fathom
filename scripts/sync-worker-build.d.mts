export const WORKER_CSP: string;
export function writeSyncWorkerHosting(dir: string): void;
export function checkSyncWorkerBuild(dir: string): Promise<{ ok: boolean; message: string }>;
