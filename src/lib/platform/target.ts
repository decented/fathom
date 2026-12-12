// The build target (spec 14 §3): one web build per target, picked at build time by VITE_FATHOM_TARGET (vite.config.ts pins it to a constant, so the branches for the
// other targets fold away). `web` is the default.
// Where a branch decides which code is bundled (a dynamic import, a component), compare `import.meta.env.VITE_FATHOM_TARGET` in that module instead of importing these:
// the bundler folds a comparison against the pinned constant, but not a constant imported from here, and the other targets' code would then ship (as a lazy chunk) in every build. The target picks the adapter factories at the composition root; nothing below that asks which target it is.
export type BuildTarget = 'web' | 'android' | 'desktop';

const raw: unknown = import.meta.env.VITE_FATHOM_TARGET;

export const buildTarget: BuildTarget = raw === 'android' || raw === 'desktop' ? raw : 'web';
export const isWeb = buildTarget === 'web';
export const isAndroid = buildTarget === 'android';
export const isDesktop = buildTarget === 'desktop';
/** The apps bundle their assets and update by APK or installer, so no service worker is registered there (spec 14 §5, §7). */
export const usesServiceWorker = buildTarget === 'web';
