export const GRADLE_NETWORK_OR_TELEMETRY: RegExp[];
export const CARGO_NETWORK_OR_TELEMETRY: string[];
export function closureContactProblems(components: readonly { ecosystem: string; name: string; version: string }[]): string[];
export function androidContactProblems(manifest: string, capacitor: { server?: { cleartext?: boolean; allowNavigation?: unknown[] }; android?: { allowMixedContent?: boolean }; plugins?: Record<string, { enabled?: boolean }> }): string[];
export function desktopContactProblems(capability: { local?: boolean; remote?: unknown; permissions?: string[] }): string[];
