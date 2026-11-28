/**
 * Server start-up. Next calls `register()` once, before the first request.
 *
 * This exists so the database is migrated by the app itself rather than by a
 * launcher step. `npm run db:migrate` runs through `tsx`, which is a
 * devDependency: a release archive installed with `npm ci --omit=dev` has no
 * `tsx`, so the launcher's migration step failed before the server even
 * started.
 *
 * The real work is in `instrumentation-node.ts`, reached only through the
 * `NEXT_RUNTIME` branch below. That shape is load-bearing, not style: this file
 * is bundled for the edge runtime as well, because the app has middleware, and
 * `better-sqlite3` is a native module that cannot resolve `fs` or `path` there.
 * Webpack replaces `process.env.NEXT_RUNTIME` with a literal per bundle, so an
 * `if` block it can prove false is dropped along with everything it imports.
 * An early `return` instead of an `if` does not get eliminated, and the edge
 * build fails with `Module not found: Can't resolve 'path'`.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    await import("./instrumentation-node");
  }
}
