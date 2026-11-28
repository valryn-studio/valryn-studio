/**
 * Production build that cannot disturb a running dev server: the same build
 * into a scratch directory (`scripts/next-build.mjs`). Use it for
 * verification; `start.bat` builds and runs the app itself.
 */
import { buildInto } from "./next-build.mjs";

const DIST = ".next-build";

const code = await buildInto(DIST);
if (code === 0) console.log(`\nBuild verified in ${DIST}/ — the dev server's .next was untouched.`);
process.exit(code);
