import type { Page } from '@playwright/test';

export function cameraPolicy(): { name: string; transformIndexHtml(html: string): string };
export function restrictToFixture(page: Page, origin: string, externalRequests: string[]): Promise<void>;
