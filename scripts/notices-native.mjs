// The native part of a package's third-party notices (spec 14 §10, 16 §27 "Notices"), added to a finished web build:
//   node scripts/notices-native.mjs android [dir]   the Gradle runtime closure of the Android app (needs the JDK, the Android SDK and, for the POMs, the Maven repositories or a warm Gradle cache)
//   node scripts/notices-native.mjs auto [dir]      whichever the build's marker names (nothing to add for the web build)
//   node scripts/notices-native.mjs desktop [dir]   the Cargo tree of the desktop shell for this machine's platform (needs cargo and a cached registry), and the .deb's copyright file made from the finished notices (desktop-package.mjs)
// `dir` is the build directory (default build/). `npm run notices:android` and `npm run notices:desktop` run it, and `npm run build:android`, `npm run desktop:web` and `npm run check:build:*` call them, so a
// package is never checked or built without them. The Gradle and Cargo runs are builds on a shared machine: wrap them in the lock the session uses (flock <lock> npm run notices:android).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { addNativeNotices, cargoComponents, gradleComponents, ROOT } from './notices-collect.mjs';
import { writeCopyright } from './desktop-package.mjs';

const [, , requested, dirArg] = process.argv;

/** The Android project needs the Cordova plugin project that `capacitor update` writes (git-ignored); make it when it is not there. The update writes into the assets folder and does not make it, and a clean checkout has none. */
function ensureAndroidProject() {
  if (existsSync(join(ROOT, 'android/capacitor-cordova-android-plugins/cordova.variables.gradle'))) return;
  mkdirSync(join(ROOT, 'android/app/src/main/assets'), { recursive: true });
  execFileSync(process.execPath, [join(ROOT, 'node_modules/@capacitor/cli/bin/capacitor'), 'update', 'android'], { cwd: ROOT, stdio: 'inherit' });
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dir = dirArg ?? join(ROOT, 'build');
  try {
    const marked = existsSync(join(dir, '.fathom-build.json')) ? /** @type {{ target?: string }} */ (JSON.parse(readFileSync(join(dir, '.fathom-build.json'), 'utf8'))).target : undefined;
    const which = requested === 'auto' ? marked : requested;
    if (requested === 'auto' && which === 'web') { console.log('notices: a web package has no native part'); process.exit(0); }
    if (which === 'android') ensureAndroidProject();
    if (which === 'android') addNativeNotices(dir, 'gradle', gradleComponents());
    else if (which === 'desktop') { addNativeNotices(dir, 'cargo', cargoComponents()); writeCopyright(dir); }
    else throw new Error('name the package: android or desktop');
    console.log(`notices: added the ${which === 'android' ? 'Gradle' : 'Cargo'} closure to the notices in ${dir}`);
  } catch (e) {
    console.log(`notices: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
