export const REPO_ROOT: string;
export const NOTICES_FILE: string;
export const CLOSURE_FILE: string;
export const OWN_LICENCE_FILE: string;
export interface LicenceText { file: string; text: string }
export interface Component { ecosystem: 'npm' | 'cargo' | 'gradle'; name: string; version: string; licence: string | null; texts: LicenceText[]; ownText?: boolean; exception?: string }
export const ACCEPTED_LICENCES: Set<string>;
export const ACCEPTED_EXCEPTIONS: Set<string>;
export function classifyLicence(expression: string | null | undefined): { ok: true; ids: string[] } | { ok: false; reason: string };
export function gradleLicenceId(name: string, url: string): string | null;
export function renderNotices(components: readonly Component[], ownLicenceText: string, canonical: Record<string, string>, exceptions?: readonly LicenceException[]): string;
export function noticeProblems(components: readonly Component[], noticesText: string, ownLicenceText: string, canonical: Record<string, string>, exceptions?: readonly LicenceException[]): string[];
export function loadCanonicalTexts(): Record<string, string>;
export function checkNotices(dir: string, canonical?: Record<string, string>, exceptions?: readonly LicenceException[], platform?: string): { ok: boolean; message: string };
export interface LicenceException { ecosystem: 'npm' | 'cargo' | 'gradle'; name: string; version: string; licence: string; reason: string; text: string; platforms?: string[]; loadProblem?: string }
export const EXCEPTIONS_FILE: string;
export function loadExceptions(file?: string): LicenceException[];
export function applyExceptions(components: readonly Component[], exceptions: readonly LicenceException[]): Component[];
export function exceptionProblems(components: readonly Component[], exceptions: readonly LicenceException[], ecosystems: readonly string[], platform?: string): string[];
export function hasLicenceFile(texts: readonly LicenceText[]): boolean;
